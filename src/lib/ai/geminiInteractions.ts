/**
 * Gemini Interactions API streaming adapter — `POST {base}/interactions`
 * with SSE parsing and stateless multi-turn history (`store: false`).
 *
 * Unlike `generateContent` (`./gemini.ts`), Interactions uses `system_instruction`,
 * flat `input` steps (`user_input`, `thought`, `model_output`, `function_call`,
 * `function_result`), flat `{type: "function", ...}` tool definitions, typed
 * `step.*` / `interaction.*` SSE events, and top-level `response_format`.
 *
 * Server-side session management is disabled by default (`store: false` on
 * every request, never sending `previous_interaction_id` or `background: true`)
 * so this app retains full control over history, compaction, and trimming.
 */

import { fetch } from "../http";
import { planRequest } from "./capability/plan";
import { geminiAuthHeaders } from "./gemini";
import i18n from "../../i18n";
import { usesVertexExpress } from "./platforms";
import { vertexAuthHeaders, vertexInteractionsModelId, vertexInteractionsUrl } from "./vertexServiceAccount";
import { unsendablePart } from "./mediaParts";
import { reasoningBody } from "./reasoning";
import { refusalText } from "./refusal";
import { addReportedCost, costReportHeaders, costReportingPlatform, reportedCostOf } from "./reportedCost";
import { toInteractionsSafetySettingsArray } from "./safety";
import { geminiInteractionsServerTools, type ServerToolEvent } from "./serverTools";
import { usageSnapshot } from "./streamUsage";
import { createToolArgsProgress } from "./toolArgsProgress";
import {
  ProviderHttpError,
  type AccumulatedToolCall, type ContentPart, type InteractionStepCarry, type MessageContent, type StreamMessage, type StreamOptions,
} from "./types";
import { geminiInteractionsUrl } from "./urls";

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function parseJsonArgs(argsStr: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsStr);
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

function textOf(content: MessageContent): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function parseDataUrl(dataUrl: string): { mime_type: string; data: string } {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return { mime_type: "application/octet-stream", data: dataUrl };
  const meta = dataUrl.slice(0, comma);
  const data = dataUrl.slice(comma + 1);
  const mime_type = meta.replace(/^data:/i, "").replace(/;base64$/i, "") || "application/octet-stream";
  return { mime_type, data };
}

function toInteractionsContent(part: ContentPart): Record<string, unknown> {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image_url": {
      const { mime_type, data } = parseDataUrl(part.image_url.url);
      return {
        type: "image",
        mime_type,
        data,
        ...(part.image_url.detail ? { resolution: part.image_url.detail } : {}),
      };
    }
    case "file": {
      const { mime_type, data } = parseDataUrl(part.file.file_data);
      return { type: "document", mime_type, data };
    }
    default:
      throw unsendablePart("Gemini Interactions", part);
  }
}

/**
 * Convert the app's internal OpenAI-shaped history into Gemini Interactions
 * `system_instruction` + `input` steps for stateless (`store: false`) calls.
 */
export function toInteractionsInput(
  messages: StreamMessage[],
  modelId?: string,
): { systemInstruction?: string; input: Record<string, unknown>[] } {
  const toolCallIdToName = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && "tool_calls" in m && m.tool_calls) {
      for (const tc of m.tool_calls) toolCallIdToName.set(tc.id, tc.function.name);
    }
  }

  const systemTexts: string[] = [];
  const input: Record<string, unknown>[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = textOf(msg.content);
      if (text.trim()) systemTexts.push(text);
      continue;
    }

    if (msg.role === "tool") {
      const name = toolCallIdToName.get(msg.tool_call_id) ?? "unknown_function";
      input.push({
        type: "function_result",
        call_id: msg.tool_call_id,
        name,
        result: [{ type: "text", text: msg.content }],
      });
      continue;
    }

    if (msg.role === "assistant") {
      const carried = msg._interactionSteps;
      if (carried && carried.steps.length > 0 && (!modelId || carried.modelId === modelId)) {
        for (const step of carried.steps) input.push(step as Record<string, unknown>);
        continue;
      }
      if ("tool_calls" in msg && msg.tool_calls) {
        const text = textOf(msg.content ?? "");
        if (text.trim()) {
          input.push({ type: "model_output", content: [{ type: "text", text }] });
        }
        for (const tc of msg.tool_calls) {
          input.push({
            type: "function_call",
            id: tc.id,
            name: tc.function.name,
            arguments: parseJsonArgs(tc.function.arguments),
          });
        }
        continue;
      }
      input.push({
        type: "model_output",
        content: [{ type: "text", text: textOf(msg.content ?? "") }],
      });
      continue;
    }

    const content = Array.isArray(msg.content)
      ? msg.content.map(toInteractionsContent)
      : [{ type: "text", text: msg.content }];
    input.push({ type: "user_input", content });
  }

  return {
    ...(systemTexts.length ? { systemInstruction: systemTexts.join("\n\n") } : {}),
    input,
  };
}

