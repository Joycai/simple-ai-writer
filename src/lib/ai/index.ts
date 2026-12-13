/**
 * Streaming AI client supporting OpenAI Chat Completions (and compatible),
 * OpenAI Responses (and compatible), Gemini, Anthropic and DashScope's native
 * protocol. Entry point: `streamCompletion` dispatches to the provider adapters
 * in ./openai, ./responses, ./gemini, ./anthropic and ./dashscope. Shared protocol types live in ./types.
 */

import { withAiActivity } from "../aiActivity";
import { loadApiKey } from "../keyStore";
import { admittedMediaOf, connOptions } from "./conn";
import { runModelGroup } from "./modelGroupRun";
import { recordRunOutcome } from "./modelHealth";
import { carryScope, projectCarry } from "./carryScope";
import { createStreamUsage } from "./streamUsage";
import i18n from "../../i18n";
import { streamAnthropic } from "./anthropic";
import { streamDashscope } from "./dashscope";
import { beginApiLog } from "./apiLog";
import { streamGemini } from "./gemini";
import { streamGeminiInteractions } from "./geminiInteractions";
import { streamOpenAI } from "./openai";
import { streamResponses } from "./responses";
import { estimateMessagesTokens, estimateToolsTokens } from "./tokenEstimate";
import { carried, trusted } from "./capability/intent";
import { classify, noteLearned } from "./capability/learned";
import { isForcedToolChoice, planRequest, type RequestPlan } from "./capability/plan";
import type { StructuredOutputMode } from "./jsonMode";
import {
  applyPrefix, ContextSizeError, familyOf, ImagePayloadError, StreamStallError,
  type MessageContent, type StreamMessage, type StreamOptions,
} from "./types";
import { imagePayload, MAX_REQUEST_IMAGE_CHARS } from "./imagePart";
import { admitMedia, partKind, type MediaKind } from "./mediaParts";

export * from "./types";

// ── Stream watchdog (docs/feature/agent/window-edge-plan.md D7) ─────────────
//
// Without one, a stream the endpoint stops feeding — a relay that drops the
// upstream but keeps the socket open, a local server whose model failed to
// load — is awaited forever. The round timer in the execution log keeps
// ticking, the chat keeps its slot in the run queue, and nothing ever says why.
//
// Both limits are deliberately long, because on a local server long silences
// are normal. Measured on LM Studio (qwen3.8-27b, 32k): prefill runs ~1.5k
// tokens/s with nothing on the wire, and a tool call's arguments arrive in one
// piece at the end — 2,826 characters of `create_file` content were 32.6 s of
// total silence after the call's name, i.e. a 15k-character chapter is minutes.
// The watchdog is for streams that have died, not ones that are slow.

/** Base wait for the first chunk: model load, a queue, the first tokens. */
export const FIRST_CHUNK_BASE_MS = 120_000;
/** Prefill speed the first-chunk deadline assumes — slow local hardware, on purpose. */
const PREFILL_TOKENS_PER_SECOND = 150;
/**
 * Longest silence between two chunks once output has started. Ten minutes:
 * about 50k characters of buffered tool arguments at the speed measured above,
 * more than any single call the runtime asks for.
 */
export const STREAM_IDLE_MS = 600_000;

/** The first-chunk deadline for a request of this estimated size. */
export function firstChunkDeadlineMs(estimatedInputTokens: number): number {
  return FIRST_CHUNK_BASE_MS + Math.ceil((Math.max(0, estimatedInputTokens) / PREFILL_TOKENS_PER_SECOND) * 1000);
}

/**
 * The caller's signal plus the two deadlines.
 *
 * One timer, re-armed only when it fires early, rather than a clearTimeout and
 * setTimeout per chunk — a reasoning stream delivers chunks per token. Not
 * `AbortSignal.any`: this runs in a webview whose Chromium is whatever the OS
 * shipped (the same reason as `image.ts` `withDeadline`).
 */
