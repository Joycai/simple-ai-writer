/**
 * One-to-many perspective projection from authoritative scene `transcript.md`
 * into an individual actor's private wire history (`sessions/<castId>.json`).
 *
 * Guarantees:
 * 1. Actors only receive turns occurring while they were present AND allowed by `visibility`.
 * 2. Consecutive non-self turns collapse into a single `user` delta message.
 * 3. Player-taken-over self turns (`controlledBy === "author"`) preserve strict alternating
 *    `user` / `assistant` polarity across all protocol families.
 * 4. When session cache is missing/corrupt, `selectStoryReplayTurns` rebuilds cleanly from
 *    `transcript.md` under `RESTORE_REPLAY_CHAR_CAP`.
 */

import type { StreamMessage } from "../../ai/types";
import { RESTORE_REPLAY_CHAR_CAP } from "../model";
import type { StoryCastMember, StoryTurn } from "./model";
import { isTurnVisibleToActor, type PresenceSpan } from "./transcript";

interface ProjectionDeltaResult {
  messages: StreamMessage[];
  syncedUpTo: number;
  matchText: string;
}

function formatVisibleTurn(
  turn: StoryTurn,
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>,
): string {
  const body = turn.text.trim();
  if (turn.kind === "director") {
    const tag = turn.visibility === "public" ? "【导演・场面】" : "【导演・仅你可见】";
    return `${tag}\n${body}`;
  }
  if (turn.kind === "system") {
    return `【场景动态】${body}`;
  }
  const speaker = turn.actorName || (turn.actorId ? castMap.get(turn.actorId)?.name : undefined) || "角色";
  const targets = (turn.targetActorIds ?? [])
    .map((id) => castMap.get(id)?.name ?? id)
    .filter(Boolean);
  const header = targets.length ? `【${speaker} → ${targets.join("、")}】` : `【${speaker}】`;
  return `${header}\n${body}`;
}

export function projectDeltaForActor(opts: {
  turns: readonly StoryTurn[];
  lastSyncedTurnIndex: number;
  actorId: string;
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>;
  presenceSpans: ReadonlyMap<string, readonly PresenceSpan[]>;
  previousRole: "user" | "assistant";
  directorNote?: string;
}): ProjectionDeltaResult {
  const visible = opts.turns.filter(
    (t) => t.index > opts.lastSyncedTurnIndex && isTurnVisibleToActor(t, opts.actorId, opts.presenceSpans),
  );
  const syncedUpTo = opts.turns.length
    ? opts.turns[opts.turns.length - 1].index
    : opts.lastSyncedTurnIndex;

  const out: StreamMessage[] = [];
  const pendingUserLines: string[] = [];
  let lastRole: "user" | "assistant" = opts.previousRole;

  const flushUser = (extraLine?: string) => {
    const lines = extraLine ? [...pendingUserLines, extraLine] : [...pendingUserLines];
    pendingUserLines.length = 0;
    const text = lines.join("\n\n").trim();
    if (!text) return;

    if (lastRole === "user" && out.length > 0 && out[out.length - 1].role === "user") {
      // Avoid consecutive `user` messages by appending cleanly to the previous user delta.
      const prev = typeof out[out.length - 1].content === "string" ? out[out.length - 1].content : "";
      out[out.length - 1].content = prev ? `${prev}\n\n${text}` : text;
    } else if (lastRole === "user") {
      // Caller's existing history ends with `user`: emit combined text, caller merges or folds if needed.
      out.push({ role: "user", content: text });
    } else {
      out.push({ role: "user", content: text });
    }
    lastRole = "user";
  };

  for (const turn of visible) {
    const isTakenOverSelf =
      turn.kind === "dialogue" && turn.actorId === opts.actorId && turn.controlledBy === "author";
    if (isTakenOverSelf) {
      flushUser();
      if (lastRole === "user") {
        out.push({ role: "assistant", content: turn.text.trim() });
        lastRole = "assistant";
      } else {
        // Adjacent assistant would violate Anthropic/Gemini polarity -> fold into next user prefix.
        pendingUserLines.push(`【你刚才的接续动作与台词】\n${turn.text.trim()}`);
      }
      continue;
    }

    if (turn.kind === "dialogue" && turn.actorId === opts.actorId && turn.controlledBy === "agent") {
      // Agent's own prior AI turns already live in its wire history unless replaying from scratch.
      flushUser();
      if (lastRole === "user") {
        out.push({ role: "assistant", content: turn.text.trim() });
        lastRole = "assistant";
      } else {
        pendingUserLines.push(`【你刚才说过的话】\n${turn.text.trim()}`);
      }
      continue;
    }

    pendingUserLines.push(formatVisibleTurn(turn, opts.castMap));
  }

  const note = opts.directorNote?.trim() ? `【导演侧提示】${opts.directorNote.trim()}` : undefined;
  flushUser(note);

  // Ensure wire history always ends on a `user` turn when prompting the model to reply.
  if (out.length === 0 || out[out.length - 1].role !== "user") {
    const fallbackPrompt = note ?? "（轮到你作出反应。）";
    if (lastRole === "user" && out.length === 0 && opts.previousRole === "user") {
      out.push({ role: "user", content: fallbackPrompt });
    } else {
      out.push({ role: "user", content: fallbackPrompt });
    }
  }

  const matchText = visible.map((t) => t.text).concat(opts.directorNote ?? "").filter(Boolean).join("\n");
  return { messages: out, syncedUpTo, matchText };
}

