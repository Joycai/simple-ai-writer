/**
 * `transcript.md` — 一个 agent 的对话记录，**只追加，永不改写**。
 *
 * 这是不变量一：transcript 是资产，wire history 是缓存。压缩可以折叠 wire
 * history、`session.json` 可以损坏、模型可以换，这个文件都不受影响；反过来，
 * 它读不出来就没有任何东西能补回作者写下的字。
 *
 * 格式（设计与理由见 docs/feature/roleplay/02-design.md §3）：
 *
 *   <!-- roleplay-transcript v1 agent=rp-… -->
 *
 *   ## [1] 我 · 林 · 2026-08-20 14:03 <!-- roleplay-turn=author -->
 *
 *   *推开门，屋里没有点灯。*
 *   「你还在等？」
 *
 *   ## [2] 沈砚 · 2026-08-20 14:03 <!-- roleplay-turn=agent -->
 *
 *   「等谁不重要。」
 *
 * 作者手改这个文件是**被允许的**，不是错误——所以解析永不抛异常，坏掉的块
 * 并入上一轮，全篇认不出就整篇当成一轮。宁可显示得难看，也不能让一次手误
 * 把整个面板打黑。
 */

import { appendFile, fileExists, readFile, writeFile } from "../fs/fileio";
import type { FacetStateChange, SceneTurn } from "./model";

/** 作者回合在标题里的固定标记。新记录优先按轮内标记判定身份。 */
const AUTHOR_TOKEN = "我";

const HEADING_RE = /^##\s*\[(\d+)\]\s*(.+?)\s*$/;
const STORED_TURN_RE = / <!-- roleplay-turn=(agent|author) -->$/;
const BODY_HEADING_RE = /^\\*##\s*\[\d+\]/;
const FACET_STATES_RE = / <!-- roleplay-facets=(\S+) -->$/;
const REPLY_TO_RE = / <!-- reply-to=(\d+) -->$/;
const INITIAL_FACETS_RE = /^<!-- roleplay-transcript v1 agent=\S+ initial-facets=(\S+) -->/;