function toInteractionsToolChoice(tc: StreamOptions["toolChoice"]): unknown {
  if (!tc || tc === "auto") return undefined;
  if (tc === "none") return "none";
  if (tc === "required") return "any";
  return { allowed_tools: { mode: "any", tools: [tc.function.name] } };
}

function mergeGenerationConfig(
  base: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !patch) return undefined;
  return { ...(base ?? {}), ...(patch ?? {}) };
}

function readServerToolStep(
  step: Record<string, unknown>,
  prefix: string,
  idx: number,
): ServerToolEvent | null {
  const type = step.type;
  if (type === "google_search_call") {
    const id = `${prefix}_${typeof step.id === "string" && step.id ? step.id : `search_${idx}`}`;
    const args = asRecord(step.arguments);
    const queries = Array.isArray(args?.queries)
      ? args.queries.filter((q): q is string => typeof q === "string")
      : typeof args?.query === "string" ? [args.query] : [];
    if (!queries.length) return null;
    return { phase: "call", id, name: "web_search", input: { queries } };
  }
  if (type === "google_search_result") {
    const id = `${prefix}_${typeof step.call_id === "string" && step.call_id ? step.call_id : `search_${idx}`}`;
    const rawResults = Array.isArray(step.result) ? step.result : [];
    const results = rawResults.flatMap((raw) => {
      const r = asRecord(raw);
      const url = typeof r?.url === "string" ? r.url : "";
      const title = typeof r?.title === "string" ? r.title : "";
      if (!url && !title) return [];
      return [{
        title: title || url,
        url,
        ...(typeof r?.snippet === "string" && r.snippet.trim() ? { content: r.snippet } : {}),
      }];
    });
    if (!results.length && !step.is_error) return null;
    return {
      phase: "result",
      id,
      name: "web_search",
      results,
      ...(step.is_error ? { error: "failed" } : {}),
    };
  }
  if (type === "url_context_call") {
    const id = `${prefix}_${typeof step.id === "string" && step.id ? step.id : `url_${idx}`}`;
    const args = asRecord(step.arguments);
    const urls = Array.isArray(args?.urls) ? args.urls.filter((u): u is string => typeof u === "string") : [];
    if (!urls.length) return null;
    return { phase: "call", id, name: "web_extractor", input: { urls } };
  }
  if (type === "url_context_result") {
    const id = `${prefix}_${typeof step.call_id === "string" && step.call_id ? step.call_id : `url_${idx}`}`;
    const rawResults = Array.isArray(step.result) ? step.result : [];
    const results = rawResults.flatMap((raw) => {
      const r = asRecord(raw);
      const url = typeof r?.url === "string" ? r.url : "";
      if (!url) return [];
      const title = typeof r?.title === "string" && r.title ? r.title : url;
      const snippet = typeof r?.snippet === "string" && r.snippet.trim() ? r.snippet : undefined;
      return [{ title, url, ...(snippet ? { content: snippet } : {}) }];
    });
    const failed = rawResults.find((raw) => {
      const st = asRecord(raw)?.status;
      return typeof st === "string" && st !== "success";
    });
    const error = step.is_error ? "error" : (asRecord(failed)?.status as string | undefined);
    if (!results.length && !error) return null;
    return {
      phase: "result",
      id,
      name: "web_extractor",
      results,
      ...(error ? { error } : {}),
    };
  }
  if (type === "code_execution_call") {
    const id = `${prefix}_${typeof step.id === "string" && step.id ? step.id : `code_${idx}`}`;
    const args = asRecord(step.arguments);
    if (!args) return null;
    return {
      phase: "call",
      id,
      name: "code_interpreter",
      input: {
        ...(typeof args.code === "string" ? { code: args.code } : {}),
        ...(typeof args.language === "string" ? { language: args.language } : {}),
      },
    };
  }
  if (type === "code_execution_result") {
    const id = `${prefix}_${typeof step.call_id === "string" && step.call_id ? step.call_id : `code_${idx}`}`;
    const output = typeof step.result === "string" ? step.result.trim() : "";
    if (!output && !step.is_error) return null;
    return {
      phase: "result",
      id,
      name: "code_interpreter",
      results: [],
      ...(output ? { output } : {}),
      ...(step.is_error ? { error: "failed" } : {}),
    };
  }
  return null;
}

