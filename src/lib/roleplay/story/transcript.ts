/**
 * Multi-actor `transcript.md` serializer, fault-tolerant parser, and
 * turn-indexed presence span derivation for Story Mode.
 */

import { appendFile, fileExists, makeDir, readFile, writeFile } from "../../fs/fileio";
import { dirName } from "../../paths";
import type { FacetStateChange } from "../model";
import { formatStamp } from "../transcript";
import type { StoryTurn, TurnVisibility } from "./model";

const HEADER_PREFIX = "<!-- roleplay-story-transcript v1";
const HEADING_RE = /^##\s*\[(\d+)\]\s*(.+?)\s*$/;
const META_COMMENT_RE = /<!--\s*([^>]*?)\s*-->/g;

function parseStamp(s: string): number | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function parseFacetStates(encoded: string | undefined): FacetStateChange[] {
  if (!encoded) return [];
  try {
    const value: unknown = JSON.parse(decodeURIComponent(encoded));
    if (!Array.isArray(value)) return [];
    return value.filter((row): row is FacetStateChange =>
      row && typeof row === "object" && typeof row.entity === "string" && typeof row.group === "string"
      && (row.current === null || typeof row.current === "string")
      && (row.target === null || typeof row.target === "string")
      && (row.target === null || row.current !== row.target));
  } catch {
    return [];
  }
}

function renderMetadata(turn: StoryTurn): string {
  const tags: string[] = [
    `kind=${turn.kind}`,
    `by=${turn.controlledBy}`,
  ];
  const actor = turn.actorId ?? turn.systemEvent?.actorId;
  if (actor) tags.push(`actor=${actor}`);
  if (turn.targetActorIds?.length) tags.push(`to=${turn.targetActorIds.join(",")}`);
  if (turn.visibility !== "public") {
    tags.push(`vis=${turn.visibility.only.length ? turn.visibility.only.join(",") : "none"}`);
  }
  if (turn.systemEvent) tags.push(`event=${turn.systemEvent.type}`);
  if (turn.replyTo !== undefined) tags.push(`reply-to=${turn.replyTo}`);
  const out = [`<!-- ${tags.join(" ")} -->`];
  if (turn.facetStates?.length) {
    out.push(`<!-- roleplay-facets=${encodeURIComponent(JSON.stringify(turn.facetStates))} -->`);
  }
  return out.join(" ");
}

