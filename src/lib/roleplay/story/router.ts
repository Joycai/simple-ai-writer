/**
 * Addressee tag protocol parsing (`[@角色名]`), streaming tail guard against flicker,
 * `@` author mention extraction, and fallback actor routing.
 */

import { runStructuredTask } from "../../agent/structured";
import { pickConnOptions, type ConnOptions } from "../../ai/conn";
import type { ToolDefinition } from "../../ai/types";
import type { StoryCastMember, StoryTurn } from "./model";

interface ActorCandidate {
  id: string;
  name: string;
  aliases?: readonly string[];
}

interface ParsedAddresseeResult {
  cleanText: string;
  targetActorIds: string[];
  explicitPause: boolean;
}

const TAIL_TAG_LINE_RE = /^\s*[\[【]([^\]】]+)[\]】]\s*$/;
const PARTIAL_TAG_START_RE = /^[\[【]/;
const PARTIAL_TAG_MAX_CHARS = 40;
const PAUSE_TOKENS = new Set(["停顿", "暂停", "pause", "yield", "none"]);

function resolveActorToken(
  token: string,
  presentActors: readonly ActorCandidate[],
  speakerId: string,
): string | null {
  const cleaned = token.replace(/^[@＠]+/, "").trim().toLowerCase();
  if (!cleaned) return null;
  for (const actor of presentActors) {
    if (actor.id === speakerId) continue;
    if (actor.name.trim().toLowerCase() === cleaned) return actor.id;
    if (actor.aliases?.some((a) => a.trim().toLowerCase() === cleaned)) return actor.id;
  }
  return null;
}

/**
 * Inspect the final non-empty line for `[@Name]` / `[@A, @B]` / `[@停顿]`.
 * Unknown names leave the text untouched so genuine literary bracketed notes are preserved.
 */
export function parseAddresseeTag(
  rawText: string,
  presentActors: readonly ActorCandidate[],
  speakerId: string,
): ParsedAddresseeResult {
  const trimmed = rawText.trimEnd();
  if (!trimmed) return { cleanText: "", targetActorIds: [], explicitPause: false };

  const lines = trimmed.split(/\r?\n/);
  const lastLine = lines[lines.length - 1] ?? "";
  const match = lastLine.match(TAIL_TAG_LINE_RE);
  if (!match) {
    return { cleanText: trimmed, targetActorIds: [], explicitPause: false };
  }

  const inner = match[1].trim();
  if (!inner.includes("@") && !inner.includes("＠")) {
    return { cleanText: trimmed, targetActorIds: [], explicitPause: false };
  }

  const tokens = inner
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("@") || s.startsWith("＠"));

  if (!tokens.length) {
    return { cleanText: trimmed, targetActorIds: [], explicitPause: false };
  }

  const cleanBody = lines.slice(0, -1).join("\n").trimEnd();
  if (tokens.some((tok) => PAUSE_TOKENS.has(tok.replace(/^[@＠]+/, "").trim().toLowerCase()))) {
    return { cleanText: cleanBody, targetActorIds: [], explicitPause: true };
  }

  const resolved: string[] = [];
  for (const tok of tokens) {
    const id = resolveActorToken(tok, presentActors, speakerId);
    if (id && !resolved.includes(id)) resolved.push(id);
  }

  if (!resolved.length) {
    return { cleanText: trimmed, targetActorIds: [], explicitPause: false };
  }
  return { cleanText: cleanBody, targetActorIds: resolved, explicitPause: false };
}

/**
 * Holds back an incomplete trailing `[...` / `【...` line up to 40 chars during streaming
 * so raw addressee protocol tags never flicker before the author.
 */
export class StreamTailGuard {
  feed(accumulatedText: string): string {
    const idx = Math.max(accumulatedText.lastIndexOf("\n"), -1);
    const tail = accumulatedText.slice(idx + 1).trimStart();
    if (
      tail.length > 0
      && tail.length <= PARTIAL_TAG_MAX_CHARS
      && PARTIAL_TAG_START_RE.test(tail)
      && !tail.includes("]")
      && !tail.includes("】")
    ) {
      return idx >= 0 ? accumulatedText.slice(0, idx) : "";
    }
    const completeMatch = tail.match(TAIL_TAG_LINE_RE);
    if (completeMatch && (completeMatch[1].includes("@") || completeMatch[1].includes("＠"))) {
      return idx >= 0 ? accumulatedText.slice(0, idx).trimEnd() : "";
    }
    return accumulatedText;
  }

