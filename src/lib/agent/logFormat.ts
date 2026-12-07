/**
 * Display formatting for execution-log tool steps.
 *
 * The runtime records a tool call's arguments and result close to raw, because
 * they also serve diagnosis. Rendered verbatim in the log that reads as noise:
 * a row becomes `读取文件 · {"path": "C:\\Users\\…\\MyDocument\\chara…` followed
 * by a wall of file content, and the eye can't find the one thing that matters —
 * *which* file, and *how much* came back.
 *
 * So the log formats at render time: the argument collapses to the identifying
 * value (a filename, an entity, a query), the result collapses to a single
 * short line. Nothing is lost — the row expands to the kept detail
 * (`formatToolArgsDetail` / the raw result summary), bounded by the caps below.
 */

import { baseName } from "../paths";
import type { ToolStep } from "./events";

/**
 * How much of a call the runtime keeps for the expanded row. Defined here, next
 * to the code that renders them, so the log can tell an at-the-cap value from a
 * complete one and say so instead of implying the tool returned that much.
 */
export const TOOL_ARGS_DETAIL_CHARS = 400;
export const TOOL_RESULT_DETAIL_CHARS = 600;

/** Keys whose value identifies *what* a call acted on, in preference order. */
const IDENTITY_KEYS = [
  "path", "file", "filePath", "dirPath",
  "name", "entity", "title", "presentation_id", "query", "keyword", "category",
];

/** Keys that are worth showing as a qualifier after the identity. */
const DETAIL_KEYS = ["facet", "group", "start_line", "limit", "count", "new_path", "dest_dir", "occurrence", "replace_all"];

const MAX_ARG_CHARS = 44;
const MAX_RESULT_CHARS = 38;

/** Last path segment, with the `.md` extension dropped — chapters read better. */
function basename(value: string): string {
  const seg = baseName(value) || value;
  return seg.replace(/\.md$/i, "");
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

/** Flatten a value to one short display string, or null if it carries nothing. */
function displayValue(key: string, value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? key : null;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.length ? `${value.length}` : null;
  if (typeof value !== "string") return null;
  const isPathish = /path$/i.test(key) || key === "file" || value.includes("/") || value.includes("\\");
  return isPathish ? basename(value) : value.replace(/\s+/g, " ").trim();
}

/**
 * Compact one-line rendering of a tool call's arguments.
 * `{"path":"…/MagicalGirlSapphire/writing/番外篇.md"}` → `番外篇`.
 * Returns "" when there is nothing worth showing (a no-argument call).
 */
export function formatToolArgs(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "{}") return "";

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Not JSON (or truncated mid-string) — show it as a plain clipped string.
    return clip(trimmed.replace(/\s+/g, " "), MAX_ARG_CHARS);
  }
  if (typeof parsed !== "object" || parsed === null) {
    return clip(String(parsed), MAX_ARG_CHARS);
  }

  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];

  for (const key of IDENTITY_KEYS) {
    if (!(key in obj)) continue;
    const shown = displayValue(key, obj[key]);
    if (shown) { parts.push(shown); break; }
  }
  for (const key of DETAIL_KEYS) {
    if (!(key in obj)) continue;
    const shown = displayValue(key, obj[key]);
    if (shown) { parts.push(shown); break; }
  }

  // Nothing recognised — fall back to the first value that renders.
  if (parts.length === 0) {
    for (const [key, value] of Object.entries(obj)) {
      const shown = displayValue(key, value);
      if (shown) { parts.push(shown); break; }
    }
  }

  return clip(parts.join(" · "), MAX_ARG_CHARS);
}

/**
 * The expanded view of a call's arguments: the same JSON, indented so a
 * multi-key call reads as a list instead of one long line. A summary truncated
 * mid-string no longer parses — it comes back verbatim rather than not at all.
 */
export function formatToolArgsDetail(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "{}") return "";
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

/**
 * Whether a detail block should wear the 已截断 badge.
 *
 * The runtime's flag wins — it was recorded at the slice site, the one place
 * that knows. Events persisted before the flags existed carry `undefined`, and
 * for those the length heuristic is the honest fallback: it mis-fires on
 * pretty-printed args and exactly-at-cap results, but it is all an old log has.
 */
export function detailTruncated(
  flag: boolean | undefined,
  body: string,
  cap?: number,
): boolean {
  if (flag !== undefined) return flag;
  return cap !== undefined && body.length >= cap;
}

/** Compact token count for log meta: 38400 → "38k", 3244 → "3.2k". */
export function formatTokenCount(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 100 || Number.isInteger(k) ? Math.round(k) : k.toFixed(1)}k`;
}

/**
 * Single-line result summary: newlines collapsed, clipped. Markdown headings
 * lose their `#` so a chapter's first line reads as a title, not as syntax.
 */
export function formatToolResult(raw: string | undefined): string {
  if (!raw) return "";
  const line = raw.replace(/\s+/g, " ").replace(/^#+\s*/, "").trim();
  return clip(line, MAX_RESULT_CHARS);
}

/** Compact wall-clock duration for trace headers: `< 60s` → `"4.2s"`, `>= 60s` → `"1m 24s"`. */
export function formatDurationShort(ms: number): string {
  const safeMs = Math.max(0, ms);
  const sec = safeMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${s}s`;
}

/** Format compact arguments with localized boolean qualifiers for display rows. */
export function formatToolArgsDisplay(raw: string, isZh: boolean): string {
  const compact = formatToolArgs(raw);
  if (!compact || !isZh) return compact;
  return compact.replace(/(^|\s·\s)replace_all$/g, "$1全部替换");
}

/**
 * Human-readable single-line step outcome for execution cards.
 * Keeps raw English tool output out of the Chinese main view while still
 * letting authors expand the detail drawer for full receipts.
 */
export function formatStepSummary(step: ToolStep, isZh: boolean): string {
  if (step.change) {
    if (step.change.action === "create") {
      return isZh ? `新增 ${step.change.afterChars} 字` : `Created (${step.change.afterChars} chars)`;
    }
    if (step.change.action === "delete") {
      return isZh ? "已删除" : "Deleted";
    }
    if (isZh && step.resultSummary) {
      const occ = /\(all (\d+) occurrences\)/i.exec(step.resultSummary);
      if (occ) return `替换 ${occ[1]} 处`;
    }
    return isZh ? "已修改" : "Updated";
  }

  const raw = step.resultSummary;
  if (!raw) return "";
  if (!isZh) return formatToolResult(raw);

  const allOcc = /^Replaced \d+ chars with \d+.*?\(all (\d+) occurrences\)/i.exec(raw);
  if (allOcc) return `替换 ${allOcc[1]} 处`;
  if (/^Replaced \d+ chars with \d+/i.test(raw)) return "已替换";
  if (/^(?:No|0) matches/i.test(raw)) return "无命中";
  const found = /^Found (\d+) match/i.exec(raw);
  if (found) return `命中 ${found[1]} 处`;
  const readLines = /^Read (\d+) lines/i.exec(raw);
  if (readLines) return `已读 ${readLines[1]} 行`;
  const wroteChars = /^Wrote (\d+) chars/i.exec(raw);
  if (wroteChars) return `写入 ${wroteChars[1]} 字`;

  return formatToolResult(raw);
}
