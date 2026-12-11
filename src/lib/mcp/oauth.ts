/**
 * Desktop OAuth 2.0 (PKCE S256 + loopback + RFC 9728 / RFC 8414 discovery +
 * silent refresh + revocation) for Streamable HTTP MCP servers.
 *
 * Security invariants:
 * - Refresh tokens and client secrets live exclusively in the OS keyring via `config.ts`.
 * - Access tokens live strictly in process memory (`tokenCache`), keyed by server + connectionRevision.
 * - Network requests go through `lib/http.ts` (`purpose: "mcp"`) with redirects disabled.
 * - Remote HTTP response bodies never appear in thrown error messages.
 */
import { fetch as privacyFetch } from "../http";
const fetch: typeof globalThis.fetch = (input, init) => privacyFetch(input, init, "mcp");
import { IS_TAURI } from "../platform";
import { McpError } from "./errors";
import {
  connectionRevision,
  endpoint,
  GOOGLE_SLIDES_MCP_PRESET,
  isObject,
  loadMcpOAuthSecrets,
  mcpAuthType,
  onMcpConnectionReset,
  readMcpServers,
  saveMcpOAuthSecrets,
  updateMcpOAuthState,
  type McpServer,
} from "./config";
import {
  cancelLoopbackSession,
  deriveCodeChallenge,
  generateCodeVerifier,
  generateOAuthState,
  openAuthorizationUrl,
  startLoopbackSession,
  waitLoopbackSession,
  type OAuthCallbackResult,
} from "../oauth/pkce";

const REFRESH_MARGIN_MS = 60_000;
const DEFAULT_EXPIRES_IN_SEC = 3600;
const NETWORK_TIMEOUT_MS = 30_000;

export interface McpOAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  resource?: string;
  scopesSupported?: string[];
}

interface TokenCacheEntry {
  accessToken: string;
  expiresAt: number;
}

const tokenCache = new Map<string, TokenCacheEntry>();
const inFlightRefresh = new Map<string, Promise<string>>();
const pendingAuth = new Map<string, { sessionId: string; port: number }>();
const authListeners = new Set<() => void>();

function notifyAuthListeners(): void {
  authListeners.forEach((fn) => fn());
}

const cacheKeyFor = (server: McpServer): string => `${server.id}:${connectionRevision(server)}`;

onMcpConnectionReset((serverId) => {
  clearMcpAccessToken(serverId);
  void cancelPendingMcpAuth(serverId);
});

export function clearMcpAccessToken(serverId?: string): void {
  if (serverId === undefined) {
    tokenCache.clear();
    return;
  }
  const prefix = `${serverId}:`;
  for (const key of [...tokenCache.keys()]) {
    if (key.startsWith(prefix)) tokenCache.delete(key);
  }
}

export function mcpOAuthPhase(serverId: string): { status: "idle" | "authorizing"; port?: number } {
  const active = pendingAuth.get(serverId);
  return active ? { status: "authorizing", port: active.port } : { status: "idle" };
}

export function subscribeMcpOAuth(fn: () => void): () => void {
  authListeners.add(fn);
  return () => { authListeners.delete(fn); };
}

export async function cancelPendingMcpAuth(serverId?: string): Promise<void> {
  if (serverId !== undefined) {
    const active = pendingAuth.get(serverId);
    if (!active) return;
    pendingAuth.delete(serverId);
    notifyAuthListeners();
    await cancelLoopbackSession(active.sessionId);
    return;
  }
  const entries = [...pendingAuth.values()];
  if (!entries.length) return;
  pendingAuth.clear();
  notifyAuthListeners();
  await Promise.allSettled(entries.map((entry) => cancelLoopbackSession(entry.sessionId)));
}

async function fetchOAuth(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  if (signal?.aborted) throw new McpError("cancelled", "oauth");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const headers = new Headers(init.headers);
  if (IS_TAURI && !headers.has("Origin")) headers.set("Origin", "");
  try {
    return await fetch(url, {
      ...init,
      headers,
      redirect: "error",
      ...{ maxRedirections: 0 },
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new McpError("cancelled", "oauth");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function parseScopesList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || /[\r\n]/.test(item)) continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
    if (out.length >= 32) break;
  }
  return out.length ? out : undefined;
}

function optionalValidEndpoint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try { return endpoint(trimmed); } catch { return undefined; }
}

function parseResourceMetadataHeader(header: string): string | undefined {
  const match = /\bresource_metadata\s*=\s*(?:"([^"]+)"|([^\s,;]+))/i.exec(header);
  const raw = match?.[1] ?? match?.[2];
  return raw ? optionalValidEndpoint(raw) : undefined;
}

