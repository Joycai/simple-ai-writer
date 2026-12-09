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

import { withAiActivity } from "../aiActivity";
import { distributionAllows } from "../distribution";
import { includeWorkspaceInstructions, loadWorkspaceInstructions, workspaceInstructionsForBudget } from "../context/workspaceInstructions";
import { projectTurnContextParts } from "../context/turnContextParts";
import i18n from "../../i18n";
import { streamCompletion } from "../ai";
import { connOptions, pickConnOptions, type ConnOptions } from "../ai/conn";
import { canSeeImages } from "../ai/configDb";
import { estimateMessagesTokens, estimateTextTokens } from "../ai/tokenEstimate";
import { mediaProjection } from "../ai/capability/plan";
import { imagePart, imagePayload, MAX_REQUEST_IMAGE_CHARS } from "../ai/imagePart";
import { nonWebServerTools } from "../ai/serverTools";
import { addReportedCost } from "../ai/reportedCost";
import { applyPrefix, ImagePayloadError, type StreamOptions } from "../ai/types";
import { isOnOffCategory, type NativeReasoning } from "../ai/reasoning";
import { effortMenuOnWire, resolveThinkingCategory } from "../ai/capabilities";
import { wireOf } from "../ai/platforms";
import { capabilityModelOf } from "../ai/relayUpstream";
import { activeImageModel } from "./imageTools";
import type {
  AccumulatedToolCall, ContentPart, InteractionStepCarry, ResponseItemCarry, StreamMessage, ThinkingBlockCarry,
} from "../ai/types";
import {
  createServerToolLog, type AgentEvent, type RoundLimitDecision, type ToolStep,
  type TruncationCause, type TruncationDecision,
} from "./events";

// Re-exported: callers reach the round-cap contract through the runtime that
// enforces it, not through the event module that only has to describe it.
export type { RoundLimitDecision, TruncationDecision };
import {
  collectRunNotes, fallbackBrief, handoffToolDefinition, HANDOFF_TOOL_NAME,
  parseHandoffBrief, runWriterHandoff, type HandoffBrief,
} from "./handoff";
import {
  contentWithoutImages, contentWithoutMedia, contentWithoutVideo, hasImageParts, hasMediaParts, hasVideoParts,
} from "./imageHistory";
import { planLoadsEntityWrites, planLoadsOrganize } from "./plan";
import { groupsUsedIn, SEARCHABLE_GROUPS, type SearchableGroup } from "./toolSearch";
import { cloneLoreIndex } from "../lore";
import { TOOL_ARGS_DETAIL_CHARS, TOOL_RESULT_DETAIL_CHARS } from "./logFormat";
import type { TaskPreset } from "./presets";
import {
  executeRegisteredTool,
  getToolDefinitions,
  isParallelSafeTool,
  partitionByGroup,
  type ToolContext,
  type ToolGroup,
  type ToolId,
} from "./registry";
import { handoffToolTokens, messageCeilingForTools, toolTokensOf } from "./toolCost";
import { loadTaskDoc, parseSteps, type TaskStep } from "./taskWorkspace";
import type { ToolCall, ToolResult } from "./tools";

/** Stand-in left behind when an old tool result is dropped to reclaim room. */
const ELIDED_TOOL_RESULT =
  "[earlier tool result dropped to stay within the model's context window]";
/** Stand-in for a tool call that never ran, because the run was stopped. */
const ABORTED_TOOL_RESULT = "[not run — the user stopped the task]";

/**
 * How many times one run recovers from the output cap on its own.
 *
 * A long answer running into `max_tokens` once is ordinary, and a card for it
 * would be noise. Three in a row is not: either the model keeps trying to emit
 * something no single reply can hold, or the cap is configured far too low —
 * and every retry is another paid request. So the run recovers silently this
 * many times, then asks (see AgentRuntimeOptions.onTruncationLimit). Answering
 * 继续 grants the same allowance again.
 */
const TRUNCATION_RECOVERY_LIMIT = 3;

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

/** Whether a tool call's arguments survived the response intact. */
function argumentsUsable(raw: string): boolean {
  if (!raw.trim()) return true; // a no-argument call legitimately sends ""
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}
/** Stand-in left behind where an earlier picture was dropped to reclaim room. */
const ELIDED_IMAGE =
  "[earlier image dropped to stay within the model's context window]";

/**
 * Most read-tier calls one round runs at once. The number matters for
 * `delegate`: each delegation is a whole sub-run against some endpoint, and a
 * round that fans out into many should not open them all simultaneously —
 * providers rate-limit, and every lane past the author's patience is still a
 * paid request. Local reads finish in milliseconds either way.
 */
const MAX_PARALLEL_TOOLS = 4;

/** One stretch of a round's tool calls that may (or must not) overlap. */
interface ToolSegment {
  parallel: boolean;
  calls: AccumulatedToolCall[];
}

