import { ProviderHttpError, ProviderRefusalError } from "./types";
import { usageSnapshot } from "./streamUsage";
/**
 * Gemini streaming adapter — streamGenerateContent with SSE parsing, plus the
 * OpenAI-message → Gemini-contents conversion (incl. tool call round-trips).
 */

import { fetch } from "../http";
import { unsendablePart } from "./mediaParts";
import { refusalText } from "./refusal";
import { reasoningBody } from "./reasoning";
import { planRequest } from "./capability/plan";
import { toSafetySettingsArray } from "./safety";
import { addReportedCost, costReportHeaders, costReportingPlatform, reportedCostOf } from "./reportedCost";
import { createGeminiServerToolReader, geminiServerTools } from "./serverTools";
import { geminiUrl } from "./urls";
import { vertexAuthHeaders, vertexModelUrl } from "./vertexServiceAccount";
import { vertexExpressHeaders, vertexExpressModelUrl } from "./vertexExpress";
import type { ConnOptions } from "./conn";
import { usesVertexExpress } from "./platforms";
import type {
  AccumulatedToolCall, AuthMode, MessageContent, StreamMessage, StreamOptions,
} from "./types";

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: { content: string } } };

type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

/** `{text: ""}` and nothing else — no signature, no thought flag, no call. */
function isBareEmptyText(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const keys = Object.keys(part);
  return keys.length === 1 && keys[0] === "text" && (part as { text: unknown }).text === "";
}

function parseJsonArgs(argsStr: string): Record<string, unknown> {
  try { return JSON.parse(argsStr) as Record<string, unknown>; } catch { return {}; }
}

/**
 * Exported for the image client (./image.ts), which speaks to the same
 * `generateContent` endpoint and must build `contents` identically — including
 * the data-URL → inlineData conversion below.
 */
export function convertToGeminiContents(messages: StreamMessage[]): GeminiContent[] {
  // Build tool_call_id → function name map so functionResponse can include the name
  const toolCallIdToName = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && "tool_calls" in m && m.tool_calls) {
      for (const tc of m.tool_calls) toolCallIdToName.set(tc.id, tc.function.name);
    }
  }

  const contents: GeminiContent[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];

    if (msg.role === "tool") {
      // Merge consecutive tool-result messages into one user message with functionResponse parts
      const parts: GeminiPart[] = [];
      while (i < messages.length && messages[i].role === "tool") {
        const tm = messages[i] as { role: "tool"; tool_call_id: string; content: string };
        const name = toolCallIdToName.get(tm.tool_call_id) ?? "unknown_function";
        parts.push({ functionResponse: { name, response: { content: tm.content } } });
        i++;
      }
      contents.push({ role: "user", parts });
      continue;
    }

    if (msg.role === "assistant" && "tool_calls" in msg && msg.tool_calls) {
      if (msg._geminiModelParts?.length) {
        // Use raw parts verbatim to preserve thoughtSignature required by thinking models.
        // Filtered again here, not only at capture: history saved before the
        // capture-side filter still holds the bare `{text: ""}`.
        contents.push({ role: "model", parts: msg._geminiModelParts.filter((p) => !isBareEmptyText(p)) as GeminiPart[] });
      } else {
        contents.push({
          role: "model",
          parts: msg.tool_calls.map((tc) => ({
            functionCall: { name: tc.function.name, args: parseJsonArgs(tc.function.arguments) },
            // Imported/rebuilt calls have no authentic signature. This is the
            // GenerateContent API's documented escape hatch for that case.
            thoughtSignature: "skip_thought_signature_validator",
          })),
        });
      }
      i++;
      continue;
    }

    // Regular user / assistant message with string or ContentPart[] content
    const regularMsg = msg as { role: "user" | "assistant"; content: MessageContent };
    const role: "user" | "model" = regularMsg.role === "assistant" ? "model" : "user";
    const parts: GeminiPart[] = Array.isArray(regularMsg.content)
      ? regularMsg.content.map((p) => {
          if (p.type === "text") return { text: p.text };
          // No spelling for a clip on this wire (mediaParts.ts: a backstop).
          if (p.type !== "file" && p.type !== "image_url") throw unsendablePart("Gemini", p);
          // Images and files both travel as data URLs, and Gemini takes both as
          // inlineData — a PDF is just inlineData with an application/pdf mime.
          // `image_url.detail` has no spelling on this wire and is dropped;
          // Gemini decides its own tiling. Same call as the Anthropic adapter.
          const dataUrl = p.type === "file" ? p.file.file_data : p.image_url.url;
          const [meta, data] = dataUrl.split(",");
          const mimeType = meta.slice("data:".length).replace(";base64", "");
          return { inlineData: { mimeType, data } };
        })
      : [{ text: regularMsg.content as string }];
    contents.push({ role, parts });
    i++;
  }
  return contents;
}