function parseMetadata(comments: string[]): {
  kind: StoryTurn["kind"];
  controlledBy: StoryTurn["controlledBy"];
  actorId: string | null;
  targetActorIds?: string[];
  visibility: TurnVisibility;
  systemEvent?: StoryTurn["systemEvent"];
  replyTo?: number;
  facetStates?: FacetStateChange[];
} {
  let kind: StoryTurn["kind"] = "dialogue";
  let controlledBy: StoryTurn["controlledBy"] = "author";
  let actorId: string | null = null;
  let targetActorIds: string[] | undefined;
  let visibility: TurnVisibility = "public";
  let systemEventType: "enter" | "leave" | "beat" | undefined;
  let replyTo: number | undefined;
  let facetStates: FacetStateChange[] | undefined;

  for (const body of comments) {
    for (const token of body.trim().split(/\s+/)) {
      const eq = token.indexOf("=");
      if (eq < 0) continue;
      const k = token.slice(0, eq);
      const v = token.slice(eq + 1);
      if (k === "kind" && (v === "director" || v === "dialogue" || v === "system")) kind = v;
      else if (k === "by" && (v === "agent" || v === "author")) controlledBy = v;
      else if (k === "actor" && v) actorId = v;
      else if (k === "to" && v) {
        const list = v.split(",").map((x) => x.trim()).filter(Boolean);
        if (list.length) targetActorIds = list;
      } else if (k === "vis" && v !== "public") {
        if (v === "none" || v === "") {
          visibility = { only: [] };
        } else {
          const list = v.split(",").map((x) => x.trim()).filter(Boolean);
          visibility = { only: list };
        }
      } else if (k === "event" && (v === "enter" || v === "leave" || v === "beat")) {
        systemEventType = v;
      } else if (k === "reply-to") {
        const n = Number(v);
        if (Number.isInteger(n) && n > 0) replyTo = n;
      } else if (k === "roleplay-facets") {
        const parsed = parseFacetStates(v);
        if (parsed.length) facetStates = parsed;
      }
    }
  }

  return {
    kind,
    controlledBy,
    actorId,
    targetActorIds,
    visibility,
    ...(systemEventType
      ? { systemEvent: { type: systemEventType, ...(actorId ? { actorId } : {}) } }
      : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(facetStates?.length ? { facetStates } : {}),
  };
}

function sanitizeHeadingName(name: string): string {
  return name.replace(/[\r\n]+/g, " ").replace(/<!--|-->/g, "").trim();
}

function escapeBodyLine(line: string): string {
  return HEADING_RE.test(line) || /^<!--\s*roleplay-story-transcript/.test(line)
    ? ` ${line}`
    : line;
}

function headingLabel(turn: StoryTurn): string {
  const safeName = sanitizeHeadingName(turn.actorName);
  if (turn.kind === "system") {
    const label = turn.systemEvent?.type === "enter"
      ? "系统 · 入场"
      : turn.systemEvent?.type === "leave"
        ? "系统 · 离场"
        : "系统 · 场记";
    return safeName ? `${label} · ${safeName}` : label;
  }
  if (turn.kind === "director") {
    return turn.visibility === "public" ? "导演" : "导演 · 私密提示";
  }
  return safeName || "角色";
}

export function renderStoryTurn(turn: StoryTurn): string {
  const fields = [headingLabel(turn), formatStamp(turn.at)];
  const escapedBody = turn.text.trim().split(/\r?\n/).map(escapeBodyLine).join("\n");
  return `\n## [${turn.index}] ${fields.join(" · ")} ${renderMetadata(turn)}\n\n${escapedBody}\n`;
}

export function renderStoryTranscript(
  storyId: string,
  sceneId: string,
  turns: readonly StoryTurn[],
): string {
  const header = `${HEADER_PREFIX} story=${storyId} scene=${sceneId} -->\n`;
  return header + turns.map(renderStoryTurn).join("");
}

interface ParsedStoryTranscript {
  turns: StoryTurn[];
  renumbered: boolean;
}

export function parseStoryTranscript(md: string): ParsedStoryTranscript {
  const body = md.replace(/^<!--\s*roleplay-story-transcript[^>]*-->\s*/, "");
  const lines = body.split(/\r?\n/);
  const turns: StoryTurn[] = [];
  let sawHeading = false;
  let renumbered = false;

  let current: {
    headIndex: number;
    actorName: string;
    at: number;
    meta: ReturnType<typeof parseMetadata>;
    buf: string[];
  } | null = null;

  const flush = () => {
    if (!current) return;
    const index = turns.length + 1;
    if (current.headIndex !== index) renumbered = true;
    turns.push({
      index,
      kind: current.meta.kind,
      actorId: current.meta.actorId,
      actorName: current.actorName,
      controlledBy: current.meta.controlledBy,
      visibility: current.meta.visibility,
      ...(current.meta.targetActorIds ? { targetActorIds: current.meta.targetActorIds } : {}),
      ...(current.meta.systemEvent ? { systemEvent: current.meta.systemEvent } : {}),
      at: current.at,
      text: current.buf.join("\n").trim(),
      ...(current.meta.replyTo !== undefined ? { replyTo: current.meta.replyTo } : {}),
      ...(current.meta.facetStates ? { facetStates: current.meta.facetStates } : {}),
    });
    current = null;
  };

  const TRAILING_STAMP_RE = /\s*·\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*$/;
  const SYSTEM_PREFIX_RE = /^系统\s*·\s*(?:入场|离场|场记)(?:\s*·\s*)?/;
  const SERIALIZED_HEADING_RE = /^##\s*\[(\d+)\]\s+.*<!--\s*kind=(?:dialogue|director|system)\b[^>]*-->/;
  const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;
  let activeFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    if (SERIALIZED_HEADING_RE.test(line)) {
      activeFence = null;
    } else if (!activeFence) {
      const open = line.match(OPEN_FENCE_RE);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        activeFence = { char: open[1][0], len: open[1].length };
        if (current) current.buf.push(line);
        continue;
      }
    } else {
      const close = line.match(CLOSE_FENCE_RE);
      if (close && close[1][0] === activeFence.char && close[1].length >= activeFence.len) {
        activeFence = null;
      }
      if (current) current.buf.push(line);
      continue;
    }
    const m = activeFence ? null : line.match(HEADING_RE);
    if (!m) {
      if (current) current.buf.push(line);
      continue;
    }
    sawHeading = true;
    flush();

    const comments: string[] = [];
    const stripped = m[2].replace(META_COMMENT_RE, (_, inner: string) => {
      comments.push(inner);
      return "";
    }).trim();

    const meta = parseMetadata(comments);
    const stampMatch = stripped.match(TRAILING_STAMP_RE);
    const stamp = stampMatch ? parseStamp(stampMatch[1]) : null;
    const headWithoutStamp = stamp !== null && stampMatch
      ? stripped.slice(0, stampMatch.index).trim()
      : stripped;

    let actorName = "";
    if (meta.kind === "dialogue") {
      actorName = headWithoutStamp;
    } else if (meta.kind === "system") {
      actorName = headWithoutStamp.replace(SYSTEM_PREFIX_RE, "").trim();
    } else if (meta.kind === "director") {
      actorName = "导演";
    }

    current = {
      headIndex: Number(m[1]),
      actorName,
      at: stamp ?? 0,
      meta,
      buf: [],
    };
  }
  flush();

  if (!sawHeading) {
    const text = body.trim();
    if (!text) return { turns: [], renumbered: false };
    return {
      turns: [{
        index: 1,
        kind: "director",
        actorId: null,
        actorName: "导演",
        controlledBy: "author",
        visibility: "public",
        at: 0,
        text,
      }],
      renumbered: true,
    };
  }

  if (renumbered) {
    for (const t of turns) delete t.replyTo;
  }
  return { turns, renumbered };
}