/**
 * Split one round's calls into segments, preserving the model's order:
 * consecutive read-tier calls form one parallel segment; every write call is a
 * segment of its own — a barrier that runs only after everything before it has
 * settled. See {@link isParallelSafeTool} for why the write tiers must not
 * overlap anything, including each other.
 */
function partitionParallelSegments(calls: readonly AccumulatedToolCall[]): ToolSegment[] {
  const segments: ToolSegment[] = [];
  for (const tc of calls) {
    const parallel = isParallelSafeTool(tc.name);
    const last = segments[segments.length - 1];
    if (parallel && last?.parallel) last.calls.push(tc);
    else segments.push({ parallel, calls: [tc] });
  }
  return segments;
}

/**
 * Run `worker` over every item with at most `limit` in flight.
 *
 * Workers must not throw — each lane is a plain while-loop, so a throw would
 * reject the whole pool and strand the other lanes' items. The runtime's
 * worker guarantees that (it records a result for every item, error text
 * included), which is also what keeps the tool_call/reply pairing whole.
 */
async function runLanes<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await worker(items[i], i);
      }
    }),
  );
}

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

/**
 * How many pictures stay in history verbatim. Enough to compare a couple of
 * gallery images against each other; few enough that the request body stays in
 * the low megabytes however long the conversation runs.
 *
 * Counts the author's own attachments alongside the tool loop's: both are
 * base64 on the same wire, and a cap that only saw one of them would be a cap
 * the other could walk straight past.
 */
const MAX_IMAGE_RESULTS = 3;

/** Strip all but the newest {@link MAX_IMAGE_RESULTS} pictures, keeping their text. */
function elideOldImageResults(history: StreamMessage[]): number {
  const live = history.filter(hasImageParts);
  let dropped = 0;
  for (const m of live.slice(0, Math.max(0, live.length - MAX_IMAGE_RESULTS))) {
    m.content = contentWithoutImages(m, ELIDED_IMAGE);
    dropped++;
  }
  return dropped;
}

/**
 * Strip the oldest pictures until the history's pictures fit one request body
 * together (`MAX_REQUEST_IMAGE_CHARS`).
 *
 * The count cap above counts *messages*, and one message can carry
 * `MAX_MESSAGE_IMAGES` attachments — so three kept messages can still be a body no endpoint takes.
 *
 * Two things are never touched, and for the same reason: they are what the
 * model is about to look at. The round in progress (M1, see `trimHistory`) —
 * two large `read_image` results from one round would otherwise lose the first
 * before the model saw it, the model would read it again, and the second
 * would go the same way, until the round cap. And the newest message carrying
 * a picture, which is the author's attachment when no tool is in flight. When
 * the ceiling cannot be met without them, the request goes out over it and
 * `streamCompletion`'s pre-flight check says so, as `trimHistory` does for
 * tokens.
 */
function elideImagesOverBudget(history: StreamMessage[]): number {
  const protectedFrom = roundInProgressStart(history);
  const newest = history.filter(hasImageParts).pop();
  let dropped = 0;
  for (let i = 0; i < protectedFrom; i++) {
    if (imagePayload(history).chars <= MAX_REQUEST_IMAGE_CHARS) break;
    const m = history[i];
    if (m === newest || !hasImageParts(m)) continue;
    m.content = contentWithoutImages(m, ELIDED_IMAGE);
    dropped++;
  }
  return dropped;
}

/** What a picture refused with its request becomes; the model reads this. */
const UNSENT_IMAGE =
  "[image not sent: together with the others it was too large for one request — read it again on its own if it still matters]";

/**
 * After a request was refused for its pictures, take out the ones
 * `elideImagesOverBudget` had to leave in, so the refusal isn't permanent.
 *
 * The history outlives the run: the chat appends the author's next question to
 * this same array. And a fresh question after a tool round doesn't end that
 * round as far as `roundInProgressStart` can tell — the last assistant message
 * is still the tool call — so the pictures that were over stay protected, and
 * every later request in the conversation is refused the same way. Nothing the
 * error suggests (fewer attachments, a lower long edge) reaches pictures that
 * are already in history. They could not be sent anyway; their text stays, so
 * the model knows what it read and can read one again.
 */
function elideUnsendableImages(history: StreamMessage[]): void {
  const newest = history.filter(hasImageParts).pop();
  const from = roundInProgressStart(history);
  history.forEach((m, i) => {
    if ((i >= from || m === newest) && hasImageParts(m)) {
      m.content = contentWithoutImages(m, UNSENT_IMAGE);
    }
  });
}

/**
 * How many video clips stay in history verbatim: one.
 *
 * Every tool round resends the whole history, and a clip is billed each time —
 * a 60 s 720p clip measured 35,642 input tokens, so a six-round answer about it
 * pays for it six times. The newest is the one the author is asking about;
 * older ones become a note, and attaching again brings one back.
 */
const MAX_VIDEO_RESULTS = 1;

const ELIDED_VIDEO =
  "[earlier video clip dropped from the conversation to save context — ask the author to attach it again if it still matters]";

