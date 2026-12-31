import { includeWorkspaceInstructions } from "../context/workspaceInstructions";
import { projectTurnContextParts } from "../context/turnContextParts";
import { streamCompletion } from "../ai";
import { connOptions, pickConnOptions } from "../ai/conn";
import { canSeeImages } from "../ai/configDb";
import { estimateMessagesTokens, estimateTextTokens } from "../ai/tokenEstimate";
import { mediaProjection } from "../ai/capability/plan";
import { addReportedCost } from "../ai/reportedCost";
import {
  applyPrefix,
  ImagePayloadError,
  type AccumulatedToolCall,
  type InteractionStepCarry,
  type ResponseItemCarry,
  type StreamMessage,
  type ThinkingBlockCarry,
} from "../ai/types";
import type { NativeReasoning } from "../ai/reasoning";
import { createServerToolLog, type TruncationCause } from "./events";
import { handoffToolDefinition, HANDOFF_TOOL_NAME } from "./handoff";
import { hasImageParts } from "./imageHistory";
import { elideUnsendableImages } from "./historyTrim";
import { getToolDefinitions, type ToolContext } from "./registry";
import type { AgentRunResult, AgentRuntimeOptions } from "./runtime";

/**
 * Which limit a truncated round ran into, or undefined when that can't be told.
 *
 * The context window and the per-reply cap want opposite remedies. A capped
 * reply is resumed by asking for the rest; a full window cannot be, because the
 * continuation request carries a longer history than the one that just ran out.
 * Telling them apart needs the window size and the endpoint's usage figures,
 * and without either the answer is "don't know" rather than a guess.
 *
 * The slack absorbs framing tokens the usage figures leave out, and the common
 * gap between a window the author declared (32,768) and the one the server
 * actually loaded — LM Studio reported exactly 32,000 when it ran out.
 */
function truncationCause(
  inputTokens: number,
  outputTokens: number,
  contextSize: number | undefined,
): TruncationCause | undefined {
  if (!contextSize || contextSize <= 0 || inputTokens <= 0) return undefined;
  const slack = Math.max(64, Math.floor(contextSize * 0.03));
  return inputTokens + outputTokens >= contextSize - slack ? "window" : "output-cap";
}

/**
 * Share of the room left in the window a round's thinking may use before the
 * runtime cuts the round (docs/feature/agent/window-edge-plan.md D6).
 *
 * Half, because past that line a model that stopped thinking at once would
 * still have less room for its answer than it had already spent — and the
 * measured failure is a model that never stops: 42k–117k characters of
 * deliberation on a 32k local model, then a truncation with nothing written.
 * On a 200k window the line sits ~100k tokens out, which no ordinary run
 * reaches, so the guard only ever acts where the window is actually at stake.
 */
const THINKING_BUDGET_SHARE = 0.5;
/** Floor, so a nearly full window doesn't cut a model that has barely begun. */
const THINKING_BUDGET_MIN_TOKENS = 512;

/** Tokens of thinking a round may spend, or undefined when the window size is unknown. */
function thinkingBudgetTokens(
  contextSize: number | undefined,
  inputTokens: number,
): number | undefined {
  if (!contextSize || contextSize <= 0) return undefined;
  return Math.max(
    THINKING_BUDGET_MIN_TOKENS,
    Math.floor((contextSize - inputTokens) * THINKING_BUDGET_SHARE),
  );
}


interface RoundRequest {
  round: number;
  maxRounds: number;
  runToolContext: ToolContext;
  messageCeiling?: number;
  roundToolTokens: number;
  toolDefinitions: ReturnType<typeof getToolDefinitions>;
  roundServerTools: AgentRuntimeOptions["serverTools"];
  forceHandoff: boolean;
  handoffPreset: boolean;
  withholdTools: boolean;
  committedText: string;
  thinkingCutUsed: boolean;
  thinkingFallback: { off: boolean; nudge: boolean } | null;
  notices: (StreamMessage | null)[];
}

