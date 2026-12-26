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
  if (turn.actorId) tags.push(`actor=${turn.actorId}`);
  if (turn.targetActorIds?.length) tags.push(`to=${turn.targetActorIds.join(",")}`);
  if (turn.visibility !== "public" && turn.visibility.only.length) {
    tags.push(`vis=${turn.visibility.only.join(",")}`);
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
      } else if (k === "vis" && v && v !== "public") {
        const list = v.split(",").map((x) => x.trim()).filter(Boolean);
        if (list.length) visibility = { only: list };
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

function headingLabel(turn: StoryTurn): string {
  if (turn.kind === "system") {
    const label = turn.systemEvent?.type === "enter"
      ? "系统 · 入场"
      : turn.systemEvent?.type === "leave"
        ? "系统 · 离场"
        : "系统 · 场记";
    return turn.actorName ? `${label} · ${turn.actorName}` : label;
  }
  if (turn.kind === "director") {
    return turn.visibility === "public" ? "导演" : "导演 · 私密提示";
  }
  return turn.actorName || "角色";
}

export function renderStoryTurn(turn: StoryTurn): string {
  const fields = [headingLabel(turn), formatStamp(turn.at)];
  return `\n## [${turn.index}] ${fields.join(" · ")} ${renderMetadata(turn)}\n\n${turn.text.trim()}\n`;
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

  for (const line of lines) {
    const m = line.match(HEADING_RE);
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
    const fields = stripped.split("·").map((f) => f.trim()).filter(Boolean);
    const stamp = fields.length ? parseStamp(fields[fields.length - 1]) : null;
    const headParts = stamp === null ? fields : fields.slice(0, -1);

    let actorName = "";
    if (meta.kind === "dialogue") {
      actorName = headParts[0] ?? "";
    } else if (meta.kind === "system" && headParts.length > 2) {
      actorName = headParts.slice(2).join(" · ");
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

  for (const id of initialCastIds) {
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
  if (turn.visibility === "public") return true;
  return turn.visibility.only.includes(actorId);
}