/**
 * `candidates[0].finishReason` values that mean the response was refused or
 * filtered rather than completed — as opposed to `STOP` (normal) or
 * `MAX_TOKENS` (truncated, but real output). Unlike `promptFeedback.blockReason`
 * (checked before generation starts), these can arrive after partial text has
 * already streamed — e.g. the safety filter tripping mid-response.
 */
const GEMINI_BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "RECITATION",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
]);

/**
 * The `finishReason` values that mean the turn ended the way it meant to:
 * `STOP`, `MAX_TOKENS` (truncated but real, flagged below), and the
 * unspecified default some relays fill in. **Every other value fails the
 * request** — the known ones with their own wording below, the rest naming the
 * value. The alternative, reading an unrecognised reason as success, is the
 * silent kind of failure: `MALFORMED_FUNCTION_CALL` arrives with empty parts on
 * HTTP 200, and an agent loop reading that as "no tool call, no text" ends the
 * run as completed.
 */
const GEMINI_NORMAL_FINISH_REASONS = new Set(["STOP", "MAX_TOKENS", "FINISH_REASON_UNSPECIFIED"]);

/**
 * `finishReason` values that report a malformed *request* rather than a refused
 * response, each with what actually went wrong.
 *
 * These are the reason this check can't just be "is it in the blocked set":
 * a request that loses a thought signature comes back **HTTP 200 with a
 * finishReason**, so treating anything outside the blocked set as success reads
 * it as a normal short answer. And reporting it as a safety filter would send
 * the author looking at their prose for something that isn't there.
 */
const GEMINI_REQUEST_FAULTS: Record<string, string> = {
  // Thinking models bind their reasoning to a signature that must be echoed
  // back verbatim on later turns (see `_geminiModelParts`). This fires when one
  // went missing — a bug on this side, not anything the author wrote.
  MISSING_THOUGHT_SIGNATURE:
    "a thought signature was missing from the request history",
  // The model asked for a tool the request never offered.
  UNEXPECTED_TOOL_CALL: "the model called a tool that this request didn't declare",
  // The server cut a runaway tool loop short.
  TOO_MANY_TOOL_CALLS: "the model called tools too many times in a row",
  MALFORMED_RESPONSE: "the model returned a malformed response",
  // The model tried to call a tool and produced something that doesn't parse
  // as a call — the parts come back empty.
  MALFORMED_FUNCTION_CALL: "the model produced a tool call that could not be parsed",
  // The model declined to answer in the language of the request.
  LANGUAGE: "the request's language is not supported by this model",
  // An image-output model that produced no image.
  NO_IMAGE: "the model was expected to return an image but returned none",
};

/**
 * How the key is presented.
 *
 * `x-goog-api-key` is what Google's own endpoint wants, and stays the default.
 * Relays fronting Gemini commonly want `Authorization: Bearer` instead — an
 * endpoint expecting one and receiving the other answers 401, so this is the
 * difference between reachable and not. `both` covers a gateway whose docs
 * don't say which; it is offered only on the compat standard, since sending two
 * credentials to Google's own endpoint could only ever hurt.
 *
 * The query-string form (`?key=`) is deliberately absent: it leaks the key into
 * proxy logs and error messages.
 */
export function geminiAuthHeaders(apiKey: string, authMode?: AuthMode): Record<string, string> {
  const mode = authMode ?? "default";
  return {
    ...(mode === "bearer" ? {} : { "x-goog-api-key": apiKey }),
    ...(mode === "default" ? {} : { Authorization: `Bearer ${apiKey}` }),
  };
}

type GeminiTarget = Pick<ConnOptions, "platform" | "vertexAccountId" | "baseUrl" | "modelId" | "apiKey" | "authMode">;

export function geminiModelRequestUrl(target: GeminiTarget, action: ":generateContent" | ":streamGenerateContent?alt=sse"): string {
  if (usesVertexExpress(target.platform)) return vertexExpressModelUrl(target.modelId, action);
  if (target.vertexAccountId) return vertexModelUrl(target.baseUrl, target.modelId, action);
  return geminiUrl(target.baseUrl, `/models/${target.modelId}${action}`);
}

