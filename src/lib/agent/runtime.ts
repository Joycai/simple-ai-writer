import { withAiActivity } from "../aiActivity";
import { distributionAllows } from "../distribution";
import { loadWorkspaceInstructions, workspaceInstructionsForBudget } from "../context/workspaceInstructions";
import i18n from "../../i18n";
import type { ConnOptions } from "../ai/conn";
import { nonWebServerTools } from "../ai/serverTools";
import type { StreamOptions, ContentPart, StreamMessage } from "../ai/types";
import type { AgentEvent, RoundLimitDecision, TruncationDecision } from "./events";
import {
  collectRunNotes,
  fallbackBrief,
  HANDOFF_TOOL_NAME,
  parseHandoffBrief,
  runWriterHandoff,
  type HandoffBrief,
} from "./handoff";
import { trimHistory } from "./historyTrim";
import { cloneLoreIndex } from "../lore";
import { TOOL_ARGS_DETAIL_CHARS } from "./logFormat";
import type { TaskPreset } from "./presets";
import { getToolDefinitions, type ToolContext } from "./registry";
import { handoffToolTokens, messageCeilingForTools, toolTokensOf } from "./toolCost";
import { loadTaskDoc, parseSteps, type TaskStep } from "./taskWorkspace";
import { createRunTools } from "./runtimeTools";
import { createRunStream } from "./runtimeStream";
import { argumentsUsable, createTruncationRecovery, thinkingRetry } from "./runtimeRecovery";
export { repairToolCallPairing } from "./runtimeTools";

/**
 * Unified agent runtime — the tool loop every AI task runs on.
 *
 * Generalized from the original "continue"-only loop (formerly loop.ts): the
 * task-specific parts — which tools, how many rounds, how the run must end —
 * now come from a TaskPreset, and tool calls dispatch through the registry
 * instead of a hardcoded switch. Progress is reported as structured AgentEvents
 * (events.ts) so the UI can render a live execution log.
 *
 * The runtime takes a seeded message history rather than a single user turn,
 * which is what stage-two conversational use builds on: append another user
 * message to the same history and call runAgent again.
 */

// Re-exported: callers reach the round-cap contract through the runtime that
// enforces it, not through the event module that only has to describe it.
export type { RoundLimitDecision, TruncationDecision };
export { trimHistory };

/**
 * Context utilization threshold (fraction of input ceiling) at which the agent
 * is nudged to write its intermediate conclusions into notes before trimHistory
 * elides older tool results.
 */
const CHECKPOINT_RATIO = 0.85;

/**
 * Fewest rounds between two checkpoint notices.
 *
 * A notice re-arms after trimming really dropped something — a long task that
 * checkpointed once and then kept losing results gained nothing from the first
 * note (docs/feature/agent/subagent-lld.md). But on a small window trimming
 * happens nearly every round and the estimate never falls back under the 85%
 * line, so "re-arm on every trim" meant a notice every other round: measured
 * runs spent 2 of 6 and 5 of 8 rounds writing notes and ticking checklists
 * (docs/feature/agent/window-edge-plan.md M2). The spacing keeps the first
 * behaviour and caps the second.
 */
const CHECKPOINT_MIN_GAP_ROUNDS = 4;

/**
 * Tool rounds of checklist silence tolerated before the runtime reminds the
 * model to bring task.md up to date. A nudge, not a verification: only the
 * model knows which tool call finished which step, so the enforceable half is
 * detecting silence — several rounds without a task_plan/task_progress write
 * while unfinished steps exist means the author's progress view has gone
 * stale.
 */
const TASK_NUDGE_ROUNDS = 3;

/** Checkbox glyphs for the nudge's checklist snapshot (mirrors taskWorkspace). */
const NUDGE_GLYPH: Record<TaskStep["status"], string> = {
  pending: " ",
  in_progress: "/",
  done: "x",
  skipped: "-",
};

/** The active task's steps, or [] when there is no plan (or it can't be read). */
async function loadTaskSteps(projectPath: string, taskId: string): Promise<TaskStep[]> {
  try {
    const doc = await loadTaskDoc(projectPath, taskId);
    return doc ? parseSteps(doc.body) : [];
  } catch {
    return [];
  }
}

