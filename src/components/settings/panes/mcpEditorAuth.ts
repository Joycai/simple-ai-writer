import type { McpAuthType, saveMcpServer } from "../../../lib/mcp/config";

export type AuthChoice = "oauth" | "bearer" | "custom" | "none";
export type SecretMode = "keep" | "replace" | "remove";
export type Header = { name: string; value: string; saved: boolean; mode: SecretMode };

type AuthPatch = Pick<Parameters<typeof saveMcpServer>[0], "authType" | "oauth" | "headers" | "replaceHeaders">;
type ValidationError = "oauth_config" | "token" | "headers";

interface OAuthFields {
  clientId: string;
  scopesList: string[];
  authEndpoint: string;
  tokenEndpoint: string;
  revokeEndpoint: string;
  resource: string;
  hasSavedSecret: boolean;
  secretMode: SecretMode;
  clientSecret: string;
}

export function oauthPatch(fields: OAuthFields): AuthPatch | ValidationError {
  const { authEndpoint, tokenEndpoint, clientSecret, hasSavedSecret, secretMode } = fields;
  const clientId = fields.clientId.trim();
  if (!clientId || clientId.length > 512 || /\s/.test(clientId)) return "oauth_config";
  if (Boolean(authEndpoint.trim()) !== Boolean(tokenEndpoint.trim())) return "oauth_config";

  // Omission keeps a stored secret. Only an explicit null deletes it.
  let secretPatch: string | null | undefined;
  if (!hasSavedSecret) secretPatch = clientSecret.trim() || undefined;
  else if (secretMode === "remove") secretPatch = null;
  else if (secretMode === "replace") secretPatch = clientSecret.trim() || null;

  return {
    authType: "oauth",
    oauth: {
      clientId,
      scopes: fields.scopesList,
      authorizationEndpoint: authEndpoint.trim() || undefined,
      tokenEndpoint: tokenEndpoint.trim() || undefined,
      revocationEndpoint: fields.revokeEndpoint.trim() || undefined,
      resource: fields.resource.trim() || undefined,
      clientSecret: secretPatch,
    },
  };
}

interface HeaderFields {
  auth: Exclude<AuthChoice, "oauth">;
  existingAuth?: McpAuthType;
  credentialsChanged: boolean;
  hasSavedBearer: boolean;
  bearerMode: "keep" | "replace";
  token: string;
  headers: Header[];
}

export function headerPatch(fields: HeaderFields): AuthPatch | ValidationError {
  const { auth, existingAuth, credentialsChanged, headers } = fields;
  const unchanged = existingAuth !== undefined && !credentialsChanged;
  if (auth === "none") {
    return {
      authType: "none",
      headers: unchanged && existingAuth !== "oauth" ? undefined : {},
      replaceHeaders: true,
    };
  }
  if (auth === "bearer") {
    const keep = unchanged && fields.hasSavedBearer && fields.bearerMode === "keep";
    const token = fields.token.trim();
    if (!keep && (!token || /\s/.test(token))) return "token";
    return {
      authType: "headers",
      headers: keep ? undefined : { Authorization: `Bearer ${token}` },
      replaceHeaders: true,
    };
  }

  const patch: Record<string, string | null> = {};
  if (!unchanged) {
    const names = new Set<string>();
    for (const h of headers) {
      if (!h.name.trim() || names.has(h.name.toLowerCase())) return "headers";
      names.add(h.name.toLowerCase());
      if (h.mode === "keep" && h.saved) continue;
      if (h.mode !== "remove" && !h.value.trim()) return "headers";
      patch[h.name] = h.mode === "remove" ? null : h.value;
    }
  }
  return {
    authType: headers.some(h => h.mode !== "remove") ? "headers" : "none",
    headers: unchanged ? undefined : patch,
    replaceHeaders: false,
  };
}
