/** Machine-local MCP endpoints. Header values and OAuth secrets live only in the OS keyring. */
import { clearAllSecrets, loadApiKey, saveApiKey } from "../keyStore";
import { McpError } from "./errors";
import { readPref, writePref, writePrefConfirmed } from "../prefs";

export type McpAuthType = "none" | "headers" | "oauth";

export interface McpOAuthConfig {
  clientId: string;
  scopes: string[];
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  resource?: string;
  hasClientSecret?: boolean;
  authorized?: boolean;
  authorizedAt?: number;
  expired?: boolean;
}

export interface McpOAuthSecrets {
  clientSecret?: string;
  refreshToken?: string;
}

export interface McpServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  revision: string;
  connectionRevision?: string;
  headerNames?: string[];
  authType?: McpAuthType;
  oauth?: McpOAuthConfig;
}

export interface McpImport {
  name: string;
  url: string;
  headers: Record<string, string>;
  authType?: McpAuthType;
  oauth?: {
    clientId: string;
    clientSecret?: string;
    scopes?: string[];
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    revocationEndpoint?: string;
    resource?: string;
  };
}

export const GOOGLE_SLIDES_MCP_PRESET = {
  name: "Google Slides",
  url: "https://slidesmcp.googleapis.com/mcp/v1self",
  primaryUrl: "https://slidesmcp.googleapis.com/mcp/v1",
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  revocationEndpoint: "https://oauth2.googleapis.com/revoke",
  scopes: [
    "https://www.googleapis.com/auth/presentations.readonly",
    "https://www.googleapis.com/auth/presentations",
  ] as string[],
  recommendedScopes: [
    "https://www.googleapis.com/auth/presentations.readonly",
    "https://www.googleapis.com/auth/presentations",
    "https://www.googleapis.com/auth/drive.file",
  ] as string[],
};

const KEY = "app:mcpServers";
export const mcpSecretAccount = (id: string): string => `mcp:${id}`;
export const isMcpEnabled = (): boolean => readPref("app:mcpBeta") === "1";
export const setMcpEnabled = (on: boolean): void => { writePref("app:mcpBeta", on ? "1" : "0"); listeners.forEach(fn => fn()); };
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function mcpAuthType(server: McpServer): McpAuthType {
  if (server.authType) return server.authType;
  return server.headerNames?.length ? "headers" : "none";
}

export function endpoint(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("MCP requires a URL.");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid MCP URL."); }
  if (url.username || url.password || url.hash || url.search) throw new Error("Put credentials in headers, not in the MCP URL.");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Use HTTPS, or HTTP on localhost.");
  }
  return url.href;
}

function parseHeaders(value: unknown): Record<string, string> {
  if (!isObject(value)) throw new Error("MCP headers must be an object.");
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(key) || typeof val !== "string" || /[\r\n]/.test(val)) {
      throw new Error("Invalid MCP header.");
    }
    if (/^(accept|content-type|host|origin|content-length|connection|mcp-.*|mcp-method|mcp-name)$/i.test(key)) {
      throw new Error("MCP protocol headers cannot be overridden.");
    }
    if (Object.keys(result).some(name => name.toLowerCase() === key.toLowerCase())) throw new McpError("headers");
    result[key] = val;
  }
  return result;
}

function parseClientId(raw: unknown): string {
  if (typeof raw !== "string") throw new McpError("oauth_config");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) throw new McpError("oauth_config");
  return trimmed;
}

function parseScopes(raw: unknown, allowSpaceString = false): string[] {
  if (raw === undefined) return [];
  let items: string[];
  if (allowSpaceString && typeof raw === "string") {
    if (/[\r\n]/.test(raw)) throw new McpError("oauth_config");
    items = raw.trim().split(/\s+/).filter(Boolean);
  } else if (Array.isArray(raw)) {
    items = [];
    for (const item of raw) {
      if (typeof item !== "string" || /[\r\n]/.test(item)) throw new McpError("oauth_config");
      const trimmed = item.trim();
      if (trimmed) items.push(trimmed);
    }
  } else {
    throw new McpError("oauth_config");
  }
  if (items.length > 32) throw new McpError("oauth_config");
  return items;
}

