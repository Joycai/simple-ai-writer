import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prefs: new Map<string, string>(),
  secrets: new Map<string, string>(),
  fetch: vi.fn<typeof fetch>(),
  invoke: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock("../../platform", () => ({ IS_TAURI: true }));
vi.mock("../../http", () => ({
  fetch: (...args: Parameters<typeof fetch>) => h.fetch(...args),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("../../prefs", () => ({
  readPref: (k: string) => h.prefs.get(k) ?? null,
  writePref: (k: string, v: string) => { h.prefs.set(k, v); },
  writePrefConfirmed: async (k: string, v: string) => { h.prefs.set(k, v); },
}));
vi.mock("../../keyStore", () => ({
  saveApiKey: vi.fn(async (id: string, value: string) => { h.secrets.set(id, value); }),
  loadApiKey: vi.fn(async (id: string) => h.secrets.get(id) ?? null),
  clearAllSecrets: vi.fn(async (ids: string[]) => {
    ids.forEach((id) => h.secrets.delete(id));
    return { failed: 0, removed: ids.length };
  }),
}));
vi.mock("../catalogueDb", () => ({ deleteCatalogueRow: vi.fn(async () => {}) }));

import {
  connectionRevision,
  GOOGLE_SLIDES_MCP_PRESET,
  loadMcpOAuthSecrets,
  mcpAuthType,
  mcpSecretAccount,
  readMcpServers,
  saveMcpOAuthSecrets,
  saveMcpServer,
  type McpAuthType,
  type McpOAuthConfig,
  type McpOAuthSecrets,
  type McpServer,
} from "../config";
import { McpError, mcpErrorCode } from "../errors";
import {
  authorizeMcpServer,
  cancelPendingMcpAuth,
  clearMcpAccessToken,
  discoverMcpOAuthMetadata,
  disconnectMcpOAuth,
  getMcpAccessToken,
  mcpOAuthPhase,
  resetMcpOAuthStateForTest,
  subscribeMcpOAuth,
  type McpOAuthMetadata,
} from "../oauth";

const jsonRes = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

beforeEach(() => {
  h.prefs.clear();
  h.secrets.clear();
  h.fetch.mockReset();
  h.invoke.mockReset();
  h.openUrl.mockReset();
  resetMcpOAuthStateForTest();
});

describe("MCP OAuth discovery (RFC 9728 + RFC 8414)", () => {
  it("discovers endpoints via direct protected resource metadata and RFC 8414", async () => {
    h.fetch
      .mockResolvedValueOnce(
        jsonRes({
          resource: "https://mcp.example.com/v1/mcp",
          authorization_servers: ["https://auth.example.com/tenant"],
          scopes_supported: ["slides:read", "slides:write"],
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          authorization_endpoint: "https://auth.example.com/tenant/authorize",
          token_endpoint: "https://auth.example.com/tenant/token",
          revocation_endpoint: "https://auth.example.com/tenant/revoke",
        }),
      );

    const meta: McpOAuthMetadata = await discoverMcpOAuthMetadata("https://mcp.example.com/v1/mcp/");
    expect(meta).toEqual({
      authorizationEndpoint: "https://auth.example.com/tenant/authorize",
      tokenEndpoint: "https://auth.example.com/tenant/token",
      revocationEndpoint: "https://auth.example.com/tenant/revoke",
      resource: "https://mcp.example.com/v1/mcp",
      scopesSupported: ["slides:read", "slides:write"],
    });
    expect(h.fetch.mock.calls[0][0]).toBe("https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp");
    expect(h.fetch.mock.calls[1][0]).toBe("https://auth.example.com/.well-known/oauth-authorization-server/tenant");
    expect(h.fetch.mock.calls[0][1]).toMatchObject({ redirect: "error", maxRedirections: 0 });
  });

  it("falls back to 401 WWW-Authenticate resource_metadata and OIDC discovery", async () => {
    h.fetch
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response("unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.example.com/prm.json"' },
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          authorization_servers: ["https://auth.example.com/org"],
        }),
      )
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        jsonRes({
          authorization_endpoint: "https://auth.example.com/org/oauth/authorize",
          token_endpoint: "https://auth.example.com/org/oauth/token",
        }),
      );

    const meta = await discoverMcpOAuthMetadata("https://mcp.example.com/");
    expect(meta.authorizationEndpoint).toBe("https://auth.example.com/org/oauth/authorize");
    expect(meta.tokenEndpoint).toBe("https://auth.example.com/org/oauth/token");
    expect(h.fetch.mock.calls[0][0]).toBe("https://mcp.example.com/.well-known/oauth-protected-resource");
    expect(h.fetch.mock.calls[1][0]).toBe("https://mcp.example.com/");
    expect(h.fetch.mock.calls[2][0]).toBe("https://mcp.example.com/prm.json");
    expect(h.fetch.mock.calls[5][0]).toBe("https://auth.example.com/org/.well-known/openid-configuration");
  });

  it("rejects non-HTTPS authorization servers and redirects as oauth_discovery", async () => {
    h.fetch
      .mockResolvedValueOnce(jsonRes({ authorization_servers: ["http://insecure.example.com"] }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    await expect(discoverMcpOAuthMetadata("https://mcp.example.com/mcp")).rejects.toMatchObject({
      code: "oauth_discovery",
    });

    h.fetch.mockRejectedValueOnce(new Error("PRIVACY_REDIRECT_BLOCKED"));
    h.fetch.mockRejectedValueOnce(new Error("PRIVACY_REDIRECT_BLOCKED"));
    await expect(discoverMcpOAuthMetadata("https://mcp.example.com/mcp")).rejects.toMatchObject({
      code: "oauth_discovery",
    });
  });
});

describe("MCP OAuth PKCE authorization & token lifecycle", () => {
  it("completes Google PKCE flow without resource param and stores refreshToken only in keyring", async () => {
    const server = await saveMcpServer({
      name: GOOGLE_SLIDES_MCP_PRESET.name,
      url: GOOGLE_SLIDES_MCP_PRESET.url,
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "google-client-id",
        clientSecret: "google-client-secret",
        scopes: GOOGLE_SLIDES_MCP_PRESET.scopes,
        authorizationEndpoint: GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint,
        tokenEndpoint: GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint,
        revocationEndpoint: GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint,
      },
    });

    let capturedAuthUrl = "";
    const phases: string[] = [];
    const unsub = subscribeMcpOAuth(() => {
      phases.push(mcpOAuthPhase(server.id).status);
    });

    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "oauth_loopback_start") {
        return { sessionId: "sess-g", port: 44111, redirectUri: "http://127.0.0.1:44111/callback" };
      }
      if (cmd === "oauth_loopback_wait") {
        expect(mcpOAuthPhase(server.id)).toEqual({ status: "authorizing", port: 44111 });
        return { status: "code", code: "code-google-1" };
      }
      return undefined;
    });
    h.openUrl.mockImplementation(async (url: string) => { capturedAuthUrl = url; });
    h.fetch.mockResolvedValueOnce(
      jsonRes({ access_token: "acc-google-1", refresh_token: "ref-google-1", expires_in: 3600 }),
    );

    const updated = await authorizeMcpServer(server, { lang: "zh-CN" });
    unsub();

    expect(phases).toEqual(["authorizing", "idle"]);
    expect(mcpOAuthPhase(server.id)).toEqual({ status: "idle" });

    const authUrl = new URL(capturedAuthUrl);
    expect(authUrl.searchParams.get("client_id")).toBe("google-client-id");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent select_account");
    expect(authUrl.searchParams.has("resource")).toBe(false);
    expect(authUrl.searchParams.get("scope")).toBe(GOOGLE_SLIDES_MCP_PRESET.scopes.join(" "));

    const tokenBody = new URLSearchParams(String(h.fetch.mock.calls[0][1]?.body));
    expect(tokenBody.get("grant_type")).toBe("authorization_code");
    expect(tokenBody.get("client_secret")).toBe("google-client-secret");
    expect(tokenBody.has("resource")).toBe(false);

    const authType: McpAuthType = mcpAuthType(updated);
    expect(authType).toBe("oauth");
    const oauthCfg: McpOAuthConfig | undefined = updated.oauth;
    expect(oauthCfg?.authorized).toBe(true);
    expect(oauthCfg?.expired).toBe(false);
    expect(typeof oauthCfg?.authorizedAt).toBe("number");
    const loadedSecrets: McpOAuthSecrets = await loadMcpOAuthSecrets(updated);
    expect(loadedSecrets).toEqual({
      clientSecret: "google-client-secret",
      refreshToken: "ref-google-1",
    });
    const prefsText = JSON.stringify([...h.prefs]);
    expect(prefsText).not.toContain("acc-google-1");
    expect(prefsText).not.toContain("ref-google-1");
    expect(prefsText).not.toContain("google-client-secret");

    expect(await getMcpAccessToken(updated)).toBe("acc-google-1");
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("includes resource parameter for non-Google OAuth servers", async () => {
    const server = await saveMcpServer({
      name: "RemoteMCP",
      url: "https://mcp.example.com/api",
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "cid-1",
        scopes: ["tools:run"],
        authorizationEndpoint: "https://auth.example.com/authorize",
        tokenEndpoint: "https://auth.example.com/token",
        resource: "https://mcp.example.com/api",
      },
    });

    let capturedAuthUrl = "";
    h.invoke
      .mockResolvedValueOnce({ sessionId: "s-ng", port: 44112, redirectUri: "http://127.0.0.1:44112/cb" })
      .mockResolvedValueOnce({ status: "code", code: "c-1" });
    h.openUrl.mockImplementation(async (u: string) => { capturedAuthUrl = u; });
    h.fetch.mockResolvedValueOnce(jsonRes({ access_token: "acc-ng", refresh_token: "ref-ng", expires_in: 3600 }));

    await authorizeMcpServer(server);
    expect(new URL(capturedAuthUrl).searchParams.get("resource")).toBe("https://mcp.example.com/api");
    const tokenBody = new URLSearchParams(String(h.fetch.mock.calls[0][1]?.body));
    expect(tokenBody.get("resource")).toBe("https://mcp.example.com/api");
  });

  it("maps loopback cancel, timeout, access_denied and avoids leaking token error bodies", async () => {
    const server = await saveMcpServer({
      name: "AuthErrors",
      url: "https://mcp.example.com/mcp",
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "cid",
        authorizationEndpoint: "https://auth.example.com/auth",
        tokenEndpoint: "https://auth.example.com/token",
      },
    });
    h.openUrl.mockResolvedValue(undefined);

    h.invoke
      .mockResolvedValueOnce({ sessionId: "s1", port: 5001, redirectUri: "http://127.0.0.1:5001/cb" })
      .mockResolvedValueOnce({ status: "cancelled" });
    await expect(authorizeMcpServer(server)).rejects.toMatchObject({ code: "oauth_cancelled" });

    h.invoke
      .mockResolvedValueOnce({ sessionId: "s2", port: 5002, redirectUri: "http://127.0.0.1:5002/cb" })
      .mockResolvedValueOnce({ status: "timeout" });
    await expect(authorizeMcpServer(server)).rejects.toMatchObject({ code: "oauth_timeout" });

    h.invoke
      .mockResolvedValueOnce({ sessionId: "s3", port: 5003, redirectUri: "http://127.0.0.1:5003/cb" })
      .mockResolvedValueOnce({ status: "error", error: "access_denied" });
    await expect(authorizeMcpServer(server)).rejects.toMatchObject({ code: "oauth_cancelled" });

    h.invoke
      .mockResolvedValueOnce({ sessionId: "s4", port: 5004, redirectUri: "http://127.0.0.1:5004/cb" })
      .mockResolvedValueOnce({ status: "code", code: "c4" });
    h.fetch.mockResolvedValueOnce(new Response("secret-upstream-detail-leak", { status: 400 }));
    try {
      await authorizeMcpServer(server);
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(McpError);
      expect(mcpErrorCode(error)).toBe("auth");
      expect((error as Error).message).not.toContain("secret-upstream-detail-leak");
    }
  });

  it("cancels pending loopback auth via cancelPendingMcpAuth", async () => {
    const server = await saveMcpServer({
      name: "Cancelable",
      url: "https://mcp.example.com/mcp",
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "cid",
        authorizationEndpoint: "https://auth.example.com/auth",
        tokenEndpoint: "https://auth.example.com/token",
      },
    });
    let resolveWait!: (v: unknown) => void;
    h.invoke.mockImplementation((cmd: string) => {
      if (cmd === "oauth_loopback_start") return Promise.resolve({ sessionId: "s-cancel", port: 44199, redirectUri: "http://127.0.0.1:44199/cb" });
      if (cmd === "oauth_loopback_wait") return new Promise((r) => { resolveWait = r; });
      if (cmd === "oauth_loopback_cancel") {
        resolveWait({ status: "cancelled" });
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    h.openUrl.mockResolvedValue(undefined);

    const pending = authorizeMcpServer(server);
    await vi.waitFor(() => expect(mcpOAuthPhase(server.id)).toEqual({ status: "authorizing", port: 44199 }));
    await cancelPendingMcpAuth(server.id);
    await expect(pending).rejects.toMatchObject({ code: "oauth_cancelled" });
    expect(mcpOAuthPhase(server.id)).toEqual({ status: "idle" });
  });

  it("deduplicates concurrent refreshes, rotates refresh_token, and clears token on invalid_grant", async () => {
    let server = await saveMcpServer({
      name: "Refreshable",
      url: "https://mcp.example.com/mcp",
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "cid",
        clientSecret: "csec",
        authorizationEndpoint: "https://auth.example.com/auth",
        tokenEndpoint: "https://auth.example.com/token",
      },
    });
    await saveMcpOAuthSecrets(server.id, { clientSecret: "csec", refreshToken: "ref-1" });

    // Concurrent refresh deduplication + short expires_in triggers refresh before expiry
    h.fetch.mockResolvedValueOnce(
      jsonRes({ access_token: "acc-1", refresh_token: "ref-2", expires_in: 30 }),
    );
    const [t1, t2] = await Promise.all([getMcpAccessToken(server), getMcpAccessToken(server)]);
    expect(t1).toBe("acc-1");
    expect(t2).toBe("acc-1");
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect((await loadMcpOAuthSecrets(server)).refreshToken).toBe("ref-2");

    // Because expires_in was 30s (< 60s margin), next call silently refreshes
    h.fetch.mockResolvedValueOnce(jsonRes({ access_token: "acc-2", expires_in: 3600 }));
    expect(await getMcpAccessToken(server)).toBe("acc-2");
    expect(h.fetch).toHaveBeenCalledTimes(2);

    // 400 invalid_grant wipes refreshToken while preserving clientSecret, marks expired
    h.fetch.mockResolvedValueOnce(jsonRes({ error: "invalid_grant" }, 400));
    await expect(getMcpAccessToken(server, { forceRefresh: true })).rejects.toMatchObject({
      code: "oauth_reauth",
    });

    server = readMcpServers()[0];
    expect(server.oauth?.authorized).toBe(false);
    expect(server.oauth?.expired).toBe(true);
    expect(await loadMcpOAuthSecrets(server)).toEqual({ clientSecret: "csec" });

    // Subsequent call without refresh token throws oauth_reauth because expired=true
    await expect(getMcpAccessToken(server)).rejects.toMatchObject({ code: "oauth_reauth" });
  });

  it("throws oauth_required when no refreshToken exists and not expired", async () => {
    const server: McpServer = await saveMcpServer({
      name: "Unauth",
      url: "https://mcp.example.com/mcp",
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "cid",
        authorizationEndpoint: "https://auth.example.com/auth",
        tokenEndpoint: "https://auth.example.com/token",
      },
    });
    await expect(getMcpAccessToken(server)).rejects.toMatchObject({ code: "oauth_required" });
  });

  it("disconnects cleanly: revokes best-effort, keeps clientSecret, bumps connectionRevision", async () => {
    const server = await saveMcpServer({
      name: "Google",
      url: GOOGLE_SLIDES_MCP_PRESET.url,
      enabled: true,
      authType: "oauth",
      oauth: {
        clientId: "gid",
        clientSecret: "gsec",
        authorizationEndpoint: GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint,
        tokenEndpoint: GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint,
      },
    });
    await saveMcpOAuthSecrets(server.id, { clientSecret: "gsec", refreshToken: "gref" });

    // Seed memory cache via refresh
    h.fetch.mockResolvedValueOnce(jsonRes({ access_token: "gacc", expires_in: 3600 }));
    expect(await getMcpAccessToken(server)).toBe("gacc");

    // Revocation fails with network error — disconnect still succeeds
    h.fetch.mockRejectedValueOnce(new Error("offline"));
    const prevConnRev = connectionRevision(server);
    await disconnectMcpOAuth(server);

    expect(h.fetch.mock.calls[1][0]).toBe(GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint);
    expect(new URLSearchParams(String(h.fetch.mock.calls[1][1]?.body)).get("token")).toBe("gref");

    const updated = readMcpServers()[0];
    expect(updated.oauth?.authorized).toBe(false);
    expect(updated.oauth?.authorizedAt).toBeUndefined();
    expect(updated.oauth?.expired).toBe(false);
    expect(connectionRevision(updated)).not.toBe(prevConnRev);
    expect(await loadMcpOAuthSecrets(updated)).toEqual({ clientSecret: "gsec" });
    expect(JSON.parse(h.secrets.get(mcpSecretAccount(server.id)) ?? "{}")).toEqual({
      __mcpAuth: "oauth",
      clientSecret: "gsec",
    });

    // Memory cache was cleared too
    clearMcpAccessToken(server.id);
    await expect(getMcpAccessToken(updated)).rejects.toMatchObject({ code: "oauth_required" });
  });
});