export interface AgentRunResult {
  /** Rounds actually consumed (≥1). */
  rounds: number;
  inputTokens: number;
  outputTokens: number;
  /** Subset of inputTokens served from the provider's prompt cache. */
  cachedTokens: number;
  /**
   * What the platform reported the run cost, in USD — summed over its rounds
   * only when every round reported; `null` otherwise, so the usage row prices
   * the whole run from the fee group rather than billing the unreported
   * rounds as free (`addReportedCost`).
   */
  reportedCost: number | null;
  /** Sum of the actual attempt rows, when this run used a group. */
  modelGroupCost?: number;
  /**
   * How the run ended.
   * - "completed": the model produced prose (normal finish).
   * - "paused": the author chose 存盘暂停 at the round cap.
   * - "truncated": the run ended on a cut-off it did not recover from — the
   *   context window filled, the whole reply went to thinking, or the
   *   recoveries were stopped. Whatever text arrived is still the output; the
   *   log's last `output-truncated` row says which. Before this existed such a
   *   run reported "completed", with nothing written
   *   (docs/feature/agent/window-edge-plan.md M3).
   */
  outcome: "completed" | "paused" | "truncated";
}

export interface AgentRuntimeOptions extends ConnOptions {
  accounting?: StreamOptions["accounting"];
  // ── Transport ──────────────────────────────────────────────────────────────
  // The endpoint/model half comes from ConnOptions (lib/ai/conn) — build it with
  // connOptions(conn) rather than listing the fields here.
  /**
   * Ceiling for this run's **messages**, from the context budget planner
   * (`ContextBudgetPlan.messageCeilingTokens`, or `messageCeilingFor` on a
   * surface that builds no plan). Older tool results are elided to stay under
   * it, so a long loop degrades instead of dying on a ContextSizeError several
   * rounds in. Omit to disable.
   *
   * The tool schemas' share is **already subtracted by the caller** — do not
   * subtract it again here. It is the messages this loop can trim; the schemas
   * ride on every round whatever the history looks like, which is exactly why
   * they have to come off the ceiling before the trimming starts rather than
   * being discovered as overflow afterwards.
   */
  inputCeilingTokens?: number;
  /**
   * This run wants JSON back (`StreamOptions.structured`): every round's
   * request is shaped for it, and a refused tier is stepped down inside that
   * round's `streamCompletion`. JSON mode conflicts with tool calling on
   * several providers, so presets that use it keep `tools: []`, and they
   * should be single-round (`maxRounds: 1`, as lore generation's is): a
   * continuation round would carry the cue and the JSON fields too.
   */
  structured?: StreamOptions["structured"];
  collectUsageSettlement?: StreamOptions["collectUsageSettlement"];

  // ── Task ───────────────────────────────────────────────────────────────────
  preset: TaskPreset;
  /**
   * Seeded conversation history: system prompt + assembled first user turn.
   * Mutated in place as the loop appends assistant/tool messages, so a caller
   * holding the array sees the full transcript afterwards.
   */
  messages: StreamMessage[];
  /** Per-turn reference material for the current user message. Never added to the saved history. */
  turnContextParts?: readonly ContentPart[];
  /** The author turn when retrying a history that already has tool messages after it. */
  turnContextCarrier?: StreamMessage;
  /** The parts that fit in the first request, after runtime notices and trimming. */
  onFirstTurnContextProjection?: (parts: readonly ContentPart[], messages: StreamMessage[]) => void;
  /** An already-loaded snapshot, when the caller also plans its context budget. */
  workspaceInstructions?: string;
  /** A turn-specific system prompt that does not replace the saved conversation briefing. */
  systemPromptOverride?: string;
  toolContext: ToolContext;

  // ── Control & reporting ────────────────────────────────────────────────────
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /**
   * Called when the round cap is about to end the run while the model is still
   * mid-work — i.e. on entering the final round of a force-text preset after
   * every earlier round was a tool round. Blocks the loop (like a
   * `propose_edit` approval) until it resolves with how many extra rounds the
   * author grants; 0 keeps today's behaviour (tools withheld, the model is
   * told to write its answer now).
   *
   * Optional because not every surface can render the question: the lore
   * modals don't show the approvals area, and a run that blocks on a card
   * nobody can see would simply hang.
   */
  onRoundLimit?: (roundsUsed: number) => Promise<RoundLimitDecision>;
  /**
   * Called when the output cap has cut the model off once too often (see
   * TRUNCATION_RECOVERY_LIMIT). Blocks the loop on the author's answer, like
   * `onRoundLimit`.
   *
   * Optional for the same reason: a surface that cannot render the card would
   * hang on it. Without it the run simply stops recovering — which is the
   * conservative direction, since every retry costs another request.
   */
  onTruncationLimit?: (recoveries: number) => Promise<TruncationDecision>;
  /**
   * The run's output **so far, in full** — a snapshot, not a delta, so callers
   * assign rather than append.
   *
   * Cumulative because the runtime is the only place that knows a round's text
   * turned out not to be output at all: anything the model says before calling a
   * tool ("我先去找文件列表。") is it thinking out loud, and used to be spliced
   * into the result the author then inserted into their document. Discarding
   * that is only expressible if the runtime owns the buffer.
   *
   * Text still streams as it arrives, so a tool round's narration appears and
   * then disappears when the round resolves. The alternative — buffering each
   * round until its nature is known — would stall the final answer, which is the
   * part worth watching. The execution log records what the discarded round did,
   * so nothing is actually lost.
   */
  onOutputText: (fullText: string) => void;
  /**
   * System-layer text the writer subagent inherits on a `handoff` finish.
   *
   * Named by the caller rather than lifted from `history[0]`, because that
   * message is not one thing: chat's system layer is the author's writing
   * prompt *plus* the agent briefing, the workflow roster and the docx presets.
   * The first part is exactly what the writer needs — it is where the project's
   * vocabulary lives — and the rest is tool-loop machinery that would have a
   * writer with no tools talking about capabilities it does not have.
   *
   * Ignored unless the run actually hands off.
   */
  writerSystem?: string;
}