function parseOptionalEndpoint(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new McpError("oauth_config");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try { return endpoint(trimmed); } catch { throw new McpError("oauth_config"); }
}

function parseOAuthInput(
  raw: {
    clientId: unknown;
    scopes?: unknown;
    authorizationEndpoint?: unknown;
    tokenEndpoint?: unknown;
    revocationEndpoint?: unknown;
    resource?: unknown;
  },
  allowSpaceStringScopes = false,
): {
  clientId: string;
  scopes: string[];
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  resource?: string;
} {
  const clientId = parseClientId(raw.clientId);
  const scopes = parseScopes(raw.scopes, allowSpaceStringScopes);
  const authorizationEndpoint = parseOptionalEndpoint(raw.authorizationEndpoint);
  const tokenEndpoint = parseOptionalEndpoint(raw.tokenEndpoint);
  if (Boolean(authorizationEndpoint) !== Boolean(tokenEndpoint)) throw new McpError("oauth_config");
  const revocationEndpoint = parseOptionalEndpoint(raw.revocationEndpoint);
  const resource = parseOptionalEndpoint(raw.resource);
  return {
    clientId,
    scopes,
    ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    ...(resource ? { resource } : {}),
  };
}

function isValidOAuthConfig(v: unknown): v is McpOAuthConfig {
  if (!isObject(v)) return false;
  try {
    if (typeof v.clientId !== "string") return false;
    const id = parseClientId(v.clientId);
    if (id !== v.clientId) return false;
    if (!Array.isArray(v.scopes) || v.scopes.length > 32) return false;
    for (const s of v.scopes) {
      if (typeof s !== "string" || !s.trim() || /[\r\n]/.test(s)) return false;
    }
    for (const key of ["authorizationEndpoint", "tokenEndpoint", "revocationEndpoint", "resource"] as const) {
      const val = v[key];
      if (val !== undefined) {
        if (typeof val !== "string") return false;
        if (endpoint(val) !== val) return false;
      }
    }
    if (Boolean(v.authorizationEndpoint) !== Boolean(v.tokenEndpoint)) return false;
    for (const key of ["hasClientSecret", "authorized", "expired"] as const) {
      if (v[key] !== undefined && typeof v[key] !== "boolean") return false;
    }
    if (v.authorizedAt !== undefined && (typeof v.authorizedAt !== "number" || !Number.isFinite(v.authorizedAt))) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function parseMcpImport(raw: string): McpImport[] {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("Invalid MCP JSON."); }
  if (!isObject(value) || !isObject(value.mcpServers)) throw new Error("Expected an mcpServers object.");
  const entries = Object.entries(value.mcpServers);
  if (!entries.length || entries.length > 32) throw new Error("Import between 1 and 32 MCP servers.");
  return entries.map(([name, server]) => {
    if (!name.trim() || name.length > 100 || !isObject(server) || server.command || server.args || server.env
      || (server.type !== undefined && !["http", "streamable-http"].includes(String(server.type)))) {
      throw new Error("Only named Streamable HTTP MCP servers are supported.");
    }
    const url = endpoint(server.url ?? server.serverUrl);
    const headers = parseHeaders(server.headers ?? {});
    if (server.oauth !== undefined) {
      if (!isObject(server.oauth)) throw new McpError("oauth_config");
      const parsedOAuth = parseOAuthInput({
        clientId: server.oauth.clientId,
        scopes: server.oauth.scopes,
        authorizationEndpoint: server.oauth.authorizationEndpoint,
        tokenEndpoint: server.oauth.tokenEndpoint,
        revocationEndpoint: server.oauth.revocationEndpoint,
        resource: server.oauth.resource,
      }, true);
      let clientSecret: string | undefined;
      if (server.oauth.clientSecret !== undefined) {
        if (typeof server.oauth.clientSecret !== "string" || /[\r\n]/.test(server.oauth.clientSecret)) {
          throw new McpError("oauth_config");
        }
        const trimmed = server.oauth.clientSecret.trim();
        if (trimmed) clientSecret = trimmed;
      }
      return {
        name,
        url,
        headers,
        authType: "oauth",
        oauth: {
          ...parsedOAuth,
          ...(clientSecret ? { clientSecret } : {}),
        },
      };
    }
    if (server.authType === "oauth") throw new McpError("oauth_config");
    return { name, url, headers };
  });
}

export function readMcpServers(): McpServer[] {
  try {
    const value: unknown = JSON.parse(readPref(KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((s): s is McpServer => {
      if (!isObject(s) || typeof s.id !== "string"
        || !/^[a-zA-Z0-9-]+$/.test(s.id) || typeof s.name !== "string" || typeof s.revision !== "string"
        || typeof s.url !== "string" || typeof s.enabled !== "boolean") {
        return false;
      }
      if (s.authType !== undefined && s.authType !== "none" && s.authType !== "headers" && s.authType !== "oauth") {
        return false;
      }
      if (s.authType === "oauth") {
        if (!isValidOAuthConfig(s.oauth)) return false;
      } else if (s.oauth !== undefined && !isValidOAuthConfig(s.oauth)) {
        return false;
      }
      return true;
    }).filter((s) => { try { return endpoint(s.url) === s.url; } catch { return false; } });
  } catch { return []; }
}

const listeners = new Set<() => void>();
export const subscribeMcpConfig = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const resetListeners = new Set<(serverId: string) => void>();
export const onMcpConnectionReset = (listener: (serverId: string) => void): (() => void) => {
  resetListeners.add(listener);
  return () => { resetListeners.delete(listener); };
};
function notifyConnectionReset(serverId: string): void {
  resetListeners.forEach(fn => fn(serverId));
}
export const connectionRevision = (s: McpServer): string => s.connectionRevision ?? s.revision;
async function persist(servers: McpServer[]): Promise<void> {
  await writePrefConfirmed(KEY, JSON.stringify(servers));
  listeners.forEach(fn => fn());
}
// Serialize local mutations, including credential read/patch/write.
let mutations: Promise<unknown> = Promise.resolve();
function mutate<T>(run: () => Promise<T>): Promise<T> {
  const next = mutations.then(run, run); mutations = next.catch(() => {}); return next;
}
interface McpServerDraft {
  id?: string; revision?: string; name: string; url: string; enabled: boolean;
  /** Undefined keeps all headers; null values explicitly remove individual headers. */
  headers?: Record<string, string | null>;
  replaceHeaders?: boolean;
  authType?: McpAuthType;
  oauth?: {
    clientId: string;
    scopes?: string[];
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    revocationEndpoint?: string;
    resource?: string;
    clientSecret?: string | null;
  };
}

async function writeOAuthSecrets(serverId: string, secrets: McpOAuthSecrets): Promise<void> {
  const envelope: Record<string, string> = { __mcpAuth: "oauth" };
  if (secrets.clientSecret) envelope.clientSecret = secrets.clientSecret;
  if (secrets.refreshToken) envelope.refreshToken = secrets.refreshToken;
  try {
    await saveApiKey(mcpSecretAccount(serverId), JSON.stringify(envelope));
  } catch {
    throw new McpError("credentials");
  }
}

export function saveMcpServer(draft: McpServerDraft, signal?: AbortSignal): Promise<McpServer> {
  return mutate(async () => {
    const list = readMcpServers();
    const old = draft.id ? list.find(s => s.id === draft.id) : undefined;
    if (draft.id && (!old || (draft.revision && old.revision !== draft.revision))) throw new McpError("changed");
    const name = draft.name.trim();
    if (!name || name.length > 100) throw new McpError("name");
    if (list.some(s => s.id !== old?.id && s.name.toLowerCase() === name.toLowerCase())) throw new McpError("duplicate");
    if (!old && list.length >= 32) throw new McpError("limit");
    let url: string;
    try { url = endpoint(draft.url.trim()); } catch { throw new McpError("url"); }

    const oldAuth = old ? mcpAuthType(old) : undefined;
    if (draft.authType !== undefined && !["none", "headers", "oauth"].includes(draft.authType)) {
      throw new McpError("oauth_config");
    }
    const targetAuth: McpAuthType = draft.authType
      ?? (draft.oauth !== undefined ? "oauth" : old && oldAuth === "oauth" && draft.headers === undefined ? "oauth" : old ? oldAuth! : "none");

    const id = old?.id ?? crypto.randomUUID();
    const replace = (value: McpServer) => old ? list.map(s => s.id === old.id ? value : s) : [...list, value];

    if (targetAuth === "oauth") {
      if (draft.oauth === undefined) {
        if (!old || oldAuth !== "oauth" || !old.oauth) throw new McpError("oauth_config");
        const urlChanged = old.url !== url;
        const nextOAuth: McpOAuthConfig = urlChanged
          ? {
              ...old.oauth,
              authorized: false,
              expired: false,
              ...(old.oauth.authorizedAt !== undefined ? { authorizedAt: undefined } : {}),
            }
          : old.oauth;
        if (urlChanged) delete nextOAuth.authorizedAt;
        const server: McpServer = {
          id,
          name,
          url,
          enabled: draft.enabled,
          revision: crypto.randomUUID(),
          connectionRevision: urlChanged ? crypto.randomUUID() : connectionRevision(old),
          authType: "oauth",
          oauth: nextOAuth,
        };
        signal?.throwIfAborted();
        if (urlChanged) {
          const oldSecrets = await loadMcpOAuthSecrets(old);
          await persist(replace({ ...server, enabled: false }));
          await writeOAuthSecrets(server.id, {
            ...(oldSecrets.clientSecret ? { clientSecret: oldSecrets.clientSecret } : {}),
          });
          notifyConnectionReset(server.id);
        }
        await persist(replace(server));
        return server;
      }

      const parsed = parseOAuthInput(draft.oauth, false);
      const oldSecrets = old && oldAuth === "oauth" ? await loadMcpOAuthSecrets(old) : {};
      let nextClientSecret: string | undefined;
      let clientSecretChanged = false;
      if (draft.oauth.clientSecret === undefined) {
        nextClientSecret = oldSecrets.clientSecret;
        clientSecretChanged = false;
      } else if (draft.oauth.clientSecret === null) {
        nextClientSecret = undefined;
        clientSecretChanged = oldSecrets.clientSecret !== undefined;
      } else if (typeof draft.oauth.clientSecret === "string") {
        if (/[\r\n]/.test(draft.oauth.clientSecret)) throw new McpError("oauth_config");
        const trimmed = draft.oauth.clientSecret.trim();
        if (!trimmed) {
          nextClientSecret = undefined;
          clientSecretChanged = oldSecrets.clientSecret !== undefined;
        } else {
          nextClientSecret = trimmed;
          clientSecretChanged = oldSecrets.clientSecret !== trimmed;
        }
      } else {
        throw new McpError("oauth_config");
      }

      const oldOAuth = old && oldAuth === "oauth" ? old.oauth : undefined;
      const scopesEqual = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
      const connectionChanged = !old
        || oldAuth !== "oauth"
        || !oldOAuth
        || old.url !== url
        || oldOAuth.clientId !== parsed.clientId
        || !scopesEqual(oldOAuth.scopes, parsed.scopes)
        || oldOAuth.authorizationEndpoint !== parsed.authorizationEndpoint
        || oldOAuth.tokenEndpoint !== parsed.tokenEndpoint
        || oldOAuth.resource !== parsed.resource
        || clientSecretChanged;

      const oauthConfig: McpOAuthConfig = {
        ...parsed,
        hasClientSecret: Boolean(nextClientSecret),
        authorized: connectionChanged ? false : (oldOAuth.authorized ?? false),
        ...(connectionChanged ? {} : oldOAuth.authorizedAt !== undefined ? { authorizedAt: oldOAuth.authorizedAt } : {}),
        expired: connectionChanged ? false : (oldOAuth.expired ?? false),
      };
      const server: McpServer = {
        id,
        name,
        url,
        enabled: draft.enabled,
        revision: crypto.randomUUID(),
        connectionRevision: connectionChanged ? crypto.randomUUID() : connectionRevision(old),
        authType: "oauth",
        oauth: oauthConfig,
      };
      signal?.throwIfAborted();
      if (connectionChanged) {
        await persist(replace({ ...server, enabled: false }));
        await writeOAuthSecrets(server.id, {
          ...(nextClientSecret ? { clientSecret: nextClientSecret } : {}),
        });
        if (old) notifyConnectionReset(server.id);
      }
      await persist(replace(server));
      return server;
    }

    const switchingFromOAuth = oldAuth === "oauth";
    let headers: Record<string, string> | undefined;
    if (!old || draft.headers !== undefined || switchingFromOAuth) {
      try {
        headers = old && !draft.replaceHeaders && !switchingFromOAuth ? await mcpHeaders(old) : {};
        for (const [key, value] of Object.entries(draft.headers ?? {})) {
          for (const existing of Object.keys(headers)) if (existing.toLowerCase() === key.toLowerCase()) delete headers[existing];
          if (value !== null) headers[key] = value;
        }
        headers = parseHeaders(headers);
      } catch { throw new McpError("headers"); }
    }
    const changed = !old || old.url !== url || headers !== undefined || switchingFromOAuth;
    const server: McpServer = {
      id,
      name,
      url,
      enabled: draft.enabled,
      revision: crypto.randomUUID(),
      connectionRevision: changed ? crypto.randomUUID() : connectionRevision(old),
      headerNames: headers ? Object.keys(headers) : old?.headerNames,
      ...(draft.authType ? { authType: draft.authType } : !switchingFromOAuth && old?.authType ? { authType: old.authType } : {}),
    };
    signal?.throwIfAborted();
    if (headers) {
      await persist(replace({ ...server, enabled: false }));
      try { await saveApiKey(mcpSecretAccount(server.id), JSON.stringify(headers)); }
      catch { throw new McpError("credentials"); }
      if (switchingFromOAuth) notifyConnectionReset(server.id);
    }
    await persist(replace(server));
    return server;
  });
}

export async function importMcpServers(raw: string): Promise<void> {
  for (const entry of parseMcpImport(raw)) {
    const old = readMcpServers().find(s => s.name === entry.name);
    if (entry.authType === "oauth") {
      await saveMcpServer({
        name: entry.name,
        url: entry.url,
        authType: "oauth",
        oauth: entry.oauth,
        id: old?.id,
        revision: old?.revision,
        enabled: true,
      });
    } else {
      await saveMcpServer({ ...entry, id: old?.id, revision: old?.revision, enabled: true, replaceHeaders: true });
    }
  }
}
export function toggleMcpServer(id: string, enabled: boolean): Promise<void> {
  return mutate(() => persist(readMcpServers().map(s => s.id === id
    ? { ...s, enabled, connectionRevision: connectionRevision(s), revision: crypto.randomUUID() } : s)));
}
export function removeMcpServer(id: string): Promise<void> {
  return mutate(async () => {
    await persist(readMcpServers().map(s => s.id === id ? { ...s, enabled: false,
      connectionRevision: connectionRevision(s), revision: crypto.randomUUID() } : s));
    const wipe = await clearAllSecrets([mcpSecretAccount(id)]);
    if (wipe.failed) throw new McpError("credentials");
    notifyConnectionReset(id);
    await persist(readMcpServers().filter(s => s.id !== id));
    await (await import("./catalogueDb")).deleteCatalogueRow(id);
  });
}
/** Read header names only for legacy configurations; never return their values to a form. */
export async function mcpHeaderNames(server: McpServer): Promise<string[]> {
  return Object.keys(await mcpHeaders(server));
}
export async function mcpHeaders(server: McpServer): Promise<Record<string, string>> {
  const auth = mcpAuthType(server);
  if (auth === "oauth") throw new McpError("oauth_config");
  const secret = await loadApiKey(mcpSecretAccount(server.id));
  if (auth === "none") {
    if (secret === null) return {};
    const parsed: unknown = JSON.parse(secret);
    if (isObject(parsed) && Object.keys(parsed).length === 0) return {};
    return parseHeaders(parsed);
  }
  if (secret === null) throw new Error("MCP credentials are missing. Import the server configuration again.");
  return parseHeaders(JSON.parse(secret));
}

export async function loadMcpOAuthSecrets(server: McpServer): Promise<McpOAuthSecrets> {
  if (mcpAuthType(server) !== "oauth") return {};
  const secret = await loadApiKey(mcpSecretAccount(server.id));
  if (secret === null) return {};
  try {
    const parsed: unknown = JSON.parse(secret);
    if (!isObject(parsed) || parsed.__mcpAuth !== "oauth") return {};
    return {
      ...(typeof parsed.clientSecret === "string" && parsed.clientSecret ? { clientSecret: parsed.clientSecret } : {}),
      ...(typeof parsed.refreshToken === "string" && parsed.refreshToken ? { refreshToken: parsed.refreshToken } : {}),
    };
  } catch {
    return {};
  }
}

export function saveMcpOAuthSecrets(serverId: string, secrets: McpOAuthSecrets): Promise<void> {
  return mutate(() => writeOAuthSecrets(serverId, secrets));
}

export function updateMcpOAuthState(
  serverId: string,
  expectedConnectionRevision: string,
  patch: {
    authorized?: boolean;
    authorizedAt?: number | undefined;
    expired?: boolean;
    bumpConnectionRevision?: boolean;
  },
): Promise<McpServer | undefined> {
  return mutate(async () => {
    const list = readMcpServers();
    const old = list.find(s => s.id === serverId);
    if (!old || connectionRevision(old) !== expectedConnectionRevision || mcpAuthType(old) !== "oauth" || !old.oauth) {
      return undefined;
    }
    const nextOAuth: McpOAuthConfig = { ...old.oauth };
    if (patch.authorized !== undefined) nextOAuth.authorized = patch.authorized;
    if ("authorizedAt" in patch) {
      if (patch.authorizedAt === undefined) delete nextOAuth.authorizedAt;
      else nextOAuth.authorizedAt = patch.authorizedAt;
    }
    if (patch.expired !== undefined) nextOAuth.expired = patch.expired;

    const updated: McpServer = {
      ...old,
      revision: crypto.randomUUID(),
      connectionRevision: patch.bumpConnectionRevision ? crypto.randomUUID() : connectionRevision(old),
      oauth: nextOAuth,
    };
    await persist(list.map(s => s.id === serverId ? updated : s));
    if (patch.bumpConnectionRevision) notifyConnectionReset(serverId);
    return updated;
  });
}

export function enabledMcpServer(name: string): McpServer {
  const server = readMcpServers().find((s) => s.name === name && s.enabled);
  if (!isMcpEnabled() || !server) throw new Error("MCP server is disabled or missing. Check Settings → AI → Labs.");
  return server;
}