export async function loadStoryTranscript(path: string): Promise<ParsedStoryTranscript> {
  try {
    if (!(await fileExists(path))) return { turns: [], renumbered: false };
    return parseStoryTranscript(await readFile(path));
  } catch (e) {
    console.warn(`[roleplay/story] transcript unreadable at ${path}:`, e);
    return { turns: [], renumbered: false };
  }
}

export async function appendStoryTurn(
  path: string,
  storyId: string,
  sceneId: string,
  turn: StoryTurn,
): Promise<void> {
  const rendered = renderStoryTurn(turn);
  if (!(await fileExists(path))) {
    await makeDir(dirName(path));
    await writeFile(path, `${HEADER_PREFIX} story=${storyId} scene=${sceneId} -->\n${rendered}`);
    return;
  }
  await appendFile(path, rendered);
}

export function truncateStoryTurns(turns: readonly StoryTurn[], keepBefore: number): StoryTurn[] {
  return turns.filter((t) => t.index < keepBefore);
}

// ─── Presence Spans & Visibility ─────────────────────────────────────────────

export interface PresenceSpan {
  fromTurn: number;
  toTurn: number; // exclusive bound; Infinity while still present
}

export function derivePresenceSpans(
  initialCastIds: readonly string[],
  turns: readonly StoryTurn[],
): Map<string, PresenceSpan[]> {
  const spans = new Map<string, PresenceSpan[]>();
  const ensure = (id: string) => {
    let list = spans.get(id);
    if (!list) {
      list = [];
      spans.set(id, list);
    }
    return list;
  };

  for (const id of new Set(initialCastIds)) {
    ensure(id).push({ fromTurn: 1, toTurn: Infinity });
  }

  for (const turn of turns) {
    if (turn.kind !== "system" || !turn.systemEvent) continue;
    const actorId = turn.systemEvent.actorId ?? turn.actorId;
    if (!actorId) continue;

    if (turn.systemEvent.type === "enter") {
      const list = ensure(actorId);
      const last = list[list.length - 1];
      if (!last || Number.isFinite(last.toTurn)) {
        list.push({ fromTurn: turn.index, toTurn: Infinity });
      }
    } else if (turn.systemEvent.type === "leave") {
      const list = ensure(actorId);
      const last = list[list.length - 1];
      if (last && !Number.isFinite(last.toTurn)) {
        // Leave event itself is still visible to the leaving actor at `turn.index`.
        last.toTurn = turn.index + 1;
      }
    }
  }

  return spans;
}

export function isActorPresentAt(
  spans: ReadonlyMap<string, readonly PresenceSpan[]>,
  actorId: string,
  turnIndex: number,
): boolean {
  const list = spans.get(actorId);
  if (!list) return false;
  return list.some((s) => turnIndex >= s.fromTurn && turnIndex < s.toTurn);
}

export function currentPresentCastIds(
  initialCastIds: readonly string[],
  turns: readonly StoryTurn[],
): string[] {
  const spans = derivePresenceSpans(initialCastIds, turns);
  const probe = (turns[turns.length - 1]?.index ?? 0) + 1;
  const present: string[] = [];
  for (const [id, list] of spans.entries()) {
    if (list.some((s) => probe >= s.fromTurn && probe < s.toTurn)) present.push(id);
  }
  return present;
}

export function isTurnVisibleToActor(
  turn: StoryTurn,
  actorId: string,
  spans: ReadonlyMap<string, readonly PresenceSpan[]>,
): boolean {
  if (!isActorPresentAt(spans, actorId, turn.index)) return false;
  if (turn.kind === "dialogue" && turn.actorId === actorId) return true;
  if (turn.visibility === "public") return true;
  return turn.visibility.only.includes(actorId);
}