export async function geminiRequestAuth(target: GeminiTarget, purpose: "ai" | "probe", signal?: AbortSignal) {
  if (usesVertexExpress(target.platform)) {
    return { headers: vertexExpressHeaders(target.apiKey), redirect: "manual" as const };
  }
  if (target.vertexAccountId) {
    return { headers: await vertexAuthHeaders(target.vertexAccountId, purpose, signal), redirect: "manual" as const };
  }
  return { headers: geminiAuthHeaders(target.apiKey, target.authMode) };
}

export async function geminiErrorBody(response: Response, target: GeminiTarget): Promise<string> {
  const body = await response.text();
  const key = target.apiKey.trim();
  return usesVertexExpress(target.platform) && key ? body.split(key).join("[redacted]") : body;
}

/**
 * Every system message, joined — Gemini's one `systemInstruction`.
 *
 * Same hoist as the Anthropic adapter's `extractSystem`, for the same two
 * reasons: this wire has no system role inside `contents`, so a second system
 * message (a prefix, a pack instruction) must be joined in rather than left
 * behind — it used to be, silently, when only the first was read — and
 * part-array content is flattened to its text, where assigning it straight
 * across put an array where a string belongs.
 */
function geminiSystemText(messages: StreamMessage[]): string | undefined {
  const texts = messages
    .filter((m) => m.role === "system")
    .map((m) => {
      const c = (m as { content: unknown }).content;
      if (typeof c === "string") return c;
      if (!Array.isArray(c)) return "";
      return c
        .filter((p): p is { type: "text"; text: string } => (p as { type?: unknown }).type === "text")
        .map((p) => p.text)
        .join("");
    })
    .filter((t) => t.trim());
  return texts.length ? texts.join("\n\n") : undefined;
}

