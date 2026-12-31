import type { StreamMessage } from "../ai/types";
import { estimateMessagesTokens } from "../ai/tokenEstimate";
import { imagePayload, MAX_REQUEST_IMAGE_CHARS } from "../ai/imagePart";
import { includeWorkspaceInstructions } from "../context/workspaceInstructions";
import {
  contentWithoutImages, contentWithoutMedia, contentWithoutVideo, hasImageParts, hasMediaParts, hasVideoParts,
} from "./imageHistory";

/** Stand-in left behind when an old tool result is dropped to reclaim room. */
const ELIDED_TOOL_RESULT =
  "[earlier tool result dropped to stay within the model's context window]";
/** Stand-in left behind where an earlier picture was dropped to reclaim room. */
const ELIDED_IMAGE =
  "[earlier image dropped to stay within the model's context window]";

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
  // At most MAX_IMAGE_RESULTS candidates remain. A sparse history may
  // have thousands of plain messages between them; only recheck on change.
  for (let i = 0; i < protectedFrom; i++) {
    const m = history[i];
    if (m === newest || !hasImageParts(m)) continue;
    if (imagePayload(history).chars <= MAX_REQUEST_IMAGE_CHARS) break;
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
export function elideUnsendableImages(history: StreamMessage[]): void {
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
 * The ceiling is for messages only; the caller already deducted tool schemas.
 * Returns how many messages it changed so the caller can log it.
 */
export function trimHistory(
  history: StreamMessage[],
  ceilingTokens?: number,
  project: (history: readonly StreamMessage[]) => StreamMessage[] = (h) => [...h],
  workspaceInstructions = "",
  systemPromptOverride?: string,
): number {
  const dropped = elideOldImageResults(history) + elideImagesOverBudget(history) + elideOldVideos(history);
  if (!ceilingTokens || ceilingTokens <= 0) return dropped;
  const measure = (wire: StreamMessage[]) => estimateMessagesTokens(
    includeWorkspaceInstructions(wire, workspaceInstructions, systemPromptOverride),
  );
  const wire = project(history);
  let total = measure(wire);
  if (total <= ceilingTokens || wire.length !== history.length) return dropped;

  // admitMedia maps one message to one message. Each token estimate rounds
  // within a message, and the extra workspace system layer is never edited.
  // Keep the original projection untouched until the final check, even if
  // the projection returned the exact same objects as the caller's history.
  const copies = new Map<StreamMessage, number>();
  for (const message of history) copies.set(message, (copies.get(message) ?? 0) + 1);
  const edits = new Map<StreamMessage, StreamMessage>();
  function replace(i: number, next: StreamMessage) {
    const original = history[i];
    const change = estimateMessagesTokens(project([next])) - estimateMessagesTokens([wire[i]]);
    total += change * (copies.get(original) ?? 1);
    edits.set(original, next);
  }

  const protectedFrom = roundInProgressStart(history);
  for (let i = 0; i < protectedFrom && total > ceilingTokens; i++) {
    const m = history[i];
    if (edits.has(m)) continue;
    const sent = wire[i];
    if (m.role === "tool" && typeof m.content === "string" && m.content.length > ELIDED_TOOL_RESULT.length) {
      replace(i, { ...m, content: ELIDED_TOOL_RESULT });
    } else if (hasMediaParts(m) && hasMediaParts(sent)) {
      // A route may refuse only one of the two kinds. Keep that payload
      // for a later route that can actually see it.
      const image = hasImageParts(sent);
      const video = hasVideoParts(sent);
      const content = image && video
        ? contentWithoutMedia(m, `${ELIDED_IMAGE}\n\n${ELIDED_VIDEO}`)
        : video
          ? contentWithoutVideo(m, ELIDED_VIDEO)
          : contentWithoutImages(m, ELIDED_IMAGE);
      replace(i, { ...m, content });
    }
  }

  for (let i = 0; i < protectedFrom && total > ceilingTokens; i++) {
    const m = history[i];
    if (edits.has(m) || m.role !== "assistant" || !("tool_calls" in m)) continue;
    if (m._geminiModelParts || m._responseItems || m._interactionSteps || m._thinkingBlocks) continue;
    let changed = false;
    const calls = m.tool_calls.map((tc) => {
      const next = shrinkToolArguments(tc.function.arguments);
      if (next === null) return tc;
      changed = true;
      return { ...tc, function: { ...tc.function, arguments: next } };
    });
    if (changed) replace(i, { ...m, tool_calls: calls });
  }

  if (!edits.size) return dropped;
  // A future context-dependent projection could break the additive contract.
  // Leave optional edits unapplied on disagreement: request preflight can
  // report an overflow without irreversibly dropping unrelated history.
  const candidate = history.map(m => edits.get(m) ?? m);
  if (measure(project(candidate)) !== total) return dropped;
  for (const [original, next] of edits) {
    if ("tool_calls" in original && "tool_calls" in next) original.tool_calls = next.tool_calls;
    else original.content = next.content;
  }
  return dropped + edits.size;
}
