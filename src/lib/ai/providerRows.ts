import Database from "@tauri-apps/plugin-sql";
import type { Provider } from "./configTypes";
import { parseProviderPlatform, usesVertexServiceAccount } from "./platforms";
import { migrateLegacyStandard } from "./urls";
import {
  parseEndpoints, writtenBaseOf, standardOf, legacyColumnsDiverged, legacyEndpoint, normalizeChannel,
} from "./routes";
import { parseUpstreamPrefixes } from "./relayUpstream";
import { type ApiStandard, isApiStandard, type AuthMode, authModesFor } from "./types";
import type { GeminiSafetySettings } from "./safety";

export async function listProviders(db: Awaited<ReturnType<typeof Database.load>>): Promise<Provider[]> {
  // Explicitly ordered rows first, in their order; never-moved rows (NULL)
  // after them, oldest first — see Provider.sortOrder.
  const rows = await db.select<Record<string, unknown>[]>(
    "SELECT id, name, base_url, api_standard, safety_settings, auth_mode, sort_order, platform, host, endpoints, default_fee_group_id, upstream_prefixes, created_at FROM providers ORDER BY (sort_order IS NULL) ASC, sort_order ASC, created_at ASC"
  );
  return rows.map(rowToProvider);
}

/**
 * One stored provider row → a normalized channel. Shared with the config
 * restore's reader in spirit (it builds the same shape from a backup and runs
 * the same `readChannel`), so a pre-routes row and a pre-routes backup become
 * the same channel.
 */
function rowToProvider(r: Record<string, unknown>): Provider {
  const baseUrl = typeof r.base_url === "string" ? r.base_url : "";
  const standard = parseApiStandard(r.api_standard);
  const platform = parseProviderPlatform(r.platform, standard);
  const apiStandard = usesVertexServiceAccount(platform) ? standard : migrateLegacyStandard(standard, baseUrl);
  return readChannel({
    id: r.id as string,
    name: r.name as string,
    baseUrl,
    // Re-labels pre-split rows (see migrateLegacyStandard); the row itself is
    // rewritten only when the author next saves the provider.
    apiStandard,
    safetySettings: parseSafetySettings(r.safety_settings),
    authMode: parseAuthMode(r.auth_mode, apiStandard),
    platform,
    host: typeof r.host === "string" ? r.host : undefined,
    endpoints: parseEndpoints(r.endpoints),
    sortOrder: typeof r.sort_order === "number" ? r.sort_order : undefined,
    defaultFeeGroupId: typeof r.default_fee_group_id === "string" && r.default_fee_group_id ? r.default_fee_group_id : undefined,
    upstreamPrefixes: parseUpstreamPrefixes(r.upstream_prefixes),
    createdAt: r.created_at as number,
  }, writtenBaseOf(r.endpoints));
}

/**
 * The read-side normalization of a channel, from whatever it was stored as.
 *
 * Three shapes arrive here: a row with routes; a row from before routes (no
 * `endpoints`) — its one route is the legacy columns (`legacyEndpoint`), with
 * the path stored only where it differs from the platform's convention, so no
 * request changes (plan §5.2); and a row with routes that an **older build**
 * edited since — it rewrote base_url / api_standard and knows nothing of
 * routes, so its edit is the newer truth for the primary route, which is
 * rebuilt from the columns while the other routes stay.
 */
export function readChannel(p: Provider, writtenBase?: string): Provider {
  let endpoints = p.endpoints;
  let host = p.host;
  // With the marker, "diverged" means the columns changed since this build
  // wrote them — not that today's platform table computes another address,
  // which is exactly what a route with no stored path is supposed to follow.
  const diverged = endpoints?.length
    ? writtenBase !== undefined
      ? writtenBase !== p.baseUrl || standardOf(endpoints[0]) !== p.apiStandard
      : legacyColumnsDiverged({ ...p, host }, endpoints)
    : false;
  if (endpoints?.length && diverged) {
    const legacy = legacyEndpoint(p);
    endpoints = [legacy.endpoint, ...endpoints.slice(1).filter((e) => e.family !== legacy.endpoint.family)];
    host = legacy.host || host;
  }
  return normalizeChannel({ ...p, host, endpoints });
}

/** Keep a channel with an unrecognized database value usable as a Chat Completions relay. */
function parseApiStandard(raw: unknown): ApiStandard {
  return isApiStandard(raw) ? raw : "openai_compat";
}

/**
 * Narrow a stored `auth_mode`, and drop one the standard can't use.
 *
 * The second half matters when a provider is switched from compat back to
 * official: the row keeps its old `bearer`, and honouring that on
 * api.anthropic.com sends a credential it rejects. Reading it against the
 * standard means the stale value is inert rather than breaking the request.
 */
function parseAuthMode(raw: unknown, standard: ApiStandard): AuthMode | undefined {
  const allowed = authModesFor(standard);
  return allowed.includes(raw as AuthMode) ? (raw as AuthMode) : undefined;
}

function parseSafetySettings(raw: unknown): GeminiSafetySettings | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    return JSON.parse(raw) as GeminiSafetySettings;
  } catch {
    return undefined;
  }
}