/** Strip all but the newest {@link MAX_VIDEO_RESULTS} clips, keeping their text. */
function elideOldVideos(history: StreamMessage[]): number {
  const live = history.filter(hasVideoParts);
  let dropped = 0;
  for (const m of live.slice(0, Math.max(0, live.length - MAX_VIDEO_RESULTS))) {
    m.content = contentWithoutVideo(m, ELIDED_VIDEO);
    dropped++;
  }
  return dropped;
}

/**
 * Earlier tool-call argument strings at least this long may be elided when the
 * ceiling needs the room. Paths, slugs and short find strings stay: they cost
 * little, and they are how the model recognises its own earlier call.
 */
const ELIDE_ARGUMENT_MIN_CHARS = 300;

function elidedArgument(chars: number): string {
  return `[${chars} characters dropped to stay within the model's context window]`;
}

/**
 * The same arguments with every long string replaced by a placeholder, or null
 * when nothing was long enough to be worth it.
 *
 * Walks the parsed object rather than cutting the raw text, because the result
 * must stay valid JSON: the Anthropic and Gemini adapters re-parse every past
 * call's arguments, and one that no longer parses breaks every later request.
 * Arguments that don't parse are left alone — a broken call never reaches
 * history (see `argumentsUsable`), and this is not the place to find out.
 */
function shrinkToolArguments(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  let changed = false;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (value.length < ELIDE_ARGUMENT_MIN_CHARS) return value;
      changed = true;
      return elidedArgument(value.length);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  const next = walk(parsed);
  return changed ? JSON.stringify(next) : null;
}

/**
 * Where the round in progress starts: the index of the last assistant message
 * when it carries tool calls. When the last assistant message is an answer
 * instead — a finished turn, a fresh question after it — nothing is in flight,
 * and the whole history is `history.length` away from being protected.
 */
function roundInProgressStart(history: StreamMessage[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant") continue;
    return "tool_calls" in m && m.tool_calls.length > 0 ? i : history.length;
  }
  return history.length;
}

/**
 * Keep the growing history inside the planned input ceiling.
 *
 * The first turn is budgeted to fill the window up to the author's utilization
 * setting, which leaves the rest for whatever the tools drag in. Without this,
 * a long tool-using run trips the pre-flight check on round 5 or 6 — i.e. it
 * fails *after* the author has already waited through the whole loop.
 *
 * For chat this is the SECOND line of defense: between turns, compaction
 * (lib/agent/compactRun) folds whole old turns into a rolling summary the
 * model can still use. This pass handles what compaction cannot — growth
 * *inside* a turn, where the fold unit (a complete turn) doesn't exist yet —
 * and one-shot agent runs, which have no between-turns moment at all.
 *
 * Oldest tool results go first: they are both the bulk of the growth and the
 * least likely to still matter. Their *messages* stay — an assistant tool_call
 * with no matching tool reply is a protocol error at both OpenAI and Gemini —
 * only the payload is replaced. Pictures (`image_url` parts on a `role: "user"`
 * message — a vision tool's result, or one the author attached to their
 * question) are elided the same way: their base64 data URLs are usually the
 * single largest thing in history, so leaving them out of this pass would mean
 * the ceiling keeps getting hit again every round without ever reclaiming the
 * room that actually matters. Their surrounding text survives — see
 * lib/agent/imageHistory. The system prompt and the assembled first turn's
 * *text* are never touched; if those alone overflow, that is a planning bug and
 * the pre-flight check should say so rather than this quietly hiding it.
 *
 * **The round in progress is never trimmed** (docs/feature/agent/window-edge-plan.md
 * M1). From the last assistant message onward, when that message is a tool
 * call, is what the model is about to read for the first time: the results,
 * their picture follow-ups, the receipt of its own approved write. On a small
 * window those used to be the first thing to go — the untrimmable part (system
 * layer, questions, arguments) already sat at the ceiling — so the model saw a
 * placeholder, read the file again, and saw the placeholder again until the
 * round cap. Measured: a 32k run that made no edit in 223 s made it in 49 s
 * with room to spare, and DeepSeek under the same ceiling re-read four times.
 * When the ceiling cannot be met without touching the round in progress, the
 * request goes out over it: the pre-flight check then reports a real overflow,
 * which is honest where a silently deleted result is not.
 *
 * After earlier results and pictures, the **long string arguments of earlier
 * tool calls** go, oldest first — a chapter passed to `create_file`, the
 * analysis a `write_note` carried, a `propose_edit`'s find text. They are the
 * part of a tool-heavy history that only grows, and nothing reclaimed them, so
 * once they alone filled the ceiling every later result was elided on arrival.
 * The call itself stays, with its short fields and valid JSON. Skipped on calls
 * whose provider replays its own copy (Gemini's model parts, Responses items,
 * Anthropic's signed thinking): shrinking ours would lower the estimate without
 * changing the wire — or, for a signed block, break it.
 *
 * `project` is the history *as the run's requests carry it* (`mediaProjection`):
 * the ceiling weighs the projection, so a clip counts at the fps it goes out
 * with and a medium the route refuses counts as its note — and a medium that
 * goes out only as a note is never elided, since that frees nothing and loses
 * it for good: switch back to a model that reads it and it would be gone.
 * Absent, the history is weighed as it stands.
 *
 * Returns how many messages it changed so the caller can log it.
 */