export function runAgent(opts: AgentRuntimeOptions): Promise<AgentRunResult> {
  return withAiActivity(opts.signal, () => runAgentInner(opts), { pausesForApproval: true });
}

async function runAgentInner(opts: AgentRuntimeOptions): Promise<AgentRunResult> {
  const { preset } = opts;
  if (!distributionAllows("roleplay") && ["roleplay-character", "roleplay-narrator"].includes(preset.id)) {
    throw new Error(i18n.t("distribution.featureUnavailable"));
  }
  const history = opts.messages;
  const turn = opts.turnContextCarrier ?? history[history.length - 1];
  const tools = createRunTools(opts);
  const { activeTools, requestedGroups, loadedGroups, searchable, resident, deferred } = tools;
  // Weigh history as the active connection carries it. A group can change
  // that connection between attempts and rounds.
  const rules = opts.workspaceInstructions ?? await loadWorkspaceInstructions(opts.toolContext.projectPath);
  if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
  const { systemPromptOverride } = opts;
  const workspaceInstructions = workspaceInstructionsForBudget(rules, opts.inputCeilingTokens ?? opts.contextSize);
  const stream = createRunStream(opts, turn, workspaceInstructions);
  const { finish, measure } = stream;

  // The run's own lore snapshot. The write tools patch it and resync it in
  // place (see writeTools.syncLore) — but the object callers hand in is the
  // live loreStore state object, so mutating it would edit store state behind
  // zustand's back, on arrays React is rendering from. Cloning here rather
  // than at each call site is deliberate: this is the one funnel every surface
  // passes through, so a caller added later cannot forget it.
  const runToolContext: ToolContext = {
    ...opts.toolContext,
    loreIndex: cloneLoreIndex(opts.toolContext.loreIndex),
    // How `delegate` / `run_pack` start their sub-runs — injected rather than
    // imported, since both live behind the registry this module imports.
    subRun: { run: runAgent, messageCeilingForTools },
    toolSearch: Object.keys(searchable).length
      ? {
          groups: searchable,
          load: (groups) => {
            for (const g of groups) if (searchable[g]?.length) requestedGroups.add(g);
          },
          isLoaded: (g) => loadedGroups.has(g),
          planGated:
            resident.includes("propose_lore_plan") &&
            deferred.lore_write.length + deferred.lore_organize.length > 0,
        }
      : undefined,
  };

  /** Text from rounds that ended in prose — the run's output as it stands. */
  let committedText = "";

  // Mutable: the author can extend it at the cap via onRoundLimit.
  let maxRounds = preset.maxRounds;
  let finalizationStarted = false;
  let researchEnded = false;
  let hasPlan = !preset.planFirst;
  const recovery = createTruncationRecovery(opts);
  /** Whether this run has already cut a round for its thinking budget — at most once. */
  let thinkingCutUsed = false;
  /**
   * After a thinking cut, how every remaining request of this run goes: `off`
   * sends the model's own thinking-off, `nudge` carries a notice (retracted after
   * each request) to act without deliberating — one, the other, or both where
   * the model's off is only its lowest level. Null until a cut happens.
   *
   * For the rest of the run, not only the retry. Measured on a 32k local model:
   * the retry happened to be a tool round, the round after it went back to full
   * thinking, and that spiralled for another 383 s and ended with nothing
   * written — longer than no guard at all. Never written to the model's
   * settings: the next run starts from the author's own choice again.
   */
  let thinkingFallback: { off: boolean; nudge: boolean } | null = null;
  /** The round right after a cut — the round-limit card is not asked twice for it. */
  let retryingAfterCut = false;
  /** Round of the last checkpoint notice; 0 = none yet this run. */
  let lastCheckpointRound = 0;
  /** Whether trimming has dropped anything since that notice — what re-arms it. */
  let trimmedSinceCheckpoint = false;
  /** Tool rounds since the model last wrote to the checklist — see TASK_NUDGE_ROUNDS. */
  let roundsSinceTaskTouch = 0;
  /**
   * Whether a `handoff` preset must now be *made* to produce a work order.
   *
   * Armed when a round ended in prose instead: on this preset prose is not a
   * valid ending, because the author turned the writer on precisely so the
   * final text would not come from this model. One retry, and then the degraded
   * path takes whatever it said as the work order — see the handoff branch
   * below and lib/agent/handoff.fallbackBrief.
   */
  let handoffForced = false;

  for (let round = 1; round <= maxRounds; round++) {
    if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");

    const { messageCeiling, imageModel } = tools.prepare(round, runToolContext);

    // On the final round of a force-text task: inject a "write now" instruction
    // and omit tools so the model must produce text without further tool calls.
    let isLastRound = round === maxRounds;

    // Reaching the final round of a tool-using run means every earlier round
    // ended in a tool call — the model is mid-work, and forcing text now cuts
    // it off. Ask the author before doing that. Asking here (not after the
    // forced round) is the only spot that can still resume: once tools are
    // withheld and the model writes, the run has ended. `round > 1` keeps
    // single-round presets out — their one round *is* the whole run.
    if (
      (preset.finalization
        ? !finalizationStarted && !researchEnded && round > maxRounds - preset.finalization.rounds
        : isLastRound) &&
      round > 1 &&
      // A retry after a thinking cut is the runtime's doing: the author was not
      // asked when the cut round started, and is not asked twice for it.
      !retryingAfterCut &&
      (preset.finalization || preset.finishPolicy === "force-text" || preset.finishPolicy === "handoff") &&
      preset.tools.length > 0 &&
      opts.onRoundLimit
    ) {
      const decision = await opts.onRoundLimit(round - 1);
      if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
      opts.onEvent({ kind: "round-limit", roundsUsed: round - 1, decision, at: Date.now() });

      if (decision.action === "pause") {
        // Clean exit point: we are at the **start** of a round, so every
        // tool_call from the previous round already has its paired tool reply.
        // No repairToolCallPairing needed — the history is valid as-is.
        return finish(round - 1, "paused");
      }
      if (decision.action === "extend") {
        maxRounds += decision.rounds;
        isLastRound = false;
      }
    }

    const finalizing = !!preset.finalization &&
      (finalizationStarted || round > maxRounds - preset.finalization.rounds);
    if (finalizing && !finalizationStarted) {
      finalizationStarted = true;
      history.push({ role: "user", content: preset.finalization!.instruction });
    }
    const roundTools = finalizing
      ? activeTools.filter((id) => preset.finalization!.tools.includes(id))
      : hasPlan ? activeTools : activeTools.filter((id) => id === "task_plan");
    const toolDefinitions = getToolDefinitions(roundTools, searchable, opts.toolContext.searchReadsPages, imageModel);

    /**
     * This run ends by handing a work order to the writer rather than by
     * writing anything itself (lib/agent/handoff).
     *
     * `handoff` is therefore on the table from round 1, not saved for the round
     * cap: the model finishes its research whenever it finishes, and calling
     * the tool is simply what "I am done, here is the job" looks like. What
     * makes the author's switch deterministic is not that the tool is forced
     * on every round — it is that **prose is not an accepted ending** on this
     * preset (see the handoff branch after the request).
     */
    const handoffPreset = preset.finishPolicy === "handoff";
    /**
     * …and this is the round where it stops being a choice: the retry after a
     * prose round, or the round cap. One tool on the wire and `tool_choice`
     * pinned to it — the model has had its whole run to read and think, and
     * leaving `read_file` on the table here only buys research the cap has
     * already ended.
     */
    const forceHandoff = handoffPreset && (handoffForced || isLastRound);
    const withholdTools =
      !handoffPreset &&
      (preset.tools.length === 0 || (isLastRound && preset.finishPolicy === "force-text"));
    const serverToolPolicy = preset.serverTools ?? "final-round-off";
    const withholdServerTools =
      finalizing || forceHandoff ||
      serverToolPolicy === "off" ||
      ((serverToolPolicy === "final-round-off" || serverToolPolicy === "no-web") &&
        isLastRound && preset.finishPolicy === "force-text");
    const roundServerTools = withholdServerTools
      ? undefined
      : serverToolPolicy === "no-web"
        ? nonWebServerTools(opts.serverTools)
        : opts.serverTools;
    /**
     * The "stop calling tools" nudge, retracted after this round's request.
     *
     * It is an instruction about *this* round, but for chat the history is
     * persistent — left in, every later turn carried a standing order not to
     * use tools, and the assistant simply stopped reading files and drawing
     * pictures with nothing on screen to explain why.
     */
    let forcedTextNotice: StreamMessage | null = null;
    if (isLastRound && preset.finishPolicy === "force-text" && preset.tools.length > 0) {
      forcedTextNotice = {
        role: "user",
        content: i18n.t("ai.instructions.roundCapReached"),
      };
      history.push(forcedTextNotice);
    }
    // Injected and retracted like the notice above, and for chat with more
    // force behind it: left in a persistent history, "hand your work to the
    // writer now" becomes a standing order, gets folded into the next
    // compaction's summary, and trains the model to answer every later turn
    // with a work order instead of an answer.
    if (forceHandoff) {
      forcedTextNotice = { role: "user", content: i18n.t("ai.instructions.handoffRound") };
      history.push(forcedTextNotice);
    }

    let checkpointNotice: StreamMessage | null = null;
    if (
      preset.scratchpad === "required" &&
      roundTools.includes("write_note") &&
      // The live ceiling, not opts.inputCeilingTokens: this nudge exists to get
      // conclusions into notes *before* trimming starts, and trimming follows
      // the ceiling as group loads shrink it.
      messageCeiling &&
      measure(history) > messageCeiling * CHECKPOINT_RATIO &&
      (lastCheckpointRound === 0 ||
        (trimmedSinceCheckpoint && round - lastCheckpointRound >= CHECKPOINT_MIN_GAP_ROUNDS))
    ) {
      checkpointNotice = {
        role: "user",
        content: i18n.t("ai.instructions.scratchpadCheckpoint", {
          defaultValue:
            "【系统提示】当前上下文接近上限并即将触发裁剪。请使用 write_note 将已获取的关键结论与资料写进笔记文件，避免信息丢失。",
        }),
      };
      history.push(checkpointNotice);
      lastCheckpointRound = round;
      trimmedSinceCheckpoint = false;
    }

    // The checklist staleness nudge. task.md only advances when the model
    // calls task_progress — the runtime cannot tell which tool call finished
    // which step — so after several tool rounds of silence with unfinished
    // steps on the plan, remind it with a snapshot of the checklist as it
    // stands. Injected fresh and retracted after the request, like the
    // notices above; the counter resets so it re-fires only after another
    // stretch of silence.
    let taskNudgeNotice: StreamMessage | null = null;
    if (
      preset.scratchpad === "required" &&
      !withholdTools &&
      roundsSinceTaskTouch >= TASK_NUDGE_ROUNDS &&
      opts.toolContext.taskWorkspace?.taskId
    ) {
      const steps = await loadTaskSteps(
        opts.toolContext.projectPath,
        opts.toolContext.taskWorkspace.taskId,
      );
      const unfinished = steps.some((s) => s.status === "pending" || s.status === "in_progress");
      if (unfinished) {
        taskNudgeNotice = {
          role: "user",
          content: i18n.t("ai.instructions.taskChecklistNudge", {
            checklist: steps
              .map((s) => `${s.index}. [${NUDGE_GLYPH[s.status]}] ${s.title}`)
              .join("\n"),
          }),
        };
        history.push(taskNudgeNotice);
        roundsSinceTaskTouch = 0;
      }
    }

    const dropped = trimHistory(history, messageCeiling, stream.project, workspaceInstructions, systemPromptOverride);
    if (dropped > 0) {
      opts.onEvent({ kind: "context-trimmed", count: dropped, at: Date.now() });
      // Re-arms the checkpoint notice, but only past CHECKPOINT_MIN_GAP_ROUNDS.
      trimmedSinceCheckpoint = true;
    }

    // After a thinking cut, for the rest of the run. `off` rides on the request
    // below; `nudge` is for a category with no way to say "off", and is
    // retracted after each request like the notices above.
    retryingAfterCut = false;
    let answerNowNotice: StreamMessage | null = null;
    if (thinkingFallback?.nudge) {
      answerNowNotice = {
        role: "user",
        content: i18n.t("ai.instructions.thinkingBudgetAnswerNow", {
          defaultValue:
            "【系统提示】这次任务里你在思考阶段用掉了太多上下文，已经被中止过一次。接下来不要展开思考，直接调用工具或给出回答。",
        }),
      };
      history.push(answerNowNotice);
    }

    // The handoff round carries one hand-written definition rather than the
    // preset's toolset, so the run's usual figure would overstate it wildly.
    const roundToolTokens = forceHandoff
      ? handoffToolTokens()
      : withholdTools
        ? 0
        : toolTokensOf(roundTools, searchable, opts.toolContext.searchReadsPages, imageModel) + (handoffPreset ? handoffToolTokens() : 0);
    const response = await stream.request({
      round, maxRounds, runToolContext, messageCeiling, roundToolTokens, toolDefinitions, roundServerTools,
      forceHandoff, handoffPreset, withholdTools, committedText, thinkingCutUsed, thinkingFallback,
      notices: [forcedTextNotice, checkpointNotice, taskNudgeNotice, answerNowNotice],
    });
    const { roundTruncated, roundStopReason, roundTruncationCause, roundCarryScope,
      thinkingCut, reasoningText, roundText } = response;
    let { roundToolCalls, roundGeminiModelParts, roundReasoning, roundThinkingBlocks,
      roundResponseItems, roundInteractionSteps } = response;

    if (thinkingCut && !opts.signal.aborted) {
      thinkingCutUsed = true;
      retryingAfterCut = true;
      thinkingFallback = thinkingRetry(stream.activeConn, opts, round);
      // The author's round cap does not pay for the runtime's retry.
      maxRounds++;
      opts.onOutputText(committedText);
      continue;
    }

    // ── The handoff: this model does not write the answer ──
    //
    // Placed ahead of both the prose branch and the tool-execution path,
    // because a `handoff` call is in neither: it is not a registered tool
    // (executing it would be an "unknown tool" error), and the round that made
    // it is not a prose round. Returning from here is also what keeps the work
    // order out of the history — nothing below ever builds the assistant
    // message that would have carried it.
    if (handoffPreset) {
      const call = roundToolCalls.find((c) => c.name === HANDOFF_TOOL_NAME);

      // Prose where a work order was required. Not an answer: on this preset
      // the author has said the final text comes from the writer, so accepting
      // it here would turn a deterministic switch back into the model's choice.
      // One retry with the tool pinned; if that round still comes back as prose
      // the endpoint is downgrading the forced choice (lib/ai/capability/plan.ts
      // toolChoiceOf), and we hand off anyway with its words as the order.
      if (!call && roundToolCalls.length === 0 && !forceHandoff) {
        handoffForced = true;
        opts.onOutputText(committedText);
        continue;
      }

      // A `handoff` alongside other calls in the same round ends the run and
      // those siblings are never executed. Deliberate, and it has to be: the
      // work order is this model's answer, so once it exists there is nothing
      // left for a read to inform — the brief was written without it either
      // way. The alternative costs more than it buys: running the siblings
      // means appending an assistant message carrying the `handoff` call too,
      // and every call in a message needs a paired result or the next request
      // is malformed — the only result available for a tool that is not in the
      // registry is "unknown tool", which is a lie the model would then act on.
      // Nothing is lost that the writer cannot recover: material travels as
      // paths, and the writer reads them itself.
      if (call || roundToolCalls.length === 0) {
        const degraded = !call;
        const brief: HandoffBrief = call
          ? parseHandoffBrief(call.arguments)
          : fallbackBrief(roundText, await collectRunNotes(runToolContext));
        const stepId = `handoff-${round}`;

        // Whatever this round said before handing off was narration, exactly as
        // on a tool round. Roll the display back before the writer's text
        // starts arriving on top of it.
        opts.onOutputText(committedText);

        const res = await runWriterHandoff({
          brief,
          degraded,
          ctx: runToolContext,
          runAgent,
          inheritedSystem: opts.writerSystem,
          signal: opts.signal,
          onEvent: opts.onEvent,
          onText: (full) => opts.onOutputText(committedText + full),
          stepId,
        });
        // The writer's tokens are deliberately NOT added to this run's totals,
        // exactly as `executeDelegate` keeps a delegate's out of them. These
        // totals are the *main model's* bill: the caller prices them with
        // `costFor(mainModel, …)` and writes one `chat` row from them
        // (stores/agentStore.sendChat), so folding a second model's tokens in
        // would bill them twice — once at the writer's price on the
        // `subagent:writer` row `runWriterHandoff` already wrote, and again at
        // the assistant's price here. Settings → 用量 sums every row, so the
        // author would be reading an inflated number while deciding whether
        // the writer is worth its cost.
        //
        // Nothing is lost by leaving them out: the nested `run-done` carries
        // them under `parentStep`, which is precisely how `logModel.sumTokens`
        // separates 「子代理花的」 from 「主模型花的」.

        // What the author ends up reading. The writer's text when there is one;
        // failing that the main model's own prose, which exists only on the
        // degraded path — and there it is a real answer rather than narration,
        // since the model wrote it instead of calling the tool.
        //
        // Failing both, **nothing**: a writer that could not run has produced
        // no reply, and app text pushed into the turn would be the one thing
        // the whole署名 design forbids — a paragraph in the reading column that
        // nobody's model wrote. The reason travels on `handoff-done` instead,
        // and the surface renders it as an app notice outside the prose
        // (设计稿 04d · 屏 1a 轮 4).
        const finalText =
          res.text.trim() || (degraded && roundText.trim() ? roundText : "");

        committedText += finalText;
        opts.onOutputText(committedText);
        // The transcript gets the writer's words, because those are the words
        // the author read and is replying to. The work order is not in here at
        // all — neither the call nor its result was ever appended. An empty
        // turn appends nothing: Anthropic rejects empty content blocks, and a
        // turn where nothing was said should not claim otherwise.
        if (finalText) history.push({ role: "assistant", content: finalText });
        return finish(round, "completed");
      }
      // Anything else this round called is an ordinary tool round; fall through.
    }

    const plainReply = { role: "assistant", content: roundText,
      ...(roundResponseItems ? { _responseItems: roundResponseItems } : {}),
      ...(roundInteractionSteps ? { _interactionSteps: roundInteractionSteps } : {}),
      ...(roundReasoning ? { _reasoning: roundReasoning } : {}),
      ...(roundThinkingBlocks ? { _thinkingBlocks: roundThinkingBlocks } : {}),
      ...(roundCarryScope ? { _carryScope: roundCarryScope } : {}),
    } satisfies StreamMessage;
    // An early prose answer ends research, not the collector contract. Give
    // it the same bounded submission phase without reopening research.
    if (!hasPlan && !finalizing && roundToolCalls.length === 0) {
      if (roundText.trim() || roundResponseItems?.items.length || roundInteractionSteps?.steps.length) {
        history.push(plainReply);
      }
      history.push({ role: "user", content: "Create the task plan with task_plan before investigating or answering." });
      opts.onOutputText(committedText);
      continue;
    }
    if (preset.finalization && !finalizing && roundToolCalls.length === 0) {
      if (roundText.trim() || roundResponseItems?.items.length || roundInteractionSteps?.steps.length) {
        history.push(plainReply);
      }
      researchEnded = true;
      maxRounds = round + preset.finalization.rounds;
      opts.onOutputText(committedText);
      continue;
    }

    // No tool calls → the model produced prose → that prose is the answer.
    if (roundToolCalls.length === 0) {
      committedText += roundText;
      // The reply belongs in the wire history, not just on screen: `history`
      // IS the chat session's transcript, and without this the next turn's
      // model has never seen its own answer. Empty text stays out — Anthropic
      // rejects empty content blocks.
      if (roundText.trim() || roundResponseItems?.items.length || roundInteractionSteps?.steps.length) {
        history.push(plainReply);
      }

      // Cut off mid-sentence: ask for the rest instead of handing the author
      // half an answer. The nudge STAYS in the history — unlike the notices
      // above, which are retracted — because dropping it would leave two
      // assistant messages side by side, and the Anthropic protocol requires
      // the roles to alternate. It is also simply true: the model was asked to
      // continue, and the next turn should see that it was.
      //
      // Not when the window itself is full: the continuation would carry this
      // round's text on top of the history that just ran out, so it can only be
      // cut again, sooner (docs/feature/agent/window-edge-plan.md M3).
      if (
        roundTruncated &&
        roundText.trim() &&
        roundTruncationCause !== "window" &&
        (await recovery.mayRecoverFromTruncation())
      ) {
        opts.onEvent({
          kind: "output-truncated",
          round,
          stopReason: roundStopReason,
          ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
          recovery: { kind: "text", attempt: recovery.attempt },
          at: Date.now(),
        });
        history.push({
          role: "user",
          content: i18n.t("ai.instructions.continueTruncated", {
            defaultValue:
              "【系统提示】你上一条回复被输出上限截断了。请从断掉的地方**接着写完**，"
              + "不要重复已经写出来的内容，也不要重新开头。如果剩下的部分很长，"
              + "先写完这一段，我会再让你继续。",
          }),
        });
        continue;
      }
      if (roundTruncated) {
        // Nothing but thinking before the cut: no answer was started, and
        // "continue" cannot start one — the model would think again from the
        // same place. Measured on a 32k local model: 307 s and 117k characters
        // of reasoning, none of prose, reported as completed.
        const thinkingOnly = !roundText.trim() && reasoningText.length > 0;
        opts.onEvent({
          kind: "output-truncated",
          round,
          stopReason: roundStopReason,
          ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
          ...(thinkingOnly ? { thinkingOnly: true as const } : {}),
          at: Date.now(),
        });
      }
      return finish(round, roundTruncated ? "truncated" : "completed");
    }

    // A tool round: whatever the model said before calling the tool was it
    // narrating its own plan, not writing. Roll the display back to what has
    // actually been committed so the narration can't end up in the document.
    if (roundText) opts.onOutputText(committedText);

    // ── Tool calls the output cap cut in half ──
    //
    // A truncated call is a fragment of JSON, and there is nothing to salvage:
    // it cannot be executed, and it must not enter the history either — the
    // Anthropic and Gemini adapters re-serialise every past tool call, and a
    // fragment that fails to parse would break not this round but every round
    // after it, permanently. So the broken calls are dropped before the
    // assistant message is built, and the model is told plainly what happened.
    //
    // This is where a big write dies today: the model spends its whole output
    // budget on one create_file carrying a 60k-character page, the call is cut,
    // nothing is written, and the old code handed it a raw JSON syntax error —
    // on which the sensible-looking move is to send the same thing again.
    const brokenCalls = roundToolCalls.filter((tc) => !argumentsUsable(tc.arguments));
    if (brokenCalls.length > 0) {
      // Rebuild a bare, paired turn. Never splice signed/encrypted raw items:
      // they still describe the rejected call, and signatures bind the original.
      roundGeminiModelParts = undefined;
      roundResponseItems = undefined;
      roundInteractionSteps = undefined;
      roundThinkingBlocks = undefined;
      // Plain reasoning can still be required by Chat-compatible models.
      // Only its opaque payload is bound to the discarded call set.
      if (roundReasoning) roundReasoning = { field: roundReasoning.field, text: roundReasoning.text };
      roundToolCalls = roundToolCalls.filter((tc) => argumentsUsable(tc.arguments));
      for (const tc of brokenCalls) {
        // Reported as a failed step rather than a silent omission: the author
        // watching the log has to see that the model tried to write and that
        // nothing landed.
        opts.onEvent({
          kind: "tool-step",
          step: {
            round,
            toolCallId: tc.id,
            name: tc.name,
            argumentSummary: tc.arguments.slice(0, TOOL_ARGS_DETAIL_CHARS),
            status: "error",
            resultSummary: i18n.t("ai.agent.log.truncatedCall", {
              defaultValue: "参数被输出上限截断，未执行，也没有写入任何内容",
            }),
            argsTruncated: true,
            resultTruncated: false,
          },
          at: Date.now(),
        });
      }
    }

    // Append the assistant's tool-call message to history.
    //
    // Both `_` fields carry what a thinking model needs to see of its own
    // previous turn: Gemini's thought signatures, and the reasoning text the
    // OpenAI-compatible thinking endpoints require echoed back. Dropping either
    // one doesn't degrade the answer — it makes the *next* round of the loop
    // fail outright, which is why they ride on the message rather than being
    // reconstructed later.
    // Skipped when the cap ate every call in the round: an assistant message
    // with an empty tool_calls array is not a valid request on any of the three
    // protocols, and there is nothing left to pair a tool reply with.
    if (roundToolCalls.length > 0) {
      history.push({
        role: "assistant",
        content: null,
        tool_calls: roundToolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: tc.arguments },
        })),
        _geminiModelParts: roundGeminiModelParts,
        _reasoning: roundReasoning,
        _thinkingBlocks: roundThinkingBlocks,
        _responseItems: roundResponseItems,
        _interactionSteps: roundInteractionSteps,
        _carryScope: roundCarryScope,
      });
    }

    const result = await tools.dispatch(round, runToolContext, roundTools, roundToolCalls);
    hasPlan ||= result.hasPlan;
    roundsSinceTaskTouch = result.touchedChecklist ? 0 : roundsSinceTaskTouch + 1;

    // Now that every surviving call has its reply, tell the model about the
    // ones the cap ate. Placed after the tool replies rather than instead of
    // them so a round that got one call through keeps that work.
    if (brokenCalls.length > 0) {
      // Writing it in smaller pieces is the remedy for the per-reply cap only:
      // on a full window every piece rides on the same history, so the retry is
      // cut off again before it gets anywhere.
      if (roundTruncationCause === "window" || !(await recovery.mayRecoverFromTruncation())) {
        opts.onEvent({
          kind: "output-truncated",
          round,
          stopReason: roundStopReason,
          ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
          at: Date.now(),
        });
        return finish(round, "truncated");
      }
      opts.onEvent({
        kind: "output-truncated",
        round,
        stopReason: roundStopReason,
        ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
        recovery: { kind: "tool-args", attempt: recovery.attempt },
        at: Date.now(),
      });
      history.push({
        role: "user",
        content: i18n.t("ai.instructions.truncatedToolCall", {
          defaultValue:
            "【系统提示】你上一轮的工具调用（{{tools}}）因为超出输出上限被截断，已被丢弃："
            + "它没有执行，也没有写入任何内容。一次回复装不下的内容，必须分多次写："
            + "先用 create_file 建好骨架（结构 + 每节一行 `<!-- SECTION: 名字 -->` 占位注释），"
            + "再用 append_file 一节一节追加（每次只发这一节）。不要原样重发刚才那次调用。",
          tools: [...new Set(brokenCalls.map((tc) => tc.name))].join("、"),
        }),
      });
    }
  }

  // Fell through maxRounds without the model producing text — shouldn't happen
  // for force-text presets (the last round withholds tools), but return usage
  // defensively rather than throwing away a completed run's accounting.
  return finish(maxRounds, preset.finalization ? "truncated" : "completed");
}