async function fetchJsonObject(url: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
  let res: Response;
  try {
    res = await fetchOAuth(url, { method: "GET", headers: { Accept: "application/json" } }, signal);
  } catch (error) {
    if (error instanceof McpError && error.code === "cancelled") throw error;
    return undefined;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  try {
    const data: unknown = await res.json();
    return isObject(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

export async function discoverMcpOAuthMetadata(serverUrl: string, signal?: AbortSignal): Promise<McpOAuthMetadata> {
  if (signal?.aborted) throw new McpError("cancelled", "oauth");
  let target: URL;
  try { target = new URL(endpoint(serverUrl)); } catch { throw new McpError("oauth_discovery", "oauth"); }

  const pathname = target.pathname.replace(/\/+$/, "");
  const prmWellKnown = `${target.origin}/.well-known/oauth-protected-resource${pathname}`;

  let prm = await fetchJsonObject(prmWellKnown, signal);
  if (!prm) {
    let probe: Response;
    try {
      probe = await fetchOAuth(
        target.href,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "simple-ai-writer", version: "1" },
            },
          }),
        },
        signal,
      );
    } catch (error) {
      if (error instanceof McpError && error.code === "cancelled") throw error;
      throw new McpError("oauth_discovery", "oauth");
    }
    const wwwAuth = probe.headers.get("www-authenticate") ?? "";
    const status = probe.status;
    await probe.body?.cancel().catch(() => {});
    if (status !== 401 || !wwwAuth) throw new McpError("oauth_discovery", "oauth");
    const metadataUrl = parseResourceMetadataHeader(wwwAuth);
    if (!metadataUrl) throw new McpError("oauth_discovery", "oauth");
    prm = await fetchJsonObject(metadataUrl, signal);
  }

  if (!prm || !Array.isArray(prm.authorization_servers)) {
    throw new McpError("oauth_discovery", "oauth");
  }
  const issuerUrl = prm.authorization_servers
    .map((entry) => optionalValidEndpoint(entry))
    .find((entry): entry is string => Boolean(entry));
  if (!issuerUrl) throw new McpError("oauth_discovery", "oauth");

  const resource = optionalValidEndpoint(prm.resource);
  const prmScopes = parseScopesList(prm.scopes_supported);

  const issuer = new URL(issuerUrl);
  const issuerPath = issuer.pathname.replace(/\/+$/, "");
  const candidates = [
    `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    `${issuer.origin}/.well-known/openid-configuration${issuerPath}`,
    ...(issuerPath ? [`${issuer.origin}${issuerPath}/.well-known/openid-configuration`] : []),
  ];

  for (const candidate of candidates) {
    const asMeta = await fetchJsonObject(candidate, signal);
    if (!asMeta) continue;
    const authorizationEndpoint = optionalValidEndpoint(asMeta.authorization_endpoint);
    const tokenEndpoint = optionalValidEndpoint(asMeta.token_endpoint);
    if (!authorizationEndpoint || !tokenEndpoint) continue;
    const revocationEndpoint = optionalValidEndpoint(asMeta.revocation_endpoint);
    const scopesSupported = prmScopes ?? parseScopesList(asMeta.scopes_supported);
    return {
      authorizationEndpoint,
      tokenEndpoint,
      ...(revocationEndpoint ? { revocationEndpoint } : {}),
      ...(resource ? { resource } : {}),
      ...(scopesSupported ? { scopesSupported } : {}),
    };
  }

  throw new McpError("oauth_discovery", "oauth");
}

function isGoogleAuthHost(authEndpoint: string): boolean {
  try {
    return new URL(authEndpoint).hostname === "accounts.google.com";
  } catch {
    return false;
  }
}

export async function authorizeMcpServer(
  server: McpServer,
  opts?: { lang?: string; signal?: AbortSignal },
): Promise<McpServer> {
  if (!IS_TAURI || mcpAuthType(server) !== "oauth" || !server.oauth?.clientId) {
    throw new McpError("oauth_config", "oauth");
  }
  if (opts?.signal?.aborted) throw new McpError("cancelled", "oauth");

  const existedAtStart = readMcpServers().some((s) => s.id === server.id);
  const expectedRev = connectionRevision(server);

  await cancelPendingMcpAuth(server.id);

  let endpoints: McpOAuthMetadata;
  if (server.oauth.authorizationEndpoint && server.oauth.tokenEndpoint) {
    endpoints = {
      authorizationEndpoint: server.oauth.authorizationEndpoint,
      tokenEndpoint: server.oauth.tokenEndpoint,
      ...(server.oauth.revocationEndpoint ? { revocationEndpoint: server.oauth.revocationEndpoint } : {}),
      ...(server.oauth.resource ? { resource: server.oauth.resource } : {}),
    };
  } else {
    endpoints = await discoverMcpOAuthMetadata(server.url, opts?.signal);
  }

  if (opts?.signal?.aborted) throw new McpError("cancelled", "oauth");

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await deriveCodeChallenge(codeVerifier);
  const state = generateOAuthState();

  const handle = await startLoopbackSession(state, opts?.lang);
  pendingAuth.set(server.id, { sessionId: handle.sessionId, port: handle.port });
  notifyAuthListeners();

  const onAbort = () => {
    void cancelPendingMcpAuth(server.id);
  };
  opts?.signal?.addEventListener("abort", onAbort, { once: true });

  const isGoogle = isGoogleAuthHost(endpoints.authorizationEndpoint);
  const scopes = server.oauth.scopes.length ? server.oauth.scopes : (endpoints.scopesSupported ?? []);
  const resource = isGoogle ? undefined : (server.oauth.resource ?? endpoints.resource);

  let callback: OAuthCallbackResult;
  try {
    const authUrl = new URL(endpoints.authorizationEndpoint);
    authUrl.searchParams.set("client_id", server.oauth.clientId);
    authUrl.searchParams.set("redirect_uri", handle.redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    if (scopes.length) authUrl.searchParams.set("scope", scopes.join(" "));
    if (isGoogle) {
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent select_account");
    } else if (resource) {
      authUrl.searchParams.set("resource", resource);
    }

    try {
      await openAuthorizationUrl(authUrl.href);
    } catch {
      await cancelLoopbackSession(handle.sessionId);
      throw new McpError("failed", "oauth");
    }

    callback = await waitLoopbackSession(handle.sessionId);
  } finally {
    opts?.signal?.removeEventListener("abort", onAbort);
    const active = pendingAuth.get(server.id);
    if (active?.sessionId === handle.sessionId) {
      pendingAuth.delete(server.id);
      notifyAuthListeners();
    }
  }

  if (opts?.signal?.aborted) throw new McpError("cancelled", "oauth");
  if (callback.status === "cancelled") throw new McpError("oauth_cancelled", "oauth");
  if (callback.status === "timeout") throw new McpError("oauth_timeout", "oauth");
  if (callback.status === "error") {
    throw new McpError(callback.error === "access_denied" ? "oauth_cancelled" : "auth", "oauth");
  }

  const secrets = await loadMcpOAuthSecrets(server);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: callback.code,
    code_verifier: codeVerifier,
    redirect_uri: handle.redirectUri,
    client_id: server.oauth.clientId,
  });
  if (secrets.clientSecret) body.set("client_secret", secrets.clientSecret);
  if (resource) body.set("resource", resource);

  let res: Response;
  try {
    res = await fetchOAuth(
      endpoints.tokenEndpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
      },
      opts?.signal,
    );
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError("network", "oauth");
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new McpError(res.status === 400 || res.status === 401 || res.status === 403 ? "auth" : "http", "oauth", res.status);
  }

  let tokens: unknown;
  try {
    tokens = await res.json();
  } catch {
    throw new McpError("auth", "oauth");
  }
  if (!isObject(tokens) || typeof tokens.access_token !== "string" || !tokens.access_token) {
    throw new McpError("auth", "oauth");
  }

  if (existedAtStart) {
    const current = readMcpServers().find((s) => s.id === server.id);
    if (!current || connectionRevision(current) !== expectedRev) {
      throw new McpError("changed", "oauth");
    }
  }

  const expiresIn =
    typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in) && tokens.expires_in > 0
      ? tokens.expires_in
      : DEFAULT_EXPIRES_IN_SEC;
  const refreshToken =
    typeof tokens.refresh_token === "string" && tokens.refresh_token
      ? tokens.refresh_token
      : secrets.refreshToken;

  await saveMcpOAuthSecrets(server.id, {
    ...(secrets.clientSecret ? { clientSecret: secrets.clientSecret } : {}),
    ...(refreshToken ? { refreshToken } : {}),
  });

  const authorizedAt = Date.now();
  const updated = await updateMcpOAuthState(server.id, expectedRev, {
    authorized: true,
    authorizedAt,
    expired: false,
  });

  if (existedAtStart && !updated) {
    throw new McpError("changed", "oauth");
  }

  tokenCache.set(`${server.id}:${expectedRev}`, {
    accessToken: tokens.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
  });

  return (
    updated ?? {
      ...server,
      oauth: {
        ...server.oauth,
        authorized: true,
        authorizedAt,
        expired: false,
      },
    }
  );
}

async function performRefresh(server: McpServer, cacheKey: string): Promise<string> {
  const rev = connectionRevision(server);
  const secrets = await loadMcpOAuthSecrets(server);
  if (!secrets.refreshToken) {
    throw new McpError(server.oauth?.expired ? "oauth_reauth" : "oauth_required", "oauth");
  }

  let tokenEndpoint = server.oauth?.tokenEndpoint;
  if (!tokenEndpoint) {
    tokenEndpoint = (await discoverMcpOAuthMetadata(server.url)).tokenEndpoint;
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: secrets.refreshToken,
    client_id: server.oauth!.clientId,
  });
  if (secrets.clientSecret) body.set("client_secret", secrets.clientSecret);

  let res: Response;
  try {
    res = await fetchOAuth(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError("network", "oauth");
  }

  if (res.status === 400 || res.status === 401) {
    await res.body?.cancel().catch(() => {});
    tokenCache.delete(cacheKey);
    await saveMcpOAuthSecrets(server.id, {
      ...(secrets.clientSecret ? { clientSecret: secrets.clientSecret } : {}),
    });
    await updateMcpOAuthState(server.id, rev, { authorized: false, expired: true });
    throw new McpError("oauth_reauth", "oauth");
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new McpError(res.status === 403 ? "auth" : "http", "oauth", res.status);
  }

  let tokens: unknown;
  try {
    tokens = await res.json();
  } catch {
    throw new McpError("auth", "oauth");
  }
  if (!isObject(tokens) || typeof tokens.access_token !== "string" || !tokens.access_token) {
    throw new McpError("auth", "oauth");
  }

  const expiresIn =
    typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in) && tokens.expires_in > 0
      ? tokens.expires_in
      : DEFAULT_EXPIRES_IN_SEC;
  const rotatedRefresh =
    typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : undefined;

  if (rotatedRefresh && rotatedRefresh !== secrets.refreshToken) {
    await saveMcpOAuthSecrets(server.id, {
      ...(secrets.clientSecret ? { clientSecret: secrets.clientSecret } : {}),
      refreshToken: rotatedRefresh,
    });
  }
  if (server.oauth?.expired || !server.oauth?.authorized) {
    await updateMcpOAuthState(server.id, rev, { authorized: true, expired: false });
  }

  tokenCache.set(cacheKey, {
    accessToken: tokens.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
  });
  return tokens.access_token;
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new McpError("cancelled", "oauth"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new McpError("cancelled", "oauth"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function getMcpAccessToken(
  server: McpServer,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<string> {
  if (mcpAuthType(server) !== "oauth" || !server.oauth?.clientId) {
    throw new McpError("oauth_config", "oauth");
  }
  if (opts?.signal?.aborted) throw new McpError("cancelled", "oauth");

  const key = cacheKeyFor(server);
  if (!opts?.forceRefresh) {
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) {
      return cached.accessToken;
    }
  } else {
    tokenCache.delete(key);
  }

  let pending = inFlightRefresh.get(key);
  if (!pending) {
    pending = performRefresh(server, key).finally(() => {
      if (inFlightRefresh.get(key) === pending) {
        inFlightRefresh.delete(key);
      }
    });
    inFlightRefresh.set(key, pending);
  }
  return await withSignal(pending, opts?.signal);
}

function resolveRevocationEndpoint(server: McpServer): string | undefined {
  if (server.oauth?.revocationEndpoint) {
    return optionalValidEndpoint(server.oauth.revocationEndpoint);
  }
  if (server.oauth?.tokenEndpoint) {
    try {
      if (new URL(server.oauth.tokenEndpoint).hostname === "oauth2.googleapis.com") {
        return GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function disconnectMcpOAuth(server: McpServer): Promise<void> {
  await cancelPendingMcpAuth(server.id);
  const secrets = await loadMcpOAuthSecrets(server);
  const revocationEndpoint = resolveRevocationEndpoint(server);

  if (secrets.refreshToken && revocationEndpoint) {
    try {
      const res = await fetchOAuth(revocationEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: secrets.refreshToken }).toString(),
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      /* best-effort revocation; ignore network errors */
    }
  }

  clearMcpAccessToken(server.id);
  await saveMcpOAuthSecrets(server.id, {
    ...(secrets.clientSecret ? { clientSecret: secrets.clientSecret } : {}),
  });
  await updateMcpOAuthState(server.id, connectionRevision(server), {
    authorized: false,
    authorizedAt: undefined,
    expired: false,
    bumpConnectionRevision: true,
  });
}

export function resetMcpOAuthStateForTest(): void {
  tokenCache.clear();
  inFlightRefresh.clear();
  pendingAuth.clear();
  authListeners.clear();
}