export async function streamGeminiInteractions(opts: StreamOptions): Promise<void> {
  if (usesVertexExpress(opts.platform)) throw new Error(i18n.t("aiConfig.providers.vertex.expressLimits"));
  const vertex = opts.vertexAccountId;
  const url = vertex ? vertexInteractionsUrl(opts.baseUrl) : geminiInteractionsUrl(opts.baseUrl);
  const wireModelId = vertex ? vertexInteractionsModelId(opts.modelId) : opts.modelId;
  const plan = opts._plan ?? planRequest(opts);
  const { systemInstruction, input } = toInteractionsInput(opts.messages, opts.modelId);

  const body: Record<string, unknown> = {
    model: wireModelId,
    ...(systemInstruction !== undefined ? { system_instruction: systemInstruction } : {}),
    input,
    ...opts.extraBody,
    // Server-side session storage is disabled by default so this app retains
    // full control over local history, compaction, and context trimming.
    store: false,
    stream: true,
  };

  const fnTools = opts.tools?.length
    ? opts.tools.map((t) => ({
        type: "function",
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      }))
    : [];
  const builtIn = geminiInteractionsServerTools(plan.serverTools);
  if (fnTools.length || builtIn.length) {
    body.tools = [...fnTools, ...builtIn];
  }

  let genConfig = asRecord(body.generation_config);
  if (opts.tools?.length) {
    const tc = toInteractionsToolChoice(plan.toolChoice?.sent);
    if (tc !== undefined) genConfig = mergeGenerationConfig(genConfig, { tool_choice: tc });
  }
  const thinking = reasoningBody(plan.thinking.category, plan.thinking.effort);
  if (thinking?.generation_config) {
    genConfig = mergeGenerationConfig(genConfig, asRecord(thinking.generation_config));
  }
  if (plan.gemini) {
    genConfig = mergeGenerationConfig(genConfig, { max_output_tokens: plan.gemini.maxOutputTokens });
  }
  if (genConfig && Object.keys(genConfig).length > 0) {
    body.generation_config = genConfig;
  }

  const safetySettings = toInteractionsSafetySettingsArray(opts.safetySettings);
  if (safetySettings.length) {
    body.safety_settings = safetySettings;
  }

  const platform = costReportingPlatform(opts);
  const prefix = `gi${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let initialInputTokens: number | undefined;
  let totalReportedCost: number | null | undefined;
  let continuationToken: string | undefined;
  const seenTokens = new Set<string>();
  let truncated = false;
  let stopReason: string | undefined;
  const allToolCalls: AccumulatedToolCall[] = [];
  const allSteps: unknown[] = [];

  for (let hop = 0; ; hop++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
    const requestBody = continuationToken ? { ...body, continuation_token: continuationToken } : body;
    opts._onRequestBody?.(requestBody);

    const auth = vertex
      ? await vertexAuthHeaders(vertex, "ai", opts.signal)
      : geminiAuthHeaders(opts.apiKey, opts.authMode);
    const res = await fetch(url, {
      method: "POST",
      ...(vertex ? { redirect: "manual" as const } : {}),
      headers: {
        "Content-Type": "application/json",
        ...auth,
        ...costReportHeaders(platform),
      },
      body: JSON.stringify(requestBody),
      signal: opts.signal,
    });
    if (!res.ok) {
      const err = refusalText(await res.text());
      throw new ProviderHttpError(res.status, `Gemini Interactions API error ${res.status} (${url}): ${err}`);
    }
    if (!res.body) throw new Error("Gemini Interactions: response has no stream body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let hopInitialInput: number | undefined;
    let reportedCost: number | undefined;
    let nextToken: string | undefined;
    let completedInteraction: Record<string, unknown> | undefined;

    const stepsByIndex = new Map<number, Record<string, unknown>>();
    const callsByIndex = new Map<number, { id: string; name: string; argsStr: string; argsObj?: Record<string, unknown> }>();
    const seenServerEvents = new Set<string>();
    let lastSearchEventId: string | undefined;
    const searchResultsById = new Map<string, Map<string, { title: string; url: string; content?: string }>>();
    const reportToolArgs = createToolArgsProgress(opts.onChunk);
    const argChars = () => {
      let n = 0;
      for (const c of callsByIndex.values()) n += c.argsStr.length;
      return n;
    };

    const emitServerEvent = (e: ServerToolEvent | null) => {
      if (!e) return;
      if (e.name === "web_search" && e.phase === "call") {
        lastSearchEventId = e.id;
      } else if (e.name === "web_search" && e.phase === "result" && e.results.length) {
        let bucket = searchResultsById.get(e.id);
        if (!bucket) {
          bucket = new Map();
          searchResultsById.set(e.id, bucket);
        }
        for (const r of e.results) {
          if (r.url && !bucket.has(r.url)) bucket.set(r.url, r);
        }
      }
      const key = `${e.phase}:${e.id}:${e.phase === "call" ? JSON.stringify(e.input) : `${e.results.length}:${e.output ?? ""}:${e.error ?? ""}`}`;
      if (seenServerEvents.has(key)) return;
      seenServerEvents.add(key);
      opts.onChunk({ serverTool: e });
    };

    const readUsage = (rawUsage: unknown) => {
      const u = asRecord(rawUsage);
      if (!u) return;
      const snap = usageSnapshot("gemini_interactions", u, reportedCostOf(platform, "gemini_interactions", u));
      opts._onUsage?.(snap);
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      inputTokens = n(u.total_input_tokens) + n(u.total_tool_use_tokens);
      outputTokens = n(u.total_output_tokens) + n(u.total_thought_tokens);
      cachedTokens = n(u.total_cached_tokens);
      if (typeof u.initial_input_tokens === "number" && Number.isFinite(u.initial_input_tokens)) {
        hopInitialInput = u.initial_input_tokens;
      }
      reportedCost = reportedCostOf(platform, "gemini_interactions", u) ?? reportedCost;
    };

    const ensureStep = (idx: number, type: string): Record<string, unknown> => {
      let step = stepsByIndex.get(idx);
      if (!step) {
        step = { type };
        stepsByIndex.set(idx, step);
      }
      return step;
    };

    const appendTextBlock = (arr: unknown[], text: string) => {
      const last = asRecord(arr[arr.length - 1]);
      if (last && last.type === "text" && typeof last.text === "string") {
        last.text += text;
      } else {
        arr.push({ type: "text", text });
      }
    };

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const raw = trimmed.slice(5).trim();
      if (!raw || raw === "[DONE]") return;
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      const eventType = json.event_type;
      if (eventType === "error" || (json.error && typeof eventType !== "string")) {
        const err = asRecord(json.error);
        const msg = (typeof err?.message === "string" && err.message) || (typeof json.message === "string" && json.message) || JSON.stringify(json.error ?? json);
        const code = err?.code ?? json.code;
        const providerStatus = err?.status ?? json.status;
        throw new ProviderHttpError(res.status, `Gemini Interactions: ${msg}`,
          typeof code === "string" ? code : typeof providerStatus === "string" ? providerStatus : undefined,
          typeof code === "number" ? code : undefined);
      }

      switch (eventType) {
        case "step.start": {
          const idx = typeof json.index === "number" ? json.index : 0;
          const step = asRecord(json.step);
          if (!step || typeof step.type !== "string") break;
          const copy: Record<string, unknown> = { ...step };
          if (step.type === "thought") {
            const summary = Array.isArray(step.summary) ? step.summary.map((item) => ({ ...(asRecord(item) ?? {}) })) : [];
            copy.summary = summary;
            for (const item of summary) {
              if (item.type === "text" && typeof item.text === "string" && item.text) {
                opts.onChunk({ reasoning: item.text });
              }
            }
          } else if (step.type === "model_output") {
            const content = Array.isArray(step.content) ? step.content.map((item) => ({ ...(asRecord(item) ?? {}) })) : [];
            copy.content = content;
            for (const item of content) {
              if (item.type === "text" && typeof item.text === "string" && item.text) {
                opts.onChunk({ text: item.text });
              }
            }
          } else if (step.type === "function_call") {
            const id = typeof step.id === "string" && step.id ? step.id : `gtc_${Date.now()}_${allToolCalls.length + callsByIndex.size}`;
            const name = typeof step.name === "string" ? step.name : "";
            const argsObj = asRecord(step.arguments);
            copy.id = id;
            callsByIndex.set(idx, { id, name, argsStr: "", ...(argsObj ? { argsObj } : {}) });
          } else {
            emitServerEvent(readServerToolStep(copy, `${prefix}_h${hop}`, idx));
          }
          stepsByIndex.set(idx, copy);
          break;
        }
        case "step.delta": {
          const meta = asRecord(json.metadata);
          if (meta?.total_usage) readUsage(meta.total_usage);
          const idx = typeof json.index === "number" ? json.index : 0;
          const delta = asRecord(json.delta);
          if (!delta || typeof delta.type !== "string") break;
          if (delta.type === "text" && typeof delta.text === "string") {
            if (delta.text) opts.onChunk({ text: delta.text });
            const step = ensureStep(idx, "model_output");
            if (!Array.isArray(step.content)) step.content = [];
            if (delta.text) appendTextBlock(step.content as unknown[], delta.text);
          } else if (delta.type === "thought_summary") {
            const content = asRecord(delta.content);
            if (content) {
              const step = ensureStep(idx, "thought");
              if (!Array.isArray(step.summary)) step.summary = [];
              if (content.type === "text" && typeof content.text === "string") {
                if (content.text) {
                  opts.onChunk({ reasoning: content.text });
                  appendTextBlock(step.summary as unknown[], content.text);
                }
              } else {
                (step.summary as unknown[]).push(content);
              }
            }
          } else if (delta.type === "thought_signature") {
            const step = ensureStep(idx, "thought");
            if (typeof delta.signature === "string") step.signature = delta.signature;
          } else if (delta.type === "arguments_delta" && typeof delta.arguments === "string") {
            let entry = callsByIndex.get(idx);
            if (!entry) {
              entry = { id: `gtc_${Date.now()}_${allToolCalls.length + callsByIndex.size}`, name: "", argsStr: "" };
              callsByIndex.set(idx, entry);
            }
            entry.argsStr += delta.arguments;
            reportToolArgs(() => ({ name: entry!.name, chars: argChars() }));
          } else if (delta.type === "text_annotation_delta") {
            if (lastSearchEventId && Array.isArray(delta.annotations)) {
              let bucket = searchResultsById.get(lastSearchEventId);
              if (!bucket) {
                bucket = new Map();
                searchResultsById.set(lastSearchEventId, bucket);
              }
              let added = false;
              for (const raw of delta.annotations) {
                const ann = asRecord(raw);
                const url = typeof ann?.url === "string" ? ann.url : "";
                if (!url) continue;
                const title = typeof ann?.title === "string" && ann.title ? ann.title : url;
                if (!bucket.has(url)) {
                  bucket.set(url, { title, url });
                  added = true;
                }
              }
              if (added) {
                emitServerEvent({
                  phase: "result",
                  id: lastSearchEventId,
                  name: "web_search",
                  results: [...bucket.values()],
                });
              }
            }
          } else {
            const step = ensureStep(idx, delta.type);
            for (const [k, v] of Object.entries(delta)) {
              if (k !== "type" && v !== undefined) step[k] = v;
            }
            emitServerEvent(readServerToolStep(step, `${prefix}_h${hop}`, idx));
          }
          break;
        }
        case "step.stop": {
          if (json.usage) readUsage(json.usage);
          const idx = typeof json.index === "number" ? json.index : 0;
          const call = callsByIndex.get(idx);
          const step = stepsByIndex.get(idx);
          if (call && step && call.argsStr) {
            step.arguments = parseJsonArgs(call.argsStr);
          }
          break;
        }
        case "interaction.status_update": {
          if (json.usage) readUsage(json.usage);
          if (typeof json.continuation_token === "string" && json.continuation_token) {
            nextToken = json.continuation_token;
          }
          if (json.status === "failed") {
            throw new ProviderHttpError(200, "Gemini Interactions: interaction failed");
          }
          if (json.status === "cancelled") {
            throw new Error("Gemini Interactions: interaction was cancelled");
          }
          break;
        }
        case "interaction.completed": {
          const interaction = asRecord(json.interaction) ?? {};
          completedInteraction = interaction;
          if (interaction.usage) readUsage(interaction.usage);
          if (typeof interaction.continuation_token === "string" && interaction.continuation_token) {
            nextToken = interaction.continuation_token;
          }
          break;
        }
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
      if (!completedInteraction) {
        throw new Error("Gemini Interactions: stream interrupted before interaction.completed");
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    const interaction = completedInteraction;
    const status = typeof interaction.status === "string" ? interaction.status : "completed";
    if (status === "failed") {
      const errors = Array.isArray(interaction.errors)
        ? interaction.errors
            .map((e) => asRecord(e)?.message)
            .filter((m): m is string => typeof m === "string" && !!m)
        : [];
      throw new ProviderHttpError(200, `Gemini Interactions: ${errors.join("; ") || "interaction failed"}`);
    }
    if (status === "cancelled") {
      throw new Error("Gemini Interactions: interaction was cancelled");
    }
    if (status === "incomplete") truncated = true;
    stopReason = status;

    const finalSteps = Array.isArray(interaction.steps) && interaction.steps.length > 0
      ? interaction.steps
      : [...stepsByIndex.entries()].sort(([a], [b]) => a - b).map(([, step]) => step);

    finalSteps.forEach((rawStep, stepIdx) => {
      allSteps.push(rawStep);
      const step = asRecord(rawStep);
      if (!step) return;
      if (Array.isArray(interaction.steps) && interaction.steps.length > 0) {
        emitServerEvent(readServerToolStep(step, `${prefix}_h${hop}`, stepIdx));
      }
    });

    if (callsByIndex.size > 0) {
      for (const [, call] of [...callsByIndex.entries()].sort(([a], [b]) => a - b)) {
        allToolCalls.push({
          index: allToolCalls.length,
          id: call.id,
          name: call.name,
          arguments: call.argsStr || JSON.stringify(call.argsObj ?? {}),
        });
      }
    } else if (Array.isArray(interaction.steps)) {
      for (const rawStep of interaction.steps) {
        const step = asRecord(rawStep);
        if (step?.type === "function_call" && typeof step.name === "string") {
          allToolCalls.push({
            index: allToolCalls.length,
            id: typeof step.id === "string" && step.id ? step.id : `gtc_${Date.now()}_${allToolCalls.length}`,
            name: step.name,
            arguments: JSON.stringify(asRecord(step.arguments) ?? {}),
          });
        }
      }
    }

    totalInputTokens += inputTokens;
    totalOutputTokens += outputTokens;
    totalCachedTokens += cachedTokens;
    if (hop === 0) initialInputTokens = hopInitialInput ?? inputTokens;
    totalReportedCost = addReportedCost(totalReportedCost, reportedCost);

    if (status !== "requires_continuation") break;
    if (plan.gemini && totalOutputTokens >= plan.gemini.maxOutputTokens) {
      throw new Error("Gemini Interactions: continuation exceeded the configured total output budget");
    }
    if (!nextToken || seenTokens.has(nextToken) || hop >= 127) {
      throw new Error("Gemini Interactions: continuation checkpoint missing, repeated, or hop limit exceeded");
    }
    seenTokens.add(nextToken);
    continuationToken = nextToken;
    opts._onUsageComplete?.();
  }

  const carry: InteractionStepCarry | undefined = allSteps.length
    ? { modelId: opts.modelId, steps: allSteps }
    : undefined;

  if (allToolCalls.length > 0) {
    opts.onChunk({ toolCalls: allToolCalls, ...(carry ? { _interactionSteps: carry } : {}) });
  }
  opts.onChunk({
    done: true,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    ...(carry ? { _interactionSteps: carry } : {}),
    ...(seenTokens.size ? { initialInputTokens } : {}),
    ...(truncated ? { truncated } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(totalCachedTokens ? { cachedTokens: totalCachedTokens } : {}),
    ...(typeof totalReportedCost === "number" ? { reportedCost: totalReportedCost } : {}),
  });
}