export function selectStoryReplayTurns(opts: {
  turns: readonly StoryTurn[];
  actorId: string;
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>;
  presenceSpans: ReadonlyMap<string, readonly PresenceSpan[]>;
  charCap?: number;
}): { messages: StreamMessage[]; syncedUpTo: number } {
  const cap = opts.charCap ?? RESTORE_REPLAY_CHAR_CAP;
  const visible = opts.turns.filter((t) => isTurnVisibleToActor(t, opts.actorId, opts.presenceSpans));
  if (!visible.length) {
    return {
      messages: [],
      syncedUpTo: opts.turns[opts.turns.length - 1]?.index ?? 0,
    };
  }

  const picked: StoryTurn[] = [];
  let used = 0;
  for (let i = visible.length - 1; i >= 0; i--) {
    const t = visible[i];
    if (used + t.text.length > cap && picked.length) break;
    picked.unshift(t);
    used += t.text.length;
  }

  // Ensure replay slice starts on an external/non-self-agent turn so `[3]/[4]` maintains clean polarity.
  while (
    picked.length
    && picked[0].kind === "dialogue"
    && picked[0].actorId === opts.actorId
    && picked[0].controlledBy === "agent"
  ) {
    picked.shift();
  }

  if (!picked.length) {
    return {
      messages: [],
      syncedUpTo: opts.turns[opts.turns.length - 1]?.index ?? 0,
    };
  }

  const projected: StreamMessage[] = [];
  let pending: string[] = [];
  let lastRole: "user" | "assistant" = "user"; // Preceding prelude blocks are `user`.

  const flushPending = () => {
    if (!pending.length) return;
    projected.push({ role: "user", content: pending.join("\n\n") });
    pending = [];
    lastRole = "user";
  };

  for (const t of picked) {
    if (t.kind === "dialogue" && t.actorId === opts.actorId) {
      flushPending();
      if (lastRole === "user" && projected.length > 0) {
        projected.push({ role: "assistant", content: t.text.trim() });
        lastRole = "assistant";
      } else {
        pending.push(`【你刚才的言行】\n${t.text.trim()}`);
      }
    } else {
      pending.push(formatVisibleTurn(t, opts.castMap));
    }
  }
  flushPending();

  return {
    messages: projected,
    syncedUpTo: opts.turns[opts.turns.length - 1]?.index ?? 0,
  };
}