  flush(finalText: string): string {
    return finalText.trim();
  }
}

/**
 * Extract explicit `@Name` mentions from author input in order of appearance.
 */
export function parseAuthorMentions(
  text: string,
  presentActors: readonly Pick<StoryCastMember, "id" | "name">[],
): string[] {
  const ordered = [...presentActors].sort((a, b) => b.name.length - a.name.length);
  const hits: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@" && text[i] !== "＠") continue;
    const slice = text.slice(i + 1).toLowerCase();
    for (const actor of ordered) {
      const name = actor.name.trim().toLowerCase();
      if (!name) continue;
      if (slice.startsWith(name)) {
        if (!hits.includes(actor.id)) hits.push(actor.id);
        break;
      }
    }
  }
  return hits;
}

const DIRECTOR_ROUTE_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "pick_next_speaker",
    description: "Choose the next character to respond in this scene, or null to pause.",
    parameters: {
      type: "object",
      properties: {
        nextActorId: {
          type: ["string", "null"],
          description: "The cast id of the next character to speak, or null if the beat should pause.",
        },
      },
      required: ["nextActorId"],
    },
  },
};

export async function pickFallbackActor(opts: {
  fallbackMode: "pause" | "heuristic" | "director";
  turns: readonly StoryTurn[];
  presentAi: readonly Pick<StoryCastMember, "id" | "name">[];
  lastSpeakerId: string | null;
  routerConn?: ConnOptions;
  signal?: AbortSignal;
}): Promise<string | null> {
  if (opts.fallbackMode === "pause" || !opts.presentAi.length) return null;

  const heuristicPick = (): string | null => {
    const lastTurn = opts.turns[opts.turns.length - 1];
    const pool = opts.presentAi.filter((m) => m.id !== opts.lastSpeakerId);
    const candidates = pool.length ? pool : opts.presentAi;

    // 1. Name mentioned in last turn text.
    if (lastTurn?.text) {
      const text = lastTurn.text.toLowerCase();
      const mentioned = candidates.find((m) => text.includes(m.name.toLowerCase()));
      if (mentioned) return mentioned.id;
    }

    // 2. Least recently spoken present AI actor.
    const lastIndexByActor = new Map<string, number>();
    for (const m of candidates) lastIndexByActor.set(m.id, -1);
    for (const t of opts.turns) {
      if (t.kind === "dialogue" && t.actorId && lastIndexByActor.has(t.actorId)) {
        lastIndexByActor.set(t.actorId, t.index);
      }
    }
    return [...candidates].sort(
      (a, b) => (lastIndexByActor.get(a.id) ?? -1) - (lastIndexByActor.get(b.id) ?? -1),
    )[0]?.id ?? null;
  };

  if (opts.fallbackMode === "director" && opts.routerConn) {
    try {
      const recent = opts.turns.slice(-6).map((t) => `[${t.actorName || t.kind}] ${t.text}`).join("\n");
      const roster = opts.presentAi.map((m) => `${m.id}: ${m.name}`).join("\n");
      const raw = await runStructuredTask({
        ...pickConnOptions(opts.routerConn),
        systemPrompt: "You coordinate speaking order in a multi-character dramatic scene.",
        toolInstruction: "Call pick_next_speaker once with one of the candidate cast ids or null.",
        jsonInstruction: 'Respond with ONLY JSON: {"nextActorId": string | null}.',
        outputTool: DIRECTOR_ROUTE_TOOL,
        userContent: `Candidates:\n${roster}\n\nRecent turns:\n${recent}`,
        signal: opts.signal,
      });
      const parsed = JSON.parse(raw) as { nextActorId?: string | null };
      if (parsed.nextActorId === null) return null;
      if (typeof parsed.nextActorId === "string" && opts.presentAi.some((m) => m.id === parsed.nextActorId)) {
        return parsed.nextActorId;
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      return heuristicPick();
    }
  }

  return heuristicPick();
}