export function trimHistory(
  history: StreamMessage[],
  ceilingTokens?: number,
  project: (history: readonly StreamMessage[]) => StreamMessage[] = (h) => [...h],
  workspaceInstructions = "",
  systemPromptOverride?: string,
): number {
  const measure = (h: StreamMessage[]) => estimateMessagesTokens(includeWorkspaceInstructions(project(h), workspaceInstructions, systemPromptOverride));
  // Images first, and unconditionally. The token estimate charges a flat rate
  // per picture (see ai/tokenEstimate) because that is what a provider bills —
  // but the *payload* is base64, megabytes of it, and a chat history persists
  // across turns. Left to the token check alone, a session that reads pictures
  // grows a request body no endpoint will accept while the estimate still
  // reads as comfortably under the ceiling.
  let dropped = elideOldImageResults(history) + elideImagesOverBudget(history) + elideOldVideos(history);
  if (!ceilingTokens || ceilingTokens <= 0) return dropped;
  if (measure(history) <= ceilingTokens) return dropped;
  const protectedFrom = roundInProgressStart(history);

  for (let i = 0; i < protectedFrom; i++) {
    const m = history[i];
    // The message as the request carries it: media the route refuses is
    // already a note there, so eliding it would free nothing.
    const sent = hasMediaParts(m) ? project([m])[0] : undefined;
    // A result no longer than its placeholder stays: replacing "Note saved."
    // with a sentence about dropping it buys nothing and loses the fact.
    if (
      m.role === "tool" &&
      typeof m.content === "string" &&
      m.content !== ELIDED_TOOL_RESULT &&
      m.content.length > ELIDED_TOOL_RESULT.length
    ) {
      m.content = ELIDED_TOOL_RESULT;
      dropped++;
    } else if (hasMediaParts(m) && sent && hasMediaParts(sent)) {
      // Only the kinds that go out, and a note for each of those alone: a clip
      // this route refuses stays beside an elided picture, a picture it refuses
      // beside an elided clip, and a message that carried only a clip is not
      // told a picture was dropped too.
      const image = hasImageParts(sent);
      const video = hasVideoParts(sent);
      m.content = image && video
        ? contentWithoutMedia(m, `${ELIDED_IMAGE}\n\n${ELIDED_VIDEO}`)
        : video
          ? contentWithoutVideo(m, ELIDED_VIDEO)
          : contentWithoutImages(m, ELIDED_IMAGE);
      dropped++;
    } else {
      continue;
    }
    if (measure(history) <= ceilingTokens) return dropped;
  }

  for (let i = 0; i < protectedFrom; i++) {
    const m = history[i];
    if (m.role !== "assistant" || !("tool_calls" in m)) continue;
    if (m._geminiModelParts || m._responseItems || m._interactionSteps || m._thinkingBlocks) continue;
    let changed = false;
    const calls = m.tool_calls.map((tc) => {
      const next = shrinkToolArguments(tc.function.arguments);
      if (next === null) return tc;
      changed = true;
      return { ...tc, function: { ...tc.function, arguments: next } };
    });
    if (!changed) continue;
    m.tool_calls = calls;
    dropped++;
    if (measure(history) <= ceilingTokens) return dropped;
  }
  return dropped;
}

/**
 * Give every assistant `tool_calls` entry in `history` a matching tool reply.
 *
 * The pairing is a hard protocol requirement — OpenAI answers "An assistant
 * message with 'tool_calls' must be followed by tool messages responding to
 * each tool_call_id", Gemini refuses likewise — and a broken history is
 * permanent, since it *is* the session's history: every later turn is appended
 * to it, so one gap ends the conversation for good and the only recovery the
 * author has is 新建对话.
 *
 * The loop below keeps its own history paired even on abort. This is the belt
 * to that pair of braces: a second run sharing the same array, a crash between
 * the two pushes, or a history restored from anywhere else. Returns how many
 * stubs it had to add.
 */