function transcriptHeader(agentId: string, initialFacetStates?: readonly FacetStateChange[]): string {
  const facets = initialFacetStates?.length
    ? ` initial-facets=${encodeURIComponent(JSON.stringify(initialFacetStates))}` : "";
  return `<!-- roleplay-transcript v1 agent=${agentId}${facets} -->\n`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `2026-08-20 14:03`——本地时间，因为读它的是作者，不是机器。 */
export function formatStamp(at: number): string {
  const d = new Date(at * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseStamp(s: string): number | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

export function renderTurn(turn: SceneTurn): string {
  return renderTranscriptTurn(turn, false);
}

function renderTranscriptTurn(turn: SceneTurn, includeMetadata: boolean): string {
  // 角色轮没有名字时**省略名字字段**，绝不能兜底成 AUTHOR_TOKEN：`## [1] 我 · …`
  // 解析回来是一个作者轮，说话人就这样翻转了。只剩时间戳的标题解析回来 names
  // 为空 → 无名角色轮，round-trip 正确。（无名角色轮真实存在：整篇认不出标题
  // 的兜底轮就是一个，回退触发的整文件重写会把它固化下来。）
  const fields = turn.speaker === "author"
    ? [AUTHOR_TOKEN, ...(turn.speakerName ? [turn.speakerName] : []), formatStamp(turn.at)]
    : [...(turn.speakerName ? [turn.speakerName] : []), formatStamp(turn.at)];
  const states = includeMetadata && turn.speaker === "agent" && turn.facetStates?.length
    ? ` <!-- roleplay-facets=${encodeURIComponent(JSON.stringify(turn.facetStates))} -->` : "";
  const reply = includeMetadata && turn.speaker === "agent" && turn.replyTo !== undefined
    ? ` <!-- reply-to=${turn.replyTo} -->` : "";
  // Existing v1 files may have literal backslashes in old turns and escaped
  // headings in appended turns. The marker travels with each new turn.
  const marker = includeMetadata ? ` <!-- roleplay-turn=${turn.speaker} -->` : "";
  const text = turn.text.trim();
  const body = includeMetadata
    ? text.split(/\r?\n/).map((line) => BODY_HEADING_RE.test(line) ? `\\${line}` : line).join("\n")
    : text;
  return `\n## [${turn.index}] ${fields.join(" · ")}${marker}${reply}${states}\n\n${body}\n`;
}

function parseFacetStates(encoded: string | undefined): FacetStateChange[] {
  if (!encoded) return [];
  try {
    const value: unknown = JSON.parse(decodeURIComponent(encoded));
    if (!Array.isArray(value)) return [];
    return value.filter((row): row is FacetStateChange =>
      row && typeof row === "object" && typeof row.entity === "string" && typeof row.group === "string" &&
      (row.current === null || typeof row.current === "string") &&
      (row.target === null || typeof row.target === "string") &&
      (row.target === null || row.current !== row.target));
  } catch {
    return [];
  }
}

export interface ParsedTranscript {
  turns: SceneTurn[];
  initialFacetStates?: FacetStateChange[];
  /**
   * 轮号缺失或重复，已按出现顺序重排。调用方（scene 工具）要把这件事如实
   * 告诉模型——它可能正拿着一个旧轮号来引用。
   */
  renumbered: boolean;
}

/**
 * 解析一份 transcript。永不抛。
 *
 * 认不出任何标题时返回单条记录承载全文，而不是空数组：空数组会让上层以为
 * 「这个 agent 没说过话」并渲染空态，而文件里明明有字。
 */
export function parseTranscript(md: string): ParsedTranscript {
  const initialFacetStates = parseFacetStates(md.match(INITIAL_FACETS_RE)?.[1]);
  const initial = initialFacetStates.length ? { initialFacetStates } : {};
  const body = md.replace(/^<!--[^>]*-->\s*/, "");
  const lines = body.split(/\r?\n/);

  const turns: SceneTurn[] = [];
  let current: {
    escaped: boolean;
    headIndex: number;
    replyTo?: number;
    speaker: "author" | "agent";
    name: string;
    at: number;
    buf: string[];
    facetStates: FacetStateChange[];
  } | null = null;
  let sawHeading = false;
  let renumbered = false;

  const flush = () => {
    if (!current) return;
    const text = current.buf.join("\n").trim();
    turns.push({
      index: turns.length + 1,
      speaker: current.speaker,
      speakerName: current.name,
      at: current.at,
      text,
      ...(current.replyTo !== undefined ? { replyTo: current.replyTo } : {}),
      ...(current.facetStates.length ? { facetStates: current.facetStates } : {}),
    });
    if (current.headIndex !== turns.length) renumbered = true;
    current = null;
  };

  for (const line of lines) {
    const m = line.match(HEADING_RE);
    if (!m) {
      if (current) {
        const unescape = current.escaped && line.startsWith("\\") && BODY_HEADING_RE.test(line);
        current.buf.push(unescape ? line.slice(1) : line);
      }
      // 标题之前的散文没有归属：并进第一轮之前是不可能的，所以丢弃。
      // 这只会发生在作者在文件开头写了备注，而那不是一轮对话。
      continue;
    }
    sawHeading = true;
    flush();
    const encoded = m[2].match(FACET_STATES_RE)?.[1];
    const heading = m[2].replace(FACET_STATES_RE, "");
    const replyTo = Number(heading.match(REPLY_TO_RE)?.[1]);
    const marked = heading.replace(REPLY_TO_RE, "");
    const speaker = marked.match(STORED_TURN_RE)?.[1];
    const label = marked.replace(STORED_TURN_RE, "");
    // Only the final timestamp and the explicit author prefix are structural.
    const lastDot = label.lastIndexOf("·");
    const stamp = parseStamp(label.slice(lastDot + 1).trim());
    const names = stamp === null ? label : lastDot < 0 ? "" : label.slice(0, lastDot).trimEnd();
    const authorPrefix = /^我(?:\s*·\s*|$)/;
    const isAuthor = speaker ? speaker === "author" : authorPrefix.test(names);
    current = {
      escaped: !!speaker,
      headIndex: Number(m[1]),
      ...(!isAuthor && turns[replyTo - 1]?.speaker === "author" ? { replyTo } : {}),
      speaker: isAuthor ? "author" : "agent",
      name: isAuthor ? names.replace(authorPrefix, "") : names,
      at: stamp ?? 0,
      buf: [],
      facetStates: isAuthor ? [] : parseFacetStates(encoded),
    };
  }
  flush();

  if (!sawHeading) {
    const text = body.trim();
    if (!text) return { turns: [], renumbered: false, ...initial };
    return {
      turns: [{ index: 1, speaker: "agent", speakerName: "", at: 0, text }],
      renumbered: true,
      ...initial,
    };
  }

  // A hand edit may have reassigned these indices to different questions.
  if (renumbered) for (const turn of turns) delete turn.replyTo;
  return { turns, renumbered, ...initial };
}

/** 读一份 transcript；文件不在就是「还没说过话」，不是错误。 */
export async function loadTranscript(path: string): Promise<ParsedTranscript> {
  try {
    if (!(await fileExists(path))) return { turns: [], renumbered: false };
    return parseTranscript(await readFile(path));
  } catch (e) {
    console.warn(`[roleplay] transcript unreadable at ${path}:`, e);
    return { turns: [], renumbered: false };
  }
}

/**
 * 追加一轮，返回分配到的轮号。
 *
 * 轮号由**调用方**从已加载的记录算出并传进来，而不是这里重读文件：一次
 * 发送要连写作者轮和角色轮，中间还夹着一次几十秒的模型调用，重读只会让
 * 两次读之间的手改变成一次轮号冲突。
 */
export async function appendTurn(path: string, agentId: string, turn: SceneTurn): Promise<void> {
  const rendered = renderTranscriptTurn(turn, true);
  if (!(await fileExists(path))) {
    await writeFile(path, transcriptHeader(agentId) + rendered);
    return;
  }
  await appendFile(path, rendered);
}

/** 一份 transcript 的完整正文：文件头 + 每一轮。 */
export function renderTranscript(
  agentId: string, turns: readonly SceneTurn[], initialFacetStates?: readonly FacetStateChange[],
): string {
  return transcriptHeader(agentId, initialFacetStates) + turns.map((turn) => renderTranscriptTurn(turn, true)).join("");
}

/**
 * 回退到某一轮：只保留轮号 **小于** `keepBefore` 的部分，返回新正文。
 *
 * 这是这个模块里唯一一个不追加而是重写的函数，所以它值得一句解释：只追加的
 * 那条纪律防的是**悄悄丢字**——模型跑飞、程序出错、并发写坏，作者不该为这些
 * 付出代价。而回退是作者自己按下去的、指名道姓要撤销哪一轮的动作，它和「丢字」
 * 是两回事。调用方仍然必须先 `backupFile`（和所有 L1 写工具一样），因为「作者
 * 按了」不等于「作者按对了」。
 */
export function truncateTurns(
  turns: readonly SceneTurn[], keepBefore: number,
): SceneTurn[] {
  return turns.filter((t) => t.index < keepBefore);
}

/** 按轮号闭区间切片，越界钳到有效范围。 */
export function sliceTurns(turns: SceneTurn[], from?: number, to?: number): SceneTurn[] {
  if (!turns.length) return [];
  const lo = Math.max(1, from ?? 1);
  const hi = Math.min(turns.length, to ?? turns.length);
  if (hi < lo) return [];
  return turns.slice(lo - 1, hi);
}

export interface SceneHit {
  turn: SceneTurn;
  /** 命中所在的那一行，供模型判断要不要展开读。 */
  line: string;
}

/** 逐轮朴素检索。不建索引——见 02-design §7.3。 */
export function searchTurns(turns: SceneTurn[], query: string, cap: number): SceneHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: SceneHit[] = [];
  for (const turn of turns) {
    if (!turn.text.toLowerCase().includes(q)) continue;
    const line = turn.text.split(/\r?\n/).find((l) => l.toLowerCase().includes(q)) ?? turn.text;
    hits.push({ turn, line: line.trim() });
    if (hits.length >= cap) break;
  }
  return hits;
}