function createStallWatch(outer: AbortSignal | undefined, firstMs: number, idleMs: number) {
  const ctrl = new AbortController();
  let stall: StreamStallError | null = null;
  let phase: StreamStallError["phase"] = "first-chunk";
  let limit = firstMs;
  let deadline = Date.now() + firstMs;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = () => {
    const left = deadline - Date.now();
    if (left > 0) {
      timer = setTimeout(tick, left);
      return;
    }
    stall = new StreamStallError(phase, limit);
    ctrl.abort(stall);
  };
  timer = setTimeout(tick, firstMs);

  const onAbort = () => ctrl.abort(outer?.reason);
  if (outer?.aborted) ctrl.abort(outer.reason);
  else outer?.addEventListener("abort", onAbort, { once: true });

  return {
    signal: ctrl.signal,
    /** A new continuation hop gets its own full first-chunk allowance. */
    restart() {
      phase = "first-chunk";
      limit = firstMs;
      deadline = Date.now() + firstMs;
      clearTimeout(timer);
      timer = setTimeout(tick, firstMs);
    },
    /** A chunk arrived: the stream is alive, and from here the idle limit applies. */
    alive() {
      deadline = Date.now() + idleMs;
      if (phase === "first-chunk") {
        phase = "idle";
        limit = idleMs;
        // The pending timer was set for the first-chunk limit, which can be the
        // later of the two on a huge prompt; re-arm so the idle limit holds.
        clearTimeout(timer);
        timer = setTimeout(tick, idleMs);
      }
    },
    stalled: () => stall,
    done() {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    },
  };
}

/** What a finished call reports back beyond its chunks. */
interface StreamResult {
  /** The JSON tier the request that went through was shaped with; absent without `structured`. */
  structured?: StructuredOutputMode;
}

/**
 * The one entry point, and the one fallback executor
 * (docs/api/capability-resolution-lld.md §3.7, P7).
 *
 * Some refusals are not recoverable from the config: DeepSeek V4 answers a
 * forced `tool_choice` with a 400 while it thinks, a relay rejects
 * `response_format`, a model refuses strict `json_schema`. The endpoint's 400
 * says so before generating anything, so each is learned (./capability/learned)
 * and the request is planned again under the lowered ceiling and re-sent.
 * A refusal is only learned about a fact the request carried, as
 * a ceiling strictly below what it carried (`LEARN_RULES`), and the next plan
 * is capped by it — so every retry sends strictly less, and with forcing on two
 * levels and JSON on three the loop ends within three retries.
 */
export function streamCompletion(opts: StreamOptions): Promise<StreamResult> {
  return withAiActivity(opts.signal, () =>
    opts.modelGroup ? streamGroup(opts, opts.modelGroup) : streamCompletionInner(opts),
  );
}

