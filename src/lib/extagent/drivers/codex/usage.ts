/**
 * Pure parser for `codex app-server` `account/rateLimits/read` responses.
 */

import type {
  ExternalAccountQuota,
  ExternalQuotaBucket,
  ExternalQuotaGroup,
} from "../../types";
import type {
  CodexGetAccountRateLimitsResponse,
  CodexRateLimitSnapshot,
  CodexRateLimitWindow,
} from "./protocol";

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function windowIdFromMinutes(mins: number | null): { id: string; label: string } {
  if (!mins || !Number.isFinite(mins)) return { id: "window", label: "Window" };
  if (mins === 300) return { id: "5h", label: "5h" };
  if (mins === 10080) return { id: "weekly", label: "Weekly" };
  if (mins % 1440 === 0) {
    const days = mins / 1440;
    return { id: `${days}d`, label: `${days}d` };
  }
  if (mins % 60 === 0) {
    const hours = mins / 60;
    return { id: `${hours}h`, label: `${hours}h` };
  }
  return { id: `${mins}m`, label: `${mins}m` };
}

function toIsoResetTime(raw: number | null): string | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  // Codex sends Unix timestamps in seconds (handle ms defensively).
  const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
  return new Date(ms).toISOString();
}

function windowToBucket(
  slot: "primary" | "secondary",
  w: CodexRateLimitWindow | null,
): ExternalQuotaBucket | null {
  if (!w || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return null;
  const info = windowIdFromMinutes(w.windowDurationMins);
  return {
    id: `${slot}-${info.id}`,
    name: info.label,
    description: "",
    window: info.id,
    remainingFraction: clampFraction(1 - w.usedPercent / 100),
    resetTime: toIsoResetTime(w.resetsAt),
  };
}

function snapshotToGroup(snap: CodexRateLimitSnapshot | null | undefined): ExternalQuotaGroup | null {
  if (!snap) return null;
  const buckets = [
    windowToBucket("primary", snap.primary),
    windowToBucket("secondary", snap.secondary),
  ].filter((b): b is ExternalQuotaBucket => b !== null);
  if (buckets.length === 0) return null;
  const name = snap.limitName?.trim() || snap.limitId?.trim() || "Codex";
  return { name, description: "", buckets };
}

export function parseCodexRateLimits(
  res: CodexGetAccountRateLimitsResponse | null | undefined,
  now = Date.now(),
): ExternalAccountQuota {
  if (!res || typeof res !== "object") {
    throw new Error("Unexpected Codex rate limits response");
  }
  const groups: ExternalQuotaGroup[] = [];
  if (res.rateLimitsByLimitId && typeof res.rateLimitsByLimitId === "object") {
    for (const snap of Object.values(res.rateLimitsByLimitId)) {
      const group = snapshotToGroup(snap);
      if (group) groups.push(group);
    }
  }
  if (groups.length === 0) {
    const fallback = snapshotToGroup(res.rateLimits);
    if (fallback) groups.push(fallback);
  }
  if (groups.length === 0) {
    throw new Error("No rate-limit windows returned by Codex");
  }
  return { groups, fetchedAt: now };
}

export function pickCodexQuotaGroup(
  quota: ExternalAccountQuota | null | undefined,
  modelId: string | null | undefined,
): ExternalQuotaGroup | null {
  if (!quota || quota.groups.length === 0) return null;
  const id = (modelId ?? "").toLowerCase();
  if (id) {
    const match = quota.groups.find((g) => g.name.toLowerCase().includes(id));
    if (match) return match;
  }
  return quota.groups.find((g) => /codex/i.test(g.name)) ?? quota.groups[0];
}