export function repairToolCallPairing(history: StreamMessage[]): number {
  const answered = new Set<string>();
  for (const m of history) {
    if (m.role === "tool" && m.tool_call_id) answered.add(m.tool_call_id);
  }
  let inserted = 0;
  // Backwards, so each splice leaves the earlier indices untouched.
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant" || !("tool_calls" in m) || !m.tool_calls.length) continue;
    const missing = m.tool_calls.filter((tc) => !answered.has(tc.id));
    if (!missing.length) continue;
    history.splice(i + 1, 0, ...missing.map((tc): StreamMessage => ({
      role: "tool",
      tool_call_id: tc.id,
      content: ABORTED_TOOL_RESULT,
    })));
    inserted += missing.length;
  }
  return inserted;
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
  /**
   * The toolset as it stands, growing as the run earns groups (see
   * `partitionByGroup`). Resident tools keep their original positions and
   * loaded ones are appended, which is what lets the Anthropic cache prefix
   * covering the resident half survive a mid-run load.
   *
   * An array rather than a Set precisely because that order is load-bearing.
   */
  const { resident, deferred, searchable } = partitionByGroup(preset.tools, preset.residentGroups);
  const activeTools: ToolId[] = [...resident];
  const loadedGroups = new Set<ToolGroup>();
  /**
   * Searchable groups asked for (`search_tools`, or a direct call to one of
   * their tools) and not yet loaded — loaded at the top of the next round, the
   * same place and for the same reason as the plan-driven groups.
   *
   * Seeded from the conversation so far: every chat turn is a new run, and a
   * group the model already used two turns ago should not cost it a round to
   * ask for again.
   */
  const requestedGroups = new Set<SearchableGroup>(groupsUsedIn(history, searchable));
  /**
   * The message ceiling as it stands *now*. The caller computed
   * `inputCeilingTokens` against the resident toolset (`plannedToolTokens`
   * counts only that half, because no request planned before a run can carry a
   * deferred group — the plan gate is per-run). When a group loads mid-run, the
   * schemas grow and the messages' share of the window shrinks by exactly that
   * much; this is the one place that knows the load happened, so this is where
   * the ceiling moves. Without it, a run that earns `lore_write` after a long
   * conversation would keep trimming to a ceiling ~5k too generous — the same
   * silent overflow this ceiling exists to prevent, reintroduced only for the
   * runs that write lore on a small window.
   */
  let messageCeiling = opts.inputCeilingTokens;
  // Weigh history as the active connection carries it. A group can change
  // that connection between attempts and rounds.
  const rules = opts.workspaceInstructions ?? await loadWorkspaceInstructions(opts.toolContext.projectPath);
  if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
  let activeConn = pickConnOptions(opts);
  let project = mediaProjection(activeConn);
  const { systemPromptOverride } = opts;
  const workspaceInstructions = workspaceInstructionsForBudget(rules, messageCeiling ?? opts.contextSize);
  const projectWire = (h: StreamMessage[]) => applyPrefix(
    includeWorkspaceInstructions(project(h), workspaceInstructions, systemPromptOverride),
    opts.turnContextParts?.length ? activeConn.prefix : undefined,
  );
  const measure = (h: StreamMessage[]) => estimateMessagesTokens(projectWire(h));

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

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  /** `undefined` until a round ends; see {@link AgentRunResult.reportedCost}. */
  let totalReportedCost: number | null | undefined;
  let modelGroupCost = opts.modelGroup && opts.accounting ? 0 : undefined;
  /** Text from rounds that ended in prose — the run's output as it stands. */
  let committedText = "";

  // Mutable: the author can extend it at the cap via onRoundLimit.
  let maxRounds = preset.maxRounds;
  let finalizationStarted = false;
  let researchEnded = false;
  let hasPlan = !preset.planFirst;
  /** Output-cap recoveries spent in this run — reset when the author grants more. */
  let truncationRecoveries = 0;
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
  /**
   * May the run recover from one more truncation?
   *
   * Silent for the first {@link TRUNCATION_RECOVERY_LIMIT}; past that the
   * author decides, because from here on the loop is spending money on requests
   * that keep getting cut off. A surface with no card to show says no — the
   * conservative answer, and the only honest one when nobody can be asked.
   */
  const mayRecoverFromTruncation = async (): Promise<boolean> => {
    truncationRecoveries++;
    if (truncationRecoveries <= TRUNCATION_RECOVERY_LIMIT) return true;
    if (!opts.onTruncationLimit) return false;
    const decision = await opts.onTruncationLimit(truncationRecoveries - 1);
    if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
    opts.onEvent({
      kind: "truncation-limit",
      recoveries: truncationRecoveries - 1,
      decision,
      at: Date.now(),
    });
    if (decision.action === "stop") return false;
    // 继续 buys the same allowance again, exactly like the round cap's 继续.
    truncationRecoveries = 0;
    return true;
  };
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

  const modelGroupCursor = opts.modelGroup ? { index: 0 } : undefined;
  for (let round = 1; round <= maxRounds; round++) {
    if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");

    // Lore writes become legal the moment the author approves a plan, and
    // that is exactly when they become worth sending. The gate itself is the
    // signal — `plan.ts` is the one record of what the author signed off on,
    // and a second flag beside it would be a second truth to keep in step.
    //
    // Checked at the top of the round, so the tools arrive on the round *after*
    // the one that proposed. That costs nothing: propose_lore_plan blocks until
    // the author decides and then ends its round with a tool result, so the
    // model's next chance to write is that following round either way.
    // 装载是**按方案形状**分的，不是全有全无：批准一份「改写条目正文」的方案不该
    // 顺手把集合工具也塞进来，反过来也一样。同一个信号（已批准的步骤）回答两个
    // 不同的问题——「有没有条目要写」和「有没有组织结构要动」。
    //
    // 「哪种步骤由哪个工具兑现」这条映射住在 plan.ts：它是关于 target 轴的知识，
    // 而不是关于这个循环的（尤其 category/move 走的是 lore_write，见那里的注释）。
    const steps = runToolContext.lorePlan?.steps ?? [];
    const wantsWrite = planLoadsEntityWrites(steps);
    const wantsOrganize = planLoadsOrganize(steps);
    // 可搜的组没有方案这道门：要过（search_tools 或直接点名）就装。
    const wanted: [ToolGroup, boolean][] = [
      ["lore_write", wantsWrite],
      ["lore_organize", wantsOrganize],
      ...SEARCHABLE_GROUPS.map((g): [ToolGroup, boolean] => [g, requestedGroups.has(g)]),
    ];
    for (const [group, wantsGroup] of wanted) {
      if (!wantsGroup || loadedGroups.has(group) || deferred[group].length === 0) continue;
      loadedGroups.add(group);
      activeTools.push(...deferred[group]);
      if (messageCeiling !== undefined) {
        // Floored at 1, never 0: trimHistory and the checkpoint nudge both read
        // a falsy ceiling as "no ceiling" — a clamp to 0 would turn trimming
        // OFF at the exact moment the schemas outgrew the window (see
        // toolCost.flooredCeiling, the same rule at the pre-run producers).
        messageCeiling = Math.max(1, messageCeiling - toolTokensOf(deferred[group]));
      }
      opts.onEvent({
        kind: "tools-loaded",
        group,
        names: [...deferred[group]],
        round,
        at: Date.now(),
      });
    }
    // Rebuilt per round because `activeTools` grows. `getToolDefinitions` also
    // re-patches the active profile's lore categories, which is free to redo
    // and wrong to cache across a project switch.
    const imageModel = searchable.image?.length
      || activeTools.some((id) => id === "generate_image" || id === "edit_image" || id === "redraw_lore_image")
      ? activeImageModel(runToolContext) : null;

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
        return {
          rounds: round - 1,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cachedTokens: totalCachedTokens,
          reportedCost: totalReportedCost ?? null,
          ...(modelGroupCost !== undefined ? { modelGroupCost } : {}),
          outcome: "paused",
        };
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

    const dropped = trimHistory(history, messageCeiling, project, workspaceInstructions, systemPromptOverride);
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

    const contextProjection = opts.turnContextParts?.length
      ? projectTurnContextParts(history, opts.turnContextParts, turn, projectWire, messageCeiling ?? Infinity)
      : undefined;
    const wireHistory = contextProjection?.messages ?? history;
    const estInputTokens = measure(wireHistory);
    // The handoff round carries one hand-written definition rather than the
    // preset's toolset, so the run's usual figure would overstate it wildly.
    const roundToolTokens = forceHandoff
      ? handoffToolTokens()
      : withholdTools
        ? 0
        : toolTokensOf(roundTools, searchable, opts.toolContext.searchReadsPages, imageModel) + (handoffPreset ? handoffToolTokens() : 0);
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
      if (forcedTextNotice) {
        const at = history.indexOf(forcedTextNotice);
        if (at >= 0) history.splice(at, 1);
      }
      if (checkpointNotice) {
        const at = history.indexOf(checkpointNotice);
        if (at >= 0) history.splice(at, 1);
      }
      if (taskNudgeNotice) {
        const at = history.indexOf(taskNudgeNotice);
        if (at >= 0) history.splice(at, 1);
      }
      if (answerNowNotice) {
        const at = history.indexOf(answerNowNotice);
        if (at >= 0) history.splice(at, 1);
      }
    }

    // ── The thinking cut: retry, and stop deliberating for the rest of the run ──
    //
    // Checked whether or not the adapter threw — one that ends its stream
    // quietly on abort must not fall through into "a text round with no text".
    // Thinking off is sent only where the model's own dial offers it on this
    // wire (a level menu with "off" the model takes, or an on/off switch), so
    // the run never sends a value the author could not have picked; elsewhere
    // each request carries a notice. "On this wire" is the dial's own reading
    // (`effortMenuOnWire`): a model measured without an off level has its off
    // rewritten to low (`effortOnWire`), which would keep it thinking.
    // Where the model's own off is only its lowest level (`offSpelling:
    // "lowest"` — Gemini 3, Claude), off is sent *and* the notice rides along:
    // measured, an unset Gemini row already thinks at about its lowest level,
    // so off alone left the retry thinking as much as the round that was cut,
    // while off with the notice was the leanest on both vendors
    // (capability-resolution-lld.md §9.12).
    if (thinkingCut && !opts.signal.aborted) {
      thinkingCutUsed = true;
      retryingAfterCut = true;
      const wire = wireOf(activeConn);
      const category = resolveThinkingCategory({ thinkingCategory: activeConn.thinkingCategory, modelId: activeConn.modelId }, activeConn.standard, wire.platform);
      const offOnWire = effortMenuOnWire(category.menu, wire, capabilityModelOf(activeConn)).includes("off");
      const off = offOnWire || isOnOffCategory(category);
      thinkingFallback = { off, nudge: !off || category.offSpelling === "lowest" };
      opts.onEvent({
        kind: "output-truncated",
        round,
        cause: "thinking-budget",
        thinkingOnly: true,
        recovery: {
          kind: thinkingFallback.off ? (thinkingFallback.nudge ? "thinking-low" : "thinking-off") : "answer-now",
          attempt: 1,
        },
        at: Date.now(),
      });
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
        return {
          rounds: round,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cachedTokens: totalCachedTokens,
          reportedCost: totalReportedCost ?? null,
          ...(modelGroupCost !== undefined ? { modelGroupCost } : {}),
          outcome: "completed",
        };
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
        (await mayRecoverFromTruncation())
      ) {
        opts.onEvent({
          kind: "output-truncated",
          round,
          stopReason: roundStopReason,
          ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
          recovery: { kind: "text", attempt: truncationRecoveries },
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
      return {
        rounds: round,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cachedTokens: totalCachedTokens,
        reportedCost: totalReportedCost ?? null,
        ...(modelGroupCost !== undefined ? { modelGroupCost } : {}),
        outcome: roundTruncated ? "truncated" : "completed",
      };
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

    // Execute the round's tool calls and append results.
    //
    // *Execution* order is no longer strictly the model's: consecutive
    // read-tier calls (`delegate` included) run concurrently, because each is
    // pure IO against its own inputs and a round of three delegations used to
    // pay for them end to end. Every write call is a barrier — it runs alone,
    // after everything before it has settled (see isParallelSafeTool for why
    // that is correctness, not caution). *History* order is unchanged: a
    // segment's results are appended in the model's call order however its
    // lanes settled, so the transcript reads exactly as it did when the loop
    // was serial.
    //
    // Abort is re-checked per call, not just per round: the model can emit
    // several tool calls in one round, and an abort mid-round — including one
    // that arrives *as* rejectAll() resolves a blocked approval — must stop
    // the calls not yet dispatched rather than only taking effect at the next
    // round's top-of-loop check. (A call already in flight when the abort
    // lands runs to its own end — it holds the same signal and cuts itself
    // short.) An abort part-way through must still leave every tool_call
    // answered — the assistant message naming N of them is already in
    // `history`, and `history` IS the chat session's history. Stopping with
    // k < N replies used to wedge the conversation permanently: the next turn
    // appended a user message onto a malformed transcript and every provider
    // rejected it.
    let abortedMidRound = false;
    let touchedChecklist = false;

    /** Execute one call, emitting its running/done log steps. Never throws. */
    const runOneToolCall = async (tc: AccumulatedToolCall): Promise<ToolResult> => {
      const toolCall: ToolCall = { id: tc.id, name: tc.name, arguments: tc.arguments };
      // Kept as valid JSON rather than pre-truncated: the log formats these for
      // display (lib/agent/logFormat), and it can only pull out the identifying
      // argument if the object still parses. Bounded by what the model emits.
      const argsTruncated = tc.arguments.length > TOOL_ARGS_DETAIL_CHARS;
      const argumentSummary = argsTruncated
        ? tc.arguments.slice(0, TOOL_ARGS_DETAIL_CHARS)
        : tc.arguments;

      // Held rather than inlined so a progress report can re-send *this* step.
      // `appendAgentEventTo` supersedes a row by (parentStep, call id, name), so
      // resending the same object advances the one row — a step rebuilt by the
      // tool, with an id of its own, would print a second row under the first.
      const runningStep: ToolStep = {
        round, toolCallId: tc.id, name: tc.name, argumentSummary, status: "running", argsTruncated,
      };
      opts.onEvent({ kind: "tool-step", step: runningStep, at: Date.now() });

      // Executor never throws — bad calls come back as error-text results the
      // model can read and correct on the next round.
      const callContext: ToolContext = {
        ...runToolContext,
        signal: opts.signal,
        onNestedEvent: opts.onEvent,
        onProgress: (progress) =>
          opts.onEvent({ kind: "tool-step", step: { ...runningStep, progress }, at: Date.now() }),
      };
      // `roundTools`, NOT `preset.tools`: this list is the security boundary,
      // not an optimisation. Leave it as the preset's full set and a deferred
      // tool stays callable while its schema is being withheld — which is the
      // gate doing nothing at all, dressed up as a saving.
      // 还没装载的那些：模型调到它们时该听见「再提一份方案就有」，而不是
      // 「这个工具不存在」——后者是它唯一能读到的意思，也是它放弃的原因。
      const pendingTools = (Object.keys(deferred) as ToolGroup[])
        .filter((g) => !loadedGroups.has(g))
        .flatMap((g) => deferred[g]);
      const result: ToolResult = await executeRegisteredTool(
        toolCall,
        roundTools,
        callContext,
        pendingTools,
      );
      const isError = result.content.startsWith("Error") || result.content.startsWith("Unknown tool");
      if (!isError && tc.name === "task_plan") hasPlan = true;
      if (!isError && (tc.name === "task_plan" || tc.name === "task_progress")) {
        touchedChecklist = true;
      }
      opts.onEvent({
        kind: "tool-step",
        step: {
          round,
          toolCallId: tc.id,
          name: tc.name,
          argumentSummary,
          status: isError ? "error" : "done",
          // Enough for the expanded row to be worth opening — a 200-char slice
          // stopped inside the first paragraph of a chapter read.
          resultSummary: result.content.slice(0, TOOL_RESULT_DETAIL_CHARS),
          argsTruncated,
          resultTruncated: result.content.length > TOOL_RESULT_DETAIL_CHARS,
          change: result.change,
          plan: result.plan,
          // A call can pass the gate and still fail afterwards (a write error, a
          // missing file); only a call that went through carried its step out.
          planStep: isError ? undefined : callContext.lorePlan?.matched.get(tc.id),
          planRefused: callContext.lorePlan?.refused.has(tc.id) ? true : undefined,
          planSkipped: callContext.lorePlan?.skipped.has(tc.id) ? true : undefined,
          autoApproved: result.autoApproved,
        },
        at: Date.now(),
      });
      return result;
    };

    for (const segment of partitionParallelSegments(roundToolCalls)) {
      // Indexed by position, not a Map keyed on id: a confused model can emit
      // two calls sharing an id, and both still need their own reply.
      const results: ToolResult[] = new Array(segment.calls.length);
      const dispatch = async (tc: AccumulatedToolCall, i: number): Promise<void> => {
        if (abortedMidRound || opts.signal.aborted) {
          abortedMidRound = true;
          results[i] = { toolCallId: tc.id, content: ABORTED_TOOL_RESULT };
          return;
        }
        try {
          results[i] = await runOneToolCall(tc);
        } catch (e) {
          // executeRegisteredTool never throws; this guards the surrounding
          // event plumbing so one lane's surprise cannot reject the pool and
          // leave a sibling's tool_call unanswered.
          results[i] = { toolCallId: tc.id, content: `Error: ${String(e)}` };
        }
      };
      if (segment.parallel && segment.calls.length > 1) {
        await runLanes(segment.calls, MAX_PARALLEL_TOOLS, dispatch);
      } else {
        for (let i = 0; i < segment.calls.length; i++) await dispatch(segment.calls[i], i);
      }

      for (let i = 0; i < segment.calls.length; i++) {
        const tc = segment.calls[i];
        const result = results[i];

        // Text result: role "tool" satisfies the tool_call_id protocol
        history.push({ role: "tool", tool_call_id: tc.id, content: result.content });

        // Image result: follow-up user message (OpenAI role:"tool" only allows string content)
        if (result.imageDataUrls?.length) {
          const imageParts: ContentPart[] = [
            { type: "text", text: `Visual reference for ${tc.name}:\n${result.content}` },
            ...result.imageDataUrls.map((url) => imagePart(url)),
          ];
          history.push({ role: "user", content: imageParts });
        }
      }
    }
    roundsSinceTaskTouch = touchedChecklist ? 0 : roundsSinceTaskTouch + 1;
    // Thrown only once the round's history is complete, so what the caller
    // keeps is a transcript the next turn can be appended to.
    if (abortedMidRound) throw new DOMException("Aborted", "AbortError");

    // Now that every surviving call has its reply, tell the model about the
    // ones the cap ate. Placed after the tool replies rather than instead of
    // them so a round that got one call through keeps that work.
    if (brokenCalls.length > 0) {
      // Writing it in smaller pieces is the remedy for the per-reply cap only:
      // on a full window every piece rides on the same history, so the retry is
      // cut off again before it gets anywhere.
      if (roundTruncationCause === "window" || !(await mayRecoverFromTruncation())) {
        opts.onEvent({
          kind: "output-truncated",
          round,
          stopReason: roundStopReason,
          ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
          at: Date.now(),
        });
        return {
          rounds: round,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cachedTokens: totalCachedTokens,
          reportedCost: totalReportedCost ?? null,
          ...(modelGroupCost !== undefined ? { modelGroupCost } : {}),
          outcome: "truncated",
        };
      }
      opts.onEvent({
        kind: "output-truncated",
        round,
        stopReason: roundStopReason,
        ...(roundTruncationCause ? { cause: roundTruncationCause } : {}),
        recovery: { kind: "tool-args", attempt: truncationRecoveries },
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
  return {
    rounds: maxRounds,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    cachedTokens: totalCachedTokens,
    reportedCost: totalReportedCost ?? null,
    ...(modelGroupCost !== undefined ? { modelGroupCost } : {}),
    outcome: preset.finalization ? "truncated" : "completed",
  };
}