/** Connection, projection and usage all follow the same model-group attempts. */
export function createRunStream(opts: AgentRuntimeOptions, turn: StreamMessage, workspaceInstructions: string) {
  const { preset, messages: history } = opts;
  let activeConn = pickConnOptions(opts);
  let project = mediaProjection(activeConn);
  const { systemPromptOverride } = opts;
  const projectWire = (h: StreamMessage[]) => applyPrefix(
    includeWorkspaceInstructions(project(h), workspaceInstructions, systemPromptOverride),
    opts.turnContextParts?.length ? activeConn.prefix : undefined,
  );
  const measure = (h: StreamMessage[]) => estimateMessagesTokens(projectWire(h));

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  /** `undefined` until a round ends; see {@link AgentRunResult.reportedCost}. */
  let totalReportedCost: number | null | undefined;
  let modelGroupCost = opts.modelGroup && opts.accounting ? 0 : undefined;
  const modelGroupCursor = opts.modelGroup ? { index: 0 } : undefined;

  function finish(rounds: number, outcome: AgentRunResult["outcome"]): AgentRunResult {
    return {
      rounds, outcome,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cachedTokens: totalCachedTokens,
      reportedCost: totalReportedCost ?? null,
      ...(modelGroupCost !== undefined ? { modelGroupCost } : {}),
    };
  }

  async function request({
    round, maxRounds, runToolContext, messageCeiling, roundToolTokens, toolDefinitions, roundServerTools,
    forceHandoff, handoffPreset, withholdTools, committedText, thinkingCutUsed, thinkingFallback, notices,
  }: RoundRequest) {
    let roundToolCalls: AccumulatedToolCall[] = [];
    /** Whether the endpoint cut this round off at `max_tokens`. */
    let roundTruncated = false;
    /**
     * Did the endpoint run a tool for itself this round? Not "were they
     * offered": an offered-but-unused server tool adds nothing to the prompt,
     * and throwing those samples away would discard most of a search-enabled
     * model's rounds for no reason.
     */
    let roundUsedServerTools = false;
    let roundStopReason: string | undefined;
    /** Which limit cut this round off, when the runtime could tell. */
    let roundTruncationCause: TruncationCause | undefined;
    let roundGeminiModelParts: unknown[] | undefined;
    let roundReasoning: NativeReasoning | undefined;
    let roundThinkingBlocks: ThinkingBlockCarry | undefined;
    let roundResponseItems: ResponseItemCarry | undefined;
    let roundInteractionSteps: InteractionStepCarry | undefined;
    let roundCarryScope: string | undefined;
    // Streamed reasoning for this round, reported to the log as it grows. The
    // start time is captured on the first fragment rather than at round start:
    // a model that thinks only after reading a tool result would otherwise be
    // credited with the wait for that result.
    let reasoningText = "";
    let reasoningStart = 0;
    let reasoningDone = false;
    const reportReasoning = (done: boolean) => {
      if (!reasoningText) return;
      opts.onEvent({
        kind: "reasoning",
        round,
        text: reasoningText,
        done,
        ...(done ? { elapsedMs: Date.now() - reasoningStart } : {}),
        at: reasoningStart,
      });
    };
    /**
     * The last tool-arguments progress this round reported, or null if it never
     * got slow enough to report one. Held so the row can be settled at the end
     * — a spinner stranded above the step it produced reads as still running.
     */
    const argsRow: { last: { name: string; chars: number } | null } = { last: null };
    /** This round's text, still provisional — kept only if it ends in prose. */
    let roundText = "";
    /** Searches the endpoint ran for itself this round, as log rows. */
    const logServerTool = createServerToolLog(round);

    const contextProjection = opts.turnContextParts?.length
      ? projectTurnContextParts(history, opts.turnContextParts, turn, projectWire, messageCeiling ?? Infinity)
      : undefined;
    const wireHistory = contextProjection?.messages ?? history;
    const estInputTokens = measure(wireHistory);
    opts.onEvent({
      kind: "round-start",
      round,
      maxRounds,
      estInputTokens,
      toolTokens: roundToolTokens,
      at: Date.now(),
    });

    // The thinking guard (docs/feature/agent/window-edge-plan.md D6): once this
    // round's thinking alone has used half the room left in the window, with no
    // answer and no tool call started, the round is cut and retried once below.
    // Its own controller, forwarding the run's, so the cut is this request's
    // and an author's stop is still the run's.
    let thinkingBudget = thinkingCutUsed
      ? undefined
      : thinkingBudgetTokens(activeConn.contextSize, estInputTokens + roundToolTokens);
    let thinkingTokens = 0;
    let thinkingCut = false;
    const roundAbort = new AbortController();
    const forwardAbort = () => roundAbort.abort();
    opts.signal.addEventListener("abort", forwardAbort, { once: true });

    try {
      if (round === 1 && contextProjection) {
        opts.onFirstTurnContextProjection?.(contextProjection.parts, wireHistory);
      }
      // A stop during checklist I/O or round-start predates forwardAbort.
      // Check at dispatch inside try so finally still retracts every notice.
      if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
      await streamCompletion({
        accounting: opts.accounting,
        collectUsageSettlement: opts.collectUsageSettlement,
        ...pickConnOptions(opts),
        modelGroupCursor,
        onModelGroupConnection: (conn, index) => {
          if (modelGroupCursor) modelGroupCursor.index = index;
          activeConn = connOptions(conn);
          project = mediaProjection(activeConn);
          runToolContext.multimodal = canSeeImages(conn.model);
          if (runToolContext.selfConn && opts.modelGroup) {
            runToolContext.selfConn = {
              ...conn,
              modelGroup: { ...opts.modelGroup, candidates: opts.modelGroup.candidates.slice(index) },
            };
          }
          thinkingBudget = thinkingCutUsed ? undefined : thinkingBudgetTokens(
            activeConn.contextSize, measure(wireHistory) + roundToolTokens,
          );
        },
        onModelGroupCost: modelGroupCost === undefined ? undefined : (amount) => { modelGroupCost = (modelGroupCost ?? 0) + amount; },
        modelGroupOverrides: thinkingFallback?.off ? { reasoningEffort: "off" } : undefined,
        requiredServerTools: preset.id === "subagent-search" ? roundServerTools : undefined,
        onModelGroupAttempt: (attempt) => {
          if (attempt.state === "trying") {
            reasoningText = "";
            reasoningStart = 0;
            thinkingTokens = 0;
          }
          opts.onEvent({ kind: "model-group-attempt", attempt, round, at: Date.now() });
        },
        ...(thinkingFallback?.off ? { reasoningEffort: "off" as const } : {}),
        messages: includeWorkspaceInstructions(wireHistory, workspaceInstructions, systemPromptOverride),
        structured: opts.structured,
        tools: forceHandoff
          ? [handoffToolDefinition()]
          : withholdTools
            ? undefined
            : handoffPreset ? [...toolDefinitions, handoffToolDefinition()] : toolDefinitions,
        // Forced — but never *relied* upon: some endpoints downgrade a forced
        // choice to "auto" without saying so (the request plan's tool choice,
        // lib/ai/capability/plan.ts — the `switch` thinking dialect, a table
        // cell), and some reject it outright with a 400, after which
        // streamCompletion (lib/ai/index.ts) resends this same round with "auto". The handoff
        // below therefore runs whether or not the call arrives; see
        // handoff.fallbackBrief.
        ...(forceHandoff
          ? { toolChoice: { type: "function" as const, function: { name: HANDOFF_TOOL_NAME } } }
          : {}),
        // Governed by preset.serverTools (final-round-off | off | always | no-web).
        // Separate from local tools because search subagent has no local tools
        // (preset.tools: []) but requires serverTools enabled on every round.
        serverTools: roundServerTools,
        signal: roundAbort.signal,
        onChunk: (chunk) => {
          if ("reasoning" in chunk) {
            if (!reasoningText) reasoningStart = Date.now();
            reasoningDone = false;
            reasoningText += chunk.reasoning;
            reportReasoning(false);
            thinkingTokens += estimateTextTokens(chunk.reasoning);
            if (
              thinkingBudget !== undefined &&
              !thinkingCut &&
              thinkingTokens > thinkingBudget &&
              !roundText &&
              !argsRow.last &&
              roundToolCalls.length === 0
            ) {
              thinkingCut = true;
              roundAbort.abort();
            }
          } else if ("turnResumed" in chunk) {
            opts.onEvent({
              kind: "turn-resumed",
              round,
              leg: chunk.turnResumed.leg,
              final: chunk.turnResumed.final,
              at: Date.now(),
            });
          } else if ("serverTool" in chunk) {
            roundUsedServerTools = true;
            // A tool the endpoint ran for itself. Reported as a tool step so it
            // reads like every other one in the log — but it never touches
            // `roundToolCalls`: there is nothing left to execute, and answering
            // it with a tool_result would break the round's message pairing.
            opts.onEvent(logServerTool(chunk.serverTool));
          } else if ("text" in chunk) {
            // The answer has started, so the thinking is over. Reported here
            // rather than at round end because on a text round the answer
            // streams for a while afterwards — the log would otherwise show
            // "still thinking" while prose is visibly arriving.
            if (reasoningText && !reasoningDone) {
              reasoningDone = true;
              reportReasoning(true);
            }
            // Streamed live, but on top of `committedText` rather than into it —
            // if this round turns out to be a tool round, the whole of `roundText`
            // is dropped below and the display reverts.
            roundText += chunk.text;
            opts.onOutputText(committedText + roundText);
          } else if ("toolArgs" in chunk) {
            // The call has started, so the thinking is over — the same rule the
            // `text` branch above applies, for the other way a round can end.
            // Without it a thinking model's headline stays on 正在思考 while a
            // chapter's worth of arguments streams past underneath it.
            if (reasoningText && !reasoningDone) {
              reasoningDone = true;
              reportReasoning(true);
            }
            argsRow.last = chunk.toolArgs;
            opts.onEvent({
              kind: "tool-args",
              round,
              name: chunk.toolArgs.name,
              chars: chunk.toolArgs.chars,
              done: false,
              at: Date.now(),
            });
          } else if ("toolCalls" in chunk) {
            roundToolCalls = chunk.toolCalls;
            roundGeminiModelParts = chunk._geminiModelParts;
            roundReasoning = chunk._reasoning;
            roundThinkingBlocks = chunk._thinkingBlocks;
            roundResponseItems = chunk._responseItems;
            roundInteractionSteps = chunk._interactionSteps;
            roundCarryScope = chunk._carryScope;
          } else if ("done" in chunk) {
            roundReasoning = chunk._reasoning ?? roundReasoning;
            roundThinkingBlocks = chunk._thinkingBlocks ?? roundThinkingBlocks;
            roundResponseItems = chunk._responseItems ?? roundResponseItems;
            roundInteractionSteps = chunk._interactionSteps ?? roundInteractionSteps;
            roundCarryScope = chunk._carryScope ?? roundCarryScope;
            totalInputTokens += chunk.inputTokens;
            totalOutputTokens += chunk.outputTokens;
            totalCachedTokens += chunk.cachedTokens ?? 0;
            totalReportedCost = addReportedCost(totalReportedCost, chunk.reportedCost);
            // The measurement half of the pair `round-start` opened, emitted
            // here because this is the one place that holds both the request we
            // composed and the count the endpoint returned for it. What makes
            // the two incomparable is decided here too, where the answer is
            // known — a later reader can only guess (see events.ts).
            opts.onEvent({
              kind: "round-done",
              round,
              actualInputTokens: chunk.initialInputTokens ?? chunk.inputTokens,
              runUsage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
              ...(chunk.wireRewrites?.length ? { wireRewrites: chunk.wireRewrites } : {}),
              incomparable:
                (chunk.initialInputTokens ?? chunk.inputTokens) <= 0
                  ? "no-usage"
                  : roundUsedServerTools
                    ? "server-tools"
                    : history.some(hasImageParts)
                      ? "images"
                      : undefined,
              at: Date.now(),
            });
            // Held, not emitted: the event now also reports what the runtime
            // *did* about it, and that isn't known until we see whether this
            // round's casualty was the prose or a tool call's arguments.
            if (chunk.truncated) {
              roundTruncated = true;
              roundStopReason = chunk.stopReason;
              roundTruncationCause = truncationCause(
                chunk.initialInputTokens ?? chunk.inputTokens, chunk.outputTokens, activeConn.contextSize,
              );
            }
          }
        },
      });
    } catch (err) {
      // The runtime's own thinking cut is not a failure: nothing was written,
      // so nothing enters the transcript, and the run carries on below.
      if (!(thinkingCut && !opts.signal.aborted)) {
        // A stop mid-prose: the text already streamed stays on screen, so it
        // must also stay in the transcript — otherwise the next turn's model
        // never saw what the author is replying to. Tool-round narration keeps
        // its rollback: commit only when no tool call had been emitted.
        if (
          err instanceof DOMException &&
          err.name === "AbortError" &&
          roundToolCalls.length === 0 &&
          roundText.trim()
        ) {
          history.push({ role: "assistant", content: roundText });
        }
        if (err instanceof ImagePayloadError) elideUnsendableImages(history);
        throw err;
      }
    } finally {
      opts.signal.removeEventListener("abort", forwardAbort);
      // A round that called a tool without ever emitting prose, or one that
      // failed part-way: the thinking that did happen is still worth showing,
      // and leaving it marked in-progress would strand a spinner in the log.
      if (!reasoningDone) {
        reasoningDone = true;
        reportReasoning(true);
      }
      // Same for the arguments row: whatever happened to this round, they are
      // not still arriving. Emitted only when one was reported at all, so a
      // round whose calls streamed in under a report period stays silent.
      if (argsRow.last) {
        opts.onEvent({
          kind: "tool-args",
          round,
          name: argsRow.last.name,
          chars: argsRow.last.chars,
          done: true,
          at: Date.now(),
        });
        argsRow.last = null;
      }
      // The request has been sent, so the nudge has done its job. Retracting
      // it here (rather than never adding it) keeps it out of a persistent
      // history without changing what this round asked for.
      for (const notice of notices) {
        if (!notice) continue;
        const at = history.indexOf(notice);
        if (at >= 0) history.splice(at, 1);
      }
    }

    return {
      roundToolCalls, roundTruncated, roundStopReason, roundTruncationCause, roundGeminiModelParts,
      roundReasoning, roundThinkingBlocks, roundResponseItems, roundInteractionSteps, roundCarryScope,
      thinkingCut, reasoningText, roundText,
    };
  }

  return {
    request, measure, finish,
    get activeConn() { return activeConn; },
    get project() { return project; },
  };
}
