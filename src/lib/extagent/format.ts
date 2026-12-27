/**
 * Pure formatting and turn-projection helpers shared across all external
 * subagent drivers and UI pickers.
 */

import { appendAgentEventTo, type AgentEvent, type ToolStepStatus } from "../agent/events";
import { TOOL_ARGS_DETAIL_CHARS, TOOL_RESULT_DETAIL_CHARS } from "../agent/logFormat";
import type {
  ExternalConfigKind,
  ExternalControlSet,
  ExternalPermissionOption,
  ExternalQuotaGroup,
  ExternalTurnDelta,
} from "./types";

interface TurnProjection {
  text: string;
  log: AgentEvent[];
}

function truncate(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}

function formatTokenCount(n: number): string {
  const safe = Math.max(0, Math.round(n));
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    const rounded = m >= 10 || Math.abs(m - Math.round(m)) < 0.05
      ? String(Math.round(m))
      : m.toFixed(1);
    return `${rounded}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    const rounded = k >= 10 || Math.abs(k - Math.round(k)) < 0.05
      ? String(Math.round(k))
      : k.toFixed(1);
    return `${rounded}k`;
  }
  return String(safe);
}

export function formatExternalUsage(used: number, size: number): string {
  return `${formatTokenCount(used)} / ${formatTokenCount(size)}`;
}

export function lowestQuotaFraction(group: ExternalQuotaGroup | null | undefined): number | null {
  if (!group || group.buckets.length === 0) return null;
  let min = group.buckets[0].remainingFraction;
  for (let i = 1; i < group.buckets.length; i++) {
    if (group.buckets[i].remainingFraction < min) min = group.buckets[i].remainingFraction;
  }
  return min;
}

export function formatQuotaPercent(fraction: number): string {
  const clamped = Math.min(1, Math.max(0, fraction));
  return `${Math.round(clamped * 100)}%`;
}

export function formatQuotaReset(
  resetTime: string | null,
  isZh: boolean,
  now = Date.now(),
): string {
  if (!resetTime) return "";
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target)) return "";
  const diffMs = target - now;
  if (diffMs <= 0) return isZh ? "即将" : "soon";
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    if (hours === 0) return isZh ? `${days} 天` : `${days}d`;
    return isZh ? `${days} 天 ${hours} 小时` : `${days}d ${hours}h`;
  }
  if (hours > 0) {
    if (mins === 0) return isZh ? `${hours} 小时` : `${hours}h`;
    return isZh ? `${hours} 小时 ${mins} 分` : `${hours}h ${mins}m`;
  }
  return isZh ? `${Math.max(1, mins)} 分` : `${Math.max(1, mins)}m`;
}

export function patchControlSetValue(
  controls: ExternalControlSet,
  configId: ExternalConfigKind,
  value: string,
): ExternalControlSet {
  if (configId === "model") return { ...controls, currentModel: value };
  if (configId === "thought_level") return { ...controls, currentThoughtLevel: value };
  return { ...controls, currentMode: value };
}

/**
 * Pick the best option ID to auto-approve an external permission request.
 * Prefers `allow_always`, then `allow_once`, then any option whose kind starts
 * with `allow`. Returns `null` when no allow option is present.
 */
export function pickAutoAllowOptionId(
  options: readonly ExternalPermissionOption[],
): string | null {
  const always = options.find((o) => o.kind === "allow_always");
  if (always) return always.optionId;
  const once = options.find((o) => o.kind === "allow_once");
  if (once) return once.optionId;
  const anyAllow = options.find((o) => o.kind.startsWith("allow"));
  return anyAllow ? anyAllow.optionId : null;
}

function mapToolStatus(status: string | undefined): ToolStepStatus {
  if (status === "completed" || status === "done") return "done";
  if (status === "failed" || status === "declined" || status === "error") return "error";
  return "running";
}

function findExistingStep(log: readonly AgentEvent[], toolCallId: string) {
  for (const ev of log) {
    if (ev.kind === "tool-step" && ev.step.toolCallId === toolCallId) {
      return ev.step;
    }
  }
  return undefined;
}

export function applyExternalDeltaToTurn(
  turn: TurnProjection,
  delta: ExternalTurnDelta,
  now = Date.now(),
): TurnProjection {
  switch (delta.kind) {
    case "text": {
      if (!delta.text) return turn;
      return { ...turn, text: turn.text + delta.text };
    }
    case "tool-start": {
      if (!delta.callId) return turn;
      const args = truncate(delta.argsSummary ?? "", TOOL_ARGS_DETAIL_CHARS);
      const event: AgentEvent = {
        kind: "tool-step",
        step: {
          round: 1,
          toolCallId: delta.callId,
          name: delta.title || delta.toolKind || "tool",
          argumentSummary: args.text,
          argsTruncated: args.truncated,
          status: mapToolStatus(delta.status),
        },
        at: now,
      };
      return { ...turn, log: appendAgentEventTo(turn.log, event) };
    }
    case "tool-update": {
      if (!delta.callId) return turn;
      const prev = findExistingStep(turn.log, delta.callId);
      const name = prev?.name || delta.title || delta.toolKind || "tool";
      const status =
        typeof delta.status === "string" ? mapToolStatus(delta.status) : (prev?.status ?? "running");
      const rawArgs = delta.argsSummary ?? "";
      const args = rawArgs
        ? truncate(rawArgs, TOOL_ARGS_DETAIL_CHARS)
        : { text: prev?.argumentSummary ?? "", truncated: prev?.argsTruncated ?? false };
      const result = delta.resultSummary
        ? truncate(delta.resultSummary, TOOL_RESULT_DETAIL_CHARS)
        : null;
      const event: AgentEvent = {
        kind: "tool-step",
        step: {
          round: prev?.round ?? 1,
          toolCallId: delta.callId,
          name,
          argumentSummary: args.text,
          argsTruncated: args.truncated,
          status,
          ...(result
            ? { resultSummary: result.text, resultTruncated: result.truncated }
            : prev?.resultSummary !== undefined
              ? { resultSummary: prev.resultSummary, resultTruncated: prev.resultTruncated }
              : {}),
        },
        at: now,
      };
      return { ...turn, log: appendAgentEventTo(turn.log, event) };
    }
    default:
      return turn;
  }
}
