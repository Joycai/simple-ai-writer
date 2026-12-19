/**
 * Pure parser for `agy usage --json` account quota output.
 */

import type { ExternalAccountQuota, ExternalQuotaBucket, ExternalQuotaGroup } from "../../types";

function clampFraction(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function parseBucket(raw: unknown): ExternalQuotaBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : id;
  if (!name) return null;
  const window = typeof obj.window === "string" ? obj.window.trim() : "";
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const resetTime =
    typeof obj.reset_time === "string" && obj.reset_time.trim()
      ? obj.reset_time.trim()
      : null;
  return {
    id: id || name,
    name,
    description,
    window,
    remainingFraction: clampFraction(obj.remaining_fraction),
    resetTime,
  };
}

/** Parse stdout from `agy usage --json` into normalized quota groups. */
export function parseAgyUsageJson(raw: string, now = Date.now()): ExternalAccountQuota {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid agy usage JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Unexpected agy usage response");
  }
  const root = parsed as Record<string, unknown>;
  if (typeof root.status === "string" && root.status !== "SUCCESS") {
    const detail =
      typeof root.error === "string" && root.error.trim()
        ? root.error.trim()
        : root.status;
    throw new Error(`agy usage failed: ${detail}`);
  }
  const cmd =
    root.command && typeof root.command === "object"
      ? (root.command as Record<string, unknown>)
      : null;
  const data =
    cmd?.data && typeof cmd.data === "object"
      ? (cmd.data as Record<string, unknown>)
      : null;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups: ExternalQuotaGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const gObj = g as Record<string, unknown>;
    const name = typeof gObj.name === "string" ? gObj.name.trim() : "";
    const description = typeof gObj.description === "string" ? gObj.description.trim() : "";
    const buckets = (Array.isArray(gObj.buckets) ? gObj.buckets : [])
      .map(parseBucket)
      .filter((b): b is ExternalQuotaBucket => b !== null);
    if (name && buckets.length > 0) {
      groups.push({ name, description, buckets });
    }
  }
  if (groups.length === 0) {
    throw new Error("No quota groups found in agy usage output");
  }
  return { groups, fetchedAt: now };
}

/** Pick the quota group matching the active agy model id, falling back to the first group. */
export function pickAgyQuotaGroup(
  quota: ExternalAccountQuota | null | undefined,
  modelId: string | null | undefined,
): ExternalQuotaGroup | null {
  if (!quota || quota.groups.length === 0) return null;
  const id = (modelId ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) {
    return quota.groups.find((g) => /claude|gpt/i.test(g.name)) ?? quota.groups[0];
  }
  if (id.includes("gemini") || id.includes("orchestrator")) {
    return quota.groups.find((g) => /gemini/i.test(g.name)) ?? quota.groups[0];
  }
  return quota.groups[0];
}
