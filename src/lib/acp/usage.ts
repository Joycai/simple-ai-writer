/**
 * Pure parser and formatters for `agy usage --json` account quota output.
 */

interface AcpQuotaBucket {
  id: string;
  name: string;
  description: string;
  window: string;
  remainingFraction: number;
  resetTime: string | null;
}

interface AcpQuotaGroup {
  name: string;
  description: string;
  buckets: AcpQuotaBucket[];
}

export interface AcpAccountQuota {
  groups: AcpQuotaGroup[];
  fetchedAt: number;
}

function clampFraction(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function parseBucket(raw: unknown): AcpQuotaBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : id;
  if (!name) return null;
  const window = typeof obj.window === "string" ? obj.window.trim() : "";
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const resetTime = typeof obj.reset_time === "string" && obj.reset_time.trim()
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
export function parseAcpUsageJson(raw: string, now = Date.now()): AcpAccountQuota {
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
    const detail = typeof root.error === "string" && root.error.trim()
      ? root.error.trim()
      : root.status;
    throw new Error(`agy usage failed: ${detail}`);
  }
  const cmd = root.command && typeof root.command === "object"
    ? (root.command as Record<string, unknown>)
    : null;
  const data = cmd?.data && typeof cmd.data === "object"
    ? (cmd.data as Record<string, unknown>)
    : null;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups: AcpQuotaGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const gObj = g as Record<string, unknown>;
    const name = typeof gObj.name === "string" ? gObj.name.trim() : "";
    const description = typeof gObj.description === "string" ? gObj.description.trim() : "";
    const buckets = (Array.isArray(gObj.buckets) ? gObj.buckets : [])
      .map(parseBucket)
      .filter((b): b is AcpQuotaBucket => b !== null);
    if (name && buckets.length > 0) {
      groups.push({ name, description, buckets });
    }
  }
  if (groups.length === 0) {
    throw new Error("No quota groups found in agy usage output");
  }
  return { groups, fetchedAt: now };
}

/** Pick the quota group matching the active model id, falling back to the first group. */
export function pickRelevantQuotaGroup(
  quota: AcpAccountQuota | null | undefined,
  modelId: string | null | undefined,
): AcpQuotaGroup | null {
  if (!quota || quota.groups.length === 0) return null;
  const id = (modelId ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) {
    return (
      quota.groups.find((g) => /claude|gpt/i.test(g.name)) ??
      quota.groups[0]
    );
  }
  if (id.includes("gemini") || id.includes("orchestrator")) {
    return (
      quota.groups.find((g) => /gemini/i.test(g.name)) ??
      quota.groups[0]
    );
  }
  return quota.groups[0];
}

export function lowestQuotaFraction(group: AcpQuotaGroup | null | undefined): number | null {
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