export async function streamGemini(opts: StreamOptions): Promise<void> {
  // Key goes in the x-goog-api-key header, never the URL — query strings leak
  // into proxy/server logs and error messages.
  const url = geminiModelRequestUrl(opts, ":streamGenerateContent?alt=sse");

  // Every decision about what this request carries is the plan's
  // (capability/plan.ts); this function only spells it.
  const plan = opts._plan ?? planRequest(opts);
  const systemText = geminiSystemText(opts.messages);
  const nonSystemMsgs = opts.messages.filter((m) => m.role !== "system");

  const body: Record<string, unknown> = {
    contents: convertToGeminiContents(nonSystemMsgs),
    ...opts.extraBody,
  };
  if (systemText) {
    body.systemInstruction = { parts: [{ text: systemText }] };
  }
  if (opts.tools?.length) {
    body.tools = [{
      functionDeclarations: opts.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      })),
    }];
    // Translate toolChoice → Gemini's functionCallingConfig. "auto"/undefined
    // leaves the default (AUTO). "required"/a specific function force a call
    // (ANY), optionally restricted to one allowed function name.
    // A forced choice the plan downgraded is `auto` here — the default, so no
    // config at all (RequestPlan.toolChoice).
    const tc = plan.toolChoice?.sent;
    if (tc && tc !== "auto") {
      const mode = tc === "none" ? "NONE" : "ANY";
      const allowed = typeof tc === "object" ? [tc.function.name] : undefined;
      body.toolConfig = {
        functionCallingConfig: {
          mode,
          ...(allowed ? { allowedFunctionNames: allowed } : {}),
        },
      };
    }
  }
  // The endpoint's own tools, each its own `tools[]` entry beside the function
  // declarations — and sent without them too: a standing permission, not a
  // per-task input (lib/ai/serverTools.ts).
  const builtIn = geminiServerTools(plan.serverTools);
  if (builtIn.length) {
    body.tools = [...((body.tools as unknown[] | undefined) ?? []), ...builtIn];
  }
  const safetySettings = toSafetySettingsArray(opts.safetySettings);
  if (safetySettings.length) {
    body.safetySettings = safetySettings;
  }

  // Same shared-territory merge as the thinking block below — and before it, so
  // a dialect that ever wanted to pin a temperature would still win. Absent
  // unless the author set one; 0 is a real value, hence the `!== undefined`.
  if (plan.temperature !== undefined) {
    body.generationConfig = {
      ...(body.generationConfig as Record<string, unknown> | undefined),
      temperature: plan.temperature,
    };
  }

  // Merged one level deep rather than assigned: `generationConfig` is shared
  // territory — JSON mode already puts `responseMimeType` there via extraBody,
  // and a plain assign in either direction would drop the other's field.
  const thinking = reasoningBody(plan.thinking.category, plan.thinking.effort);
  if (thinking) {
    body.generationConfig = {
      ...(body.generationConfig as Record<string, unknown> | undefined),
      ...(thinking.generationConfig as Record<string, unknown>),
    };
  }

  if (plan.gemini) {
    const config = { ...(body.generationConfig as Record<string, unknown> | undefined) };
    // These legacy knobs are ignored by Argon, including when supplied in extraBody.
    for (const key of ["temperature", "topP", "topK", "candidateCount"]) delete config[key];
    body.generationConfig = { ...config, maxOutputTokens: plan.gemini.maxOutputTokens };
  }

  // The wire body is a different shape from the caller's messages (contents,
  // not messages; thinking inside generationConfig), so the log's request entry
  // alone cannot show what was sent.
  const platform = costReportingPlatform(opts);
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let initialInputTokens: number | undefined;
  let totalReportedCost: number | null | undefined;
  let continuationToken: string | undefined;
  const seenTokens = new Set<string>();
  let truncated = false;
  // The candidate's finishReason, for the log — see the Chat Completions adapter.
  let stopReason: string | undefined;
  const geminiToolCalls: AccumulatedToolCall[] = [];
  // Accumulate ALL model parts across chunks (including thought/thoughtSignature parts)
  // so they can be echoed back verbatim in subsequent turns — required by thinking models.
  const geminiAllModelParts: unknown[] = [];
  // Searches, pages read and code run by the endpoint itself, for the log.
  const readServerTools = createGeminiServerToolReader();

  // Each hop is a separate billed attempt. Keep its last cumulative snapshot,
  // then add across hops; never send partial output back as new contents.
  for (let hop = 0; ; hop++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
    const requestBody = continuationToken ? { ...body, continuationToken } : body;
    opts._onRequestBody?.(requestBody);
    const auth = await geminiRequestAuth(opts, "ai", opts.signal);
    const res = await fetch(url, {
      method: "POST",
      ...auth,
      headers: { "Content-Type": "application/json", ...auth.headers, ...costReportHeaders(platform) },
      body: JSON.stringify(requestBody),
      signal: opts.signal,
    });
    if (!res.ok) {
      const err = refusalText(await geminiErrorBody(res, opts));
      throw new ProviderHttpError(res.status, `Gemini API error ${res.status} (${url}): ${err}`);
    }
    if (!res.body) throw new Error("Gemini: response has no stream body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let reportedCost: number | undefined;
    let nextToken: string | undefined;
    stopReason = undefined;

    // Carry an incomplete trailing line across reads: a single SSE line can be split
    // across network chunks, and parsing the halves would silently drop content.
    let buffer = "";

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(trimmed.slice(5).trim()) as Record<string, unknown>;
      } catch {
        return; // skip malformed SSE lines
      }
      if (json.usageMetadata) opts._onUsage?.(usageSnapshot("gemini", json.usageMetadata, reportedCostOf(platform, "gemini", json.usageMetadata)));
      if (json.error) {
        const err = json.error as { message?: string; status?: string; code?: number };
        const msg = err.message ?? JSON.stringify(json.error);
        throw new ProviderHttpError(typeof err.code === "number" ? err.code : 200, `Gemini: ${msg}`, err.status);
      }
      const blockReason = (json.promptFeedback as { blockReason?: string } | undefined)?.blockReason;
      if (blockReason) {
        throw new ProviderRefusalError(`Gemini blocked this request (${blockReason}). The content may have triggered a safety filter — try a different model or provider.`);
      }
      const candidate = (json.candidates as Array<{ content?: { parts?: unknown[] }; finishReason?: string; continuationToken?: string }> | undefined)?.[0];
      if (candidate?.continuationToken) nextToken = candidate.continuationToken;
      const rawParts: unknown[] = candidate?.content?.parts ?? [];
      const parts = rawParts as Array<{
        text?: string;
        thought?: boolean;
        thoughtSignature?: string;
        functionCall?: { name: string; args?: Record<string, unknown> };
      }>;
      for (const part of parts) {
        // Every part, thinking included, before any branching: the raw array is
        // what gets echoed back next turn, and a dropped thoughtSignature ends
        // the run with finishReason MISSING_THOUGHT_SIGNATURE. The one part left
        // out is a bare `{text: ""}` — the stream's closing chunk — which came
        // back refused through OrcaRouter's Vertex route ("required oneof field
        // 'data' must have one initialized field"; possibly the gateway dropping
        // the empty string on re-serialization, leaving `{}`). It carries
        // nothing, so leaving it out costs nothing anywhere; an empty text that
        // carries a signature is kept and was accepted (landscape.md §7 第十八个样本).
        if (!isBareEmptyText(part)) geminiAllModelParts.push(part);
        if (part.thought && part.text) {
          // Reasoning, kept away from `text`: that variant is what reaches the
          // manuscript. Arrives only when the request asked for it —
          // `includeThoughts` defaults to off (see reasoningBody).
          opts.onChunk({ reasoning: part.text });
        } else if (part.text) {
          opts.onChunk({ text: part.text });
        } else if (part.functionCall) {
          // Gemini sends complete functionCall objects (not streamed fragments)
          geminiToolCalls.push({
            index: geminiToolCalls.length,
            id: `gtc_${Date.now()}_${geminiToolCalls.length}`,
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          });
        }
      }
      // After the parts: a code run's call and result are parts of this same
      // block, and the answer's text that follows them streamed above.
      for (const serverTool of readServerTools(candidate)) opts.onChunk({ serverTool });
      const usage = json.usageMetadata as {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        toolUsePromptTokenCount?: number;
        cachedContentTokenCount?: number;
      } | undefined;
      if (usage) {
        // What the built-in tools fed back in (a page read, a code run's output)
        // is input billed beside the prompt, not inside `promptTokenCount` —
        // measured: prompt + candidates + thoughts + toolUse = total (第十八个样本「再补测」).
        inputTokens = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
        // Thinking models bill reasoning tokens as output, but candidatesTokenCount
        // excludes them — without this, a run that thinks for 5k tokens and
        // answers in 500 would record only 500 output tokens.
        outputTokens = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
        // A subset of promptTokenCount, not additional to it.
        cachedTokens = usage.cachedContentTokenCount ?? 0;
        reportedCost = reportedCostOf(platform, "gemini", usage) ?? reportedCost;
      }
      // Response-level block/filter — distinct from promptFeedback.blockReason
      // above, which only covers the request being refused before generation
      // starts. Left unhandled, a mid-generation filter trip ends the stream
      // with whatever text streamed so far, reported as a normal completion.
      if (candidate?.finishReason && GEMINI_BLOCKED_FINISH_REASONS.has(candidate.finishReason)) {
        throw new ProviderRefusalError(`Gemini blocked this response (${candidate.finishReason}). The content may have triggered a safety filter — try a different model or provider.`);
      }
      const fault = candidate?.finishReason && GEMINI_REQUEST_FAULTS[candidate.finishReason];
      if (fault) {
        throw new Error(`Gemini rejected this request (${candidate.finishReason}): ${fault}.`);
      }
      if (candidate?.finishReason) stopReason = candidate.finishReason;
      if (candidate?.finishReason === "MAX_TOKENS") truncated = true;
      if (candidate?.finishReason && !GEMINI_NORMAL_FINISH_REASONS.has(candidate.finishReason) &&
        !(plan.gemini && candidate.finishReason === "CONTINUATION")) {
        throw new Error(`Gemini ended this response abnormally (finishReason: ${candidate.finishReason}).`);
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      }
      buffer += decoder.decode();
      if (buffer.trim()) processLine(buffer);
      if (!stopReason) throw new Error("Gemini: stream interrupted before finishReason");
    } finally {
      // Abort/fault paths must release the network stream too; never replay paid
      // partial output automatically (checkpoint recovery needs output rollback).
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    totalInputTokens += inputTokens;
    totalOutputTokens += outputTokens;
    totalCachedTokens += cachedTokens;
    if (hop === 0) initialInputTokens = inputTokens;
    totalReportedCost = addReportedCost(totalReportedCost, reportedCost);
    if (stopReason !== "CONTINUATION") break;
    if (plan.gemini && totalOutputTokens >= plan.gemini.maxOutputTokens) {
      throw new Error("Gemini: continuation exceeded the configured total output budget");
    }
    if (!nextToken || seenTokens.has(nextToken) || hop >= 127) {
      throw new Error("Gemini: continuation checkpoint missing, repeated, or hop limit exceeded");
    }
    seenTokens.add(nextToken);
    continuationToken = nextToken;
    // Settle this completed network attempt before the next request's body hook
    // starts a new usage record. The final done chunk carries totals for display.
    opts._onUsageComplete?.();
  }

  if (geminiToolCalls.length > 0) {
    opts.onChunk({ toolCalls: geminiToolCalls, _geminiModelParts: geminiAllModelParts });
  }
  opts.onChunk({
    done: true, inputTokens: totalInputTokens, outputTokens: totalOutputTokens,
    ...(seenTokens.size ? { initialInputTokens } : {}),
    ...(truncated ? { truncated } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(totalCachedTokens ? { cachedTokens: totalCachedTokens } : {}),
    ...(typeof totalReportedCost === "number" ? { reportedCost: totalReportedCost } : {}),
  });
}