function streamGroup(opts: StreamOptions, group: NonNullable<StreamOptions["modelGroup"]>): Promise<StreamResult> {
  const requiredMedia = new Set<MediaKind>();
  for (const message of opts.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const kind = partKind(part);
      if (kind) requiredMedia.add(kind);
    }
  }
  return runModelGroup(group, async ({ model, provider }, index, markDelivered) => {
    const primary = index === 0;
    const transport = primary ? { ...opts, modelGroup: undefined } : connOptions({
      model, provider,
      apiKey: provider.id === group.candidates[0].provider.id ? opts.apiKey : (await loadApiKey(provider.id)) ?? "",
    });
    try {
      opts.onModelGroupConnection?.({ model, provider, apiKey: transport.apiKey }, index);
      const result = await streamCompletionInner({
        ...opts, ...transport, ...opts.modelGroupOverrides,
        collectUsageSettlement: undefined,
        accounting: opts.accounting && { ...opts.accounting, model },
        // A caller can withhold endpoint tools (for example during finalization).
        // On a new model retain only the tools the caller and that model both selected.
        serverTools: primary ? opts.serverTools : opts.serverTools?.filter((tool) => transport.serverTools?.includes(tool)),
        onChunk: (chunk) => {
          if (("text" in chunk && chunk.text) || "toolCalls" in chunk || "serverTool" in chunk || "done" in chunk) markDelivered();
          opts.onChunk(chunk);
        },
      });
      recordRunOutcome(model.id, null);
      return result;
    } catch (error) {
      if (!opts.signal?.aborted) recordRunOutcome(model.id, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }, {
    signal: opts.signal,
    cursor: opts.modelGroupCursor,
    onAttempt: opts.onModelGroupAttempt,
    skipReason: ({ model, provider }) => {
      const allowed = admittedMediaOf(model, provider);
      if ([...requiredMedia].some((kind) => !allowed[kind])) return i18n.t("ai.modelGroupMediaUnsupported");
      if (opts.requiredServerTools?.some((tool) => !model.serverTools?.includes(tool))) return i18n.t("ai.modelGroupToolsUnsupported");
      if (opts.tools?.length && !planRequest({ ...opts, ...connOptions({ model, provider, apiKey: "" }) }).functionCalling) {
        return i18n.t("ai.modelGroupFunctionCallingUnsupported");
      }
    },
  });
}

async function streamCompletionInner(opts: StreamOptions): Promise<StreamResult> {
  if (opts.retrieval) throw new Error(i18n.t("semantic.notConversational"));
  const scope = await carryScope(opts);
  const merged: StreamOptions = {
    ...opts, messages: applyPrefix(projectCarry(opts.messages, scope), opts.prefix),
    onChunk: (chunk) => opts.onChunk(
      "toolCalls" in chunk || ("done" in chunk && (chunk._responseItems || chunk._interactionSteps || chunk._reasoning || chunk._thinkingBlocks))
        ? { ...chunk, _carryScope: scope } : chunk,
    ),
  };
  for (;;) {
    // What the request carries, decided once per attempt for whichever adapter
    // spells it — the forced choice and the JSON tier read the learned store.
    // The history may hold media attached under another model; what goes out
    // is what this route and model admit (`plan.media`), the rest as a note,
    // and every clip at this request's fps (`plan.clipFps`).
    const plan = planRequest(merged);
    const admitted = { ...merged, messages: admitMedia(merged.messages, plan.media, plan.clipFps) };
    if (!(await sendOnce(shape(admitted, plan.json), plan))) return plan.json ? { structured: plan.json.mode } : {};
  }
}

/**
 * The JSON shaping put on the request: its fields merged into `extraBody`, its
 * cue appended to the last user turn — inside that turn rather than as a turn
 * of its own, since some local chat templates reject two user turns in a row.
 */
function shape(req: StreamOptions, json: RequestPlan["json"]): StreamOptions {
  if (!json) return req;
  return {
    ...req,
    ...(json.extraBody ? { extraBody: { ...req.extraBody, ...json.extraBody } } : {}),
    ...(json.cue ? { messages: withCue(req.messages, json.cue) } : {}),
  };
}

function withCue(messages: StreamMessage[], cue: string): StreamMessage[] {
  let at = messages.length - 1;
  while (at >= 0 && messages[at].role !== "user") at--;
  if (at < 0) return [...messages, { role: "user", content: cue }];
  const turn = messages[at] as { role: "user"; content: MessageContent };
  const content: MessageContent = typeof turn.content === "string"
    ? `${turn.content}\n\n${cue}`
    : [...turn.content, { type: "text", text: cue }];
  return messages.map((m, i) => (i === at ? { ...turn, content } : m));
}

/**
 * One request. Resolves false when it went through; true when the endpoint
 * refused something the request carried and a ceiling went down, so it is
 * worth planning again. Any other failure is thrown as it came.
 */
async function sendOnce(req: StreamOptions, plan: RequestPlan): Promise<boolean> {
  const log = beginApiLog(req);
  const estimated = estimateMessagesTokens(req.messages) + estimateToolsTokens(req.tools);
  // Only the author's window refuses a request: a table's may be wrong for this
  // endpoint, and a wrong one here means nothing is sent at all (TRUST.contextGate).
  const gate = trusted(carried(req.contextSize, req.provenance?.contextSize), "contextGate");
  if (gate && estimated > gate) {
    const err = new ContextSizeError(estimated, gate);
    log.error(err);
    throw err;
  }
  const images = imagePayload(req.messages);
  if (images.chars > MAX_REQUEST_IMAGE_CHARS) {
    const err = new ImagePayloadError(images.count, images.chars, MAX_REQUEST_IMAGE_CHARS);
    log.error(err);
    throw err;
  }
  // Whether anything has reached the caller yet. A retry is only ever correct
  // on a request that failed before its first chunk — which is where a refused
  // parameter fails, the status line arriving before generation — and this is
  // what says so rather than an assumption about the adapters.
  let streamed = false;
  const watch = createStallWatch(req.signal, Math.max(firstChunkDeadlineMs(estimated), plan.gemini?.readTimeoutMs ?? 0),
    Math.max(STREAM_IDLE_MS, plan.gemini?.readTimeoutMs ?? 0));
  const usage = createStreamUsage(req.accounting, req.onModelGroupCost);
  let outcome: "complete" | "failed" | "cancelled" = "failed";
  const wrapped: StreamOptions = {
    ...req,
    _onUsage: (snapshot) => {
      usage.snapshot(snapshot);
      if (Object.keys(snapshot).length) { streamed = true; watch.alive(); }
    },
    _onUsageComplete: () => usage.complete(),
    _plan: plan,
    signal: watch.signal,
    // Wired here, not by callers: it is the log's own plumbing. An adapter that
    // sends several requests for one call reports each of them through it.
    // A caller's own hook still runs: the live probes read the bodies they sent
    // through it, and replacing it left them asserting on nothing.
    _onRequestBody: (body) => {
      if (plan.gemini) watch.restart();
      usage.start();
      log.requestBody(body);
      req._onRequestBody?.(body);
    },
    onChunk: (chunk) => {
      streamed = true;
      watch.alive();
      if ("done" in chunk) usage.complete();
      log.chunk(chunk);
      req.onChunk(chunk);
    },
  };
  try {
    // Dispatch on the protocol family, not the standard: the official and
    // compat halves of a family share an adapter, and branching on the standard
    // would drop every new `_compat` value into the OpenAI branch.
    const family = familyOf(wrapped.standard);
    switch (family) {
      case "openai":
        await streamOpenAI(wrapped);
        break;
      case "gemini":
        await streamGemini(wrapped);
        break;
      case "gemini_interactions":
        await streamGeminiInteractions(wrapped);
        break;
      case "anthropic":
        await streamAnthropic(wrapped);
        break;
      case "responses":
        await streamResponses(wrapped);
        break;
      case "dashscope":
        await streamDashscope(wrapped);
        break;
      default: {
        const unhandled: never = family;
        throw new Error(`No streaming adapter for protocol family: ${unhandled}`);
      }
    }
    outcome = "complete";
    log.success();
    return false;
  } catch (e) {
    // Whatever the adapter threw on the watchdog's abort (an AbortError, the
    // reason itself, a network error), the truth is that the stream stalled.
    const err = watch.stalled() ?? e;
    if (req.signal?.aborted) outcome = "cancelled";
    log.error(err);
    // Both callers that force a tool already handle "the model didn't call
    // it", and a JSON tier stepped down still carries the cue — so neither
    // retry changes what the caller has to cope with.
    const learned = streamed
      ? undefined
      : classify(err, { forcedToolChoice: isForcedToolChoice(plan.toolChoice?.sent), structuredOutput: plan.json?.mode });
    if (!learned) throw err;
    // Retried whether or not this call is the one that lowered the ceiling: a
    // parallel request to the same endpoint may have learned it first, and the
    // next plan is capped either way.
    noteLearned(req, learned.fact, learned.ceiling);
    return true;
  } finally {
    watch.done();
    const settlement = usage.finish(outcome);
    if (req.collectUsageSettlement) req.collectUsageSettlement(settlement);
    else await settlement;
  }
}
