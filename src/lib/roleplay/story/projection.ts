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
  /** True when the caller's trailing `user` message is an actual conversation turn (not prelude). */
  hasOpenUserTurn?: boolean;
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
    } else {
      // Caller merges `out[0]` with any open trailing `user` message on `history`.
      out.push({ role: "user", content: text });
    }
    lastRole = "user";
  };

  for (const turn of visible) {
    const body = turn.text.trim();
    if (turn.kind === "dialogue" && turn.actorId === opts.actorId && turn.controlledBy === "author") {
      if (!body) continue;
      flushUser();
      if (lastRole === "user" && (out.length > 0 || opts.hasOpenUserTurn !== false)) {
        out.push({ role: "assistant", content: body });
        lastRole = "assistant";
      } else {
        // Fold into next user prefix rather than emitting leading/adjacent assistant.
        pendingUserLines.push(`【你刚才的接续动作与台词】\n${body}`);
      }
      continue;
    }

    if (turn.kind === "dialogue" && turn.actorId === opts.actorId && turn.controlledBy === "agent") {
      if (!body) continue;
      flushUser();
      if (lastRole === "user" && (out.length > 0 || opts.hasOpenUserTurn !== false)) {
        out.push({ role: "assistant", content: body });
        lastRole = "assistant";
      } else {
        pendingUserLines.push(`【你刚才说过的话】\n${body}`);
      }
      continue;
    }

    pendingUserLines.push(formatVisibleTurn(turn, opts.castMap));
  }

  const note = opts.directorNote?.trim() ? `【导演侧提示】${opts.directorNote.trim()}` : undefined;
  flushUser(note);

  // Ensure wire history always ends on a `user` turn when prompting the model to reply.
  if (out.length === 0 || out[out.length - 1].role !== "user") {
    out.push({ role: "user", content: "（轮到你作出反应。）" });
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

  // Trim excess leading self-agent turns only when more than 1 turn remains;
  // a lone self turn folds cleanly into `user` below instead of emptying replay.
  while (
    picked.length > 1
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
    const text = pending.join("\n\n").trim();
    pending = [];
    if (!text) return;
    if (lastRole === "user" && projected.length > 0 && projected[projected.length - 1].role === "user") {
      const prev = typeof projected[projected.length - 1].content === "string"
        ? projected[projected.length - 1].content
        : "";
      projected[projected.length - 1].content = prev ? `${prev}\n\n${text}` : text;
    } else {
      projected.push({ role: "user", content: text });
    }
    lastRole = "user";
  };

  for (const t of picked) {
    if (t.kind === "dialogue" && t.actorId === opts.actorId) {
      const body = t.text.trim();
      if (!body) continue;
      flushPending();
      if (lastRole === "user" && projected.length > 0) {
        projected.push({ role: "assistant", content: body });
        lastRole = "assistant";
      } else {
        pending.push(`【你刚才的言行】\n${body}`);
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
