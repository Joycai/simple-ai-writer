import type { ToolContext } from "../../agent/toolTypes";
import { applyMcpSettings, manageMcpSettings } from "../settingsTool";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../platform", () => ({ IS_TAURI: true }));
const prefs = new Map<string, string>();
const secrets = new Map<string, string>();
const save = vi.fn(async (id: string, value: string) => { secrets.set(id, value); });
const wipe = vi.fn(async (ids: string[]) => { ids.forEach((id) => secrets.delete(id)); return { failed: 0, removed: ids.length }; });
vi.mock("../../prefs", () => ({ readPref: (k: string) => prefs.get(k) ?? null,
  writePref: (k: string, v: string) => prefs.set(k, v), writePrefConfirmed: async (k: string, v: string) => { prefs.set(k, v); } }));
vi.mock("../../keyStore", () => ({ saveApiKey: (...args: [string, string]) => save(...args),
  loadApiKey: async (id: string) => secrets.get(id) ?? null, clearAllSecrets: (ids: string[]) => wipe(ids) }));
import {
  connectionRevision,
  endpoint,
  GOOGLE_SLIDES_MCP_PRESET,
  importMcpServers,
  loadMcpOAuthSecrets,
  mcpAuthType,
  mcpHeaders,
  mcpSecretAccount,
  parseMcpImport,
  readMcpServers,
  removeMcpServer,
  saveMcpOAuthSecrets,
  saveMcpServer,
  updateMcpOAuthState,
} from "../config";
vi.mock("../catalogueDb", () => ({ deleteCatalogueRow: vi.fn(async () => {}) }));
const raw = JSON.stringify({ mcpServers: { images: { url: "http://127.0.0.1:39287/mcp", headers: { Authorization: "Bearer test-secret" } } } });
beforeEach(() => { prefs.clear(); secrets.clear(); vi.clearAllMocks(); });
describe("MCP configuration", () => {
  it("imports the common JSON shape without storing header values in preferences", async () => {
    await importMcpServers(raw);
    expect(readMcpServers()).toHaveLength(1);
    expect(readMcpServers()[0].enabled).toBe(true);
    expect(JSON.stringify([...prefs])).not.toContain("test-secret");
    expect(await mcpHeaders(readMcpServers()[0])).toEqual({ Authorization: "Bearer test-secret" });
  });
  it("updates a server in place and invalidates pending approvals", async () => {
    await importMcpServers(raw); const before = readMcpServers()[0];
    await importMcpServers(raw); const after = readMcpServers()[0];
    expect(after.id).toBe(before.id); expect(after.revision).not.toBe(before.revision);
    expect(readMcpServers()).toHaveLength(1);
  });
  it("keeps a disabled account record when keyring save fails", async () => {
    save.mockRejectedValueOnce(new Error("locked"));
    await expect(importMcpServers(raw)).rejects.toThrow("credentials");
    expect(readMcpServers()[0].enabled).toBe(false);
  });
  it("does not lose the account when keyring deletion fails", async () => {
    await importMcpServers(raw); wipe.mockResolvedValueOnce({ failed: 1, removed: 0 });
    await expect(removeMcpServer(readMcpServers()[0].id)).rejects.toThrow();
    expect(readMcpServers()[0].enabled).toBe(false);
  });
  it("removes credentials before removing their account record", async () => {
    await importMcpServers(raw); await removeMcpServer(readMcpServers()[0].id);
    expect(secrets.size).toBe(0); expect(readMcpServers()).toEqual([]);
  });
  it("rejects stdio, credential URLs, nonlocal plaintext and protocol header overrides", () => {
    for (const url of ["http://example.com/mcp", "https://u:p@example.com/mcp", "https://example.com/mcp?token=x", "file:///tmp/mcp"]) {
      expect(() => endpoint(url)).toThrow();
    }
    expect(() => parseMcpImport('{"mcpServers":{"x":{"command":"npx"}}}')).toThrow();
    expect(() => parseMcpImport(raw.replace("Authorization", "Mcp-Session-Id"))).toThrow();
    expect(() => parseMcpImport("Bearer private-value")).toThrow("Invalid MCP JSON.");
  });
});

describe("MCP editing", () => {
  it("keeps header values out of the form and retains them during rename", async () => {
    const { saveMcpServer, mcpHeaderNames, connectionRevision } = await import("../config");
    await importMcpServers(raw); const before = readMcpServers()[0];
    expect(await mcpHeaderNames(before)).toEqual(["Authorization"]);
    const after = await saveMcpServer({ ...before, name: "renamed" });
    expect(await mcpHeaders(after)).toEqual({ Authorization: "Bearer test-secret" });
    expect(connectionRevision(after)).toBe(connectionRevision(before)); expect(after.revision).not.toBe(before.revision);
  });
  it("patches and removes headers explicitly, invalidating the connection", async () => {
    const { saveMcpServer, connectionRevision } = await import("../config");
    await importMcpServers(raw); const before = readMcpServers()[0];
    const after = await saveMcpServer({ ...before, headers: { Authorization: null, "X-Api-Key": "new-secret" } });
    expect(await mcpHeaders(after)).toEqual({ "X-Api-Key": "new-secret" });
    expect(connectionRevision(after)).not.toBe(connectionRevision(before));
    expect(JSON.stringify([...prefs])).not.toContain("new-secret");
  });
  it("rejects duplicate names and stale editor revisions", async () => {
    const { saveMcpServer } = await import("../config");
    await importMcpServers(raw); const before = readMcpServers()[0];
    await expect(saveMcpServer({ name: "IMAGES", url: before.url, enabled: true, headers: {} })).rejects.toThrow("duplicate");
    await saveMcpServer({ ...before, name: "new" });
    await expect(saveMcpServer({ ...before, name: "stale" })).rejects.toThrow("changed");
  });
  it("serializes additions without losing a service", async () => {
    const { saveMcpServer } = await import("../config");
    await Promise.all(["a", "b"].map(name => saveMcpServer({ name, url: "https://example.com/mcp", enabled: true, headers: {} })));
    expect(readMcpServers().map(s => s.name)).toEqual(["a", "b"]);
  });
});

describe("MCP chat configuration", () => {
  const run = (args: Record<string, unknown>, requestApproval: NonNullable<ToolContext["requestApproval"]>) =>
    manageMcpSettings({ id: "call", name: "manage_mcp_settings", arguments: JSON.stringify(args) },
      { projectPath: "/project", requestApproval } as ToolContext);

  it("lists metadata and leaves a declined addition untouched", async () => {
    await importMcpServers(raw);
    const approve = vi.fn(async () => ({ approved: false as const }));
    const list = await run({ action: "list" }, approve);
    expect(JSON.parse(list.content)).toEqual([{ name: "images", url: "http://127.0.0.1:39287/mcp", enabled: true }]);
    expect(approve).not.toHaveBeenCalled();
    await run({ action: "add", new_name: "new", url: "https://example.com/mcp" }, approve);
    expect(approve).toHaveBeenCalledOnce();
    expect(readMcpServers()).toHaveLength(1);
  });

  it("adds and redirects endpoints disabled while preserving stored headers", async () => {
    await importMcpServers(raw);
    const approve: NonNullable<ToolContext["requestApproval"]> = async proposal => {
      if (proposal.kind !== "mcpSettings") throw new Error("Unexpected proposal");
      return { approved: true, backupPath: await applyMcpSettings(proposal) };
    };
    await run({ action: "add", new_name: "new", url: "https://example.com/mcp" }, approve);
    expect(readMcpServers()[1]).toMatchObject({ name: "new", enabled: false });
    await run({ action: "update", server: "images", url: "https://other.example/mcp" }, approve);
    const updated = readMcpServers()[0];
    expect(updated).toMatchObject({ url: "https://other.example/mcp", enabled: false });
    expect(await mcpHeaders(updated)).toEqual({ Authorization: "Bearer test-secret" });
  });

  it("rejects stale approvals and credential or enable arguments", async () => {
    await importMcpServers(raw);
    await run({ action: "update", server: "images", new_name: "proposed" }, async proposal => {
      if (proposal.kind !== "mcpSettings") throw new Error("Unexpected proposal");
      const server = readMcpServers()[0];
      await saveMcpServer({ ...server, name: "edited in settings" });
      await expect(applyMcpSettings(proposal)).rejects.toThrow("changed");
      return { approved: false };
    });
    const approve = vi.fn();
    await expect(run({ action: "add", new_name: "new", url: "https://example.com/mcp", headers: {} }, approve)).rejects.toThrow();
    await expect(run({ action: "update", server: "edited in settings", disabled: false }, approve)).rejects.toThrow();
    expect(approve).not.toHaveBeenCalled();
    expect(readMcpServers()[0].name).toBe("edited in settings");
  });
});

describe("MCP OAuth configuration", () => {
  const baseDraft = {
    name: GOOGLE_SLIDES_MCP_PRESET.name,
    url: GOOGLE_SLIDES_MCP_PRESET.url,
    enabled: true,
    authType: "oauth" as const,
    oauth: {
      clientId: "client-id-123",
      clientSecret: "client-secret-xyz",
      scopes: GOOGLE_SLIDES_MCP_PRESET.scopes,
      authorizationEndpoint: GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint,
      tokenEndpoint: GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint,
      revocationEndpoint: GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint,
    },
  };

  it("exposes Google Slides preset and isolates OAuth secrets from preferences", async () => {
    expect(GOOGLE_SLIDES_MCP_PRESET.primaryUrl).toBe("https://slidesmcp.googleapis.com/mcp/v1");
    expect(GOOGLE_SLIDES_MCP_PRESET.recommendedScopes).toHaveLength(3);

    const saved = await saveMcpServer(baseDraft);
    expect(mcpAuthType(saved)).toBe("oauth");
    expect(saved.oauth?.hasClientSecret).toBe(true);
    expect(saved.oauth?.authorized).toBe(false);
    expect(JSON.stringify([...prefs])).not.toContain("client-secret-xyz");
    expect(await loadMcpOAuthSecrets(saved)).toEqual({ clientSecret: "client-secret-xyz" });
    await expect(mcpHeaders(saved)).rejects.toThrow("oauth_config");
  });

  it("validates OAuth fields and endpoint pairs", async () => {
    await expect(saveMcpServer({ ...baseDraft, oauth: { ...baseDraft.oauth, clientId: "bad id" } })).rejects.toThrow("oauth_config");
    await expect(saveMcpServer({ ...baseDraft, oauth: { ...baseDraft.oauth, scopes: Array.from({ length: 33 }, (_, i) => `s${i}`) } })).rejects.toThrow("oauth_config");
    await expect(saveMcpServer({ ...baseDraft, oauth: { ...baseDraft.oauth, tokenEndpoint: "" } })).rejects.toThrow("oauth_config");
    await expect(saveMcpServer({ ...baseDraft, oauth: { ...baseDraft.oauth, resource: "http://evil.example/r" } })).rejects.toThrow("oauth_config");
  });

  it("preserves refreshToken on rename/revocation change, and wipes it on connection-affecting edits", async () => {
    const created = await saveMcpServer(baseDraft);
    await saveMcpOAuthSecrets(created.id, { clientSecret: "client-secret-xyz", refreshToken: "refresh-abc" });
    const authorized = (await updateMcpOAuthState(created.id, connectionRevision(created), {
      authorized: true,
      authorizedAt: 1000,
      expired: false,
    }))!;

    // Rename + revocationEndpoint edit keeps refreshToken, authorized, and connectionRevision
    const renamed = await saveMcpServer({
      id: authorized.id,
      revision: authorized.revision,
      name: "Google Slides Renamed",
      url: authorized.url,
      enabled: false,
      authType: "oauth",
      oauth: {
        ...baseDraft.oauth,
        clientSecret: undefined,
        revocationEndpoint: "https://auth.example.com/revoke",
      },
    });
    expect(connectionRevision(renamed)).toBe(connectionRevision(authorized));
    expect(renamed.oauth?.authorized).toBe(true);
    expect(renamed.oauth?.authorizedAt).toBe(1000);
    expect(await loadMcpOAuthSecrets(renamed)).toEqual({
      clientSecret: "client-secret-xyz",
      refreshToken: "refresh-abc",
    });

    // Changing scopes wipes refreshToken and bumps connectionRevision, keeping clientSecret
    const rescoped = await saveMcpServer({
      id: renamed.id,
      revision: renamed.revision,
      name: renamed.name,
      url: renamed.url,
      enabled: true,
      authType: "oauth",
      oauth: {
        ...baseDraft.oauth,
        clientSecret: undefined,
        scopes: [...GOOGLE_SLIDES_MCP_PRESET.recommendedScopes],
      },
    });
    expect(connectionRevision(rescoped)).not.toBe(connectionRevision(renamed));
    expect(rescoped.oauth?.authorized).toBe(false);
    expect(rescoped.oauth?.authorizedAt).toBeUndefined();
    expect(await loadMcpOAuthSecrets(rescoped)).toEqual({ clientSecret: "client-secret-xyz" });

    // Removing clientSecret with null clears it
    const publicClient = await saveMcpServer({
      id: rescoped.id,
      revision: rescoped.revision,
      name: rescoped.name,
      url: rescoped.url,
      enabled: true,
      authType: "oauth",
      oauth: { ...baseDraft.oauth, clientSecret: null, scopes: [...GOOGLE_SLIDES_MCP_PRESET.recommendedScopes] },
    });
    expect(publicClient.oauth?.hasClientSecret).toBe(false);
    expect(await loadMcpOAuthSecrets(publicClient)).toEqual({});
  });

  it("preserves OAuth metadata when manage_mcp_settings renames, and clears refreshToken when URL changes", async () => {
    const created = await saveMcpServer(baseDraft);
    await saveMcpOAuthSecrets(created.id, { clientSecret: "client-secret-xyz", refreshToken: "refresh-abc" });
    await updateMcpOAuthState(created.id, connectionRevision(created), { authorized: true, authorizedAt: 2000 });

    const approve: NonNullable<ToolContext["requestApproval"]> = async (proposal) => {
      if (proposal.kind !== "mcpSettings") throw new Error("Unexpected proposal");
      return { approved: true, backupPath: await applyMcpSettings(proposal) };
    };
    const ctx = { projectPath: "/project", requestApproval: approve } as ToolContext;

    await manageMcpSettings(
      { id: "c1", name: "manage_mcp_settings", arguments: JSON.stringify({ action: "update", server: created.name, new_name: "Slides 2" }) },
      ctx,
    );
    const afterRename = readMcpServers()[0];
    expect(afterRename.oauth?.authorized).toBe(true);
    expect(await loadMcpOAuthSecrets(afterRename)).toEqual({
      clientSecret: "client-secret-xyz",
      refreshToken: "refresh-abc",
    });

    await manageMcpSettings(
      { id: "c2", name: "manage_mcp_settings", arguments: JSON.stringify({ action: "update", server: "Slides 2", url: "https://slidesmcp.googleapis.com/mcp/v2" }) },
      ctx,
    );
    const afterUrl = readMcpServers()[0];
    expect(afterUrl.oauth?.authorized).toBe(false);
    expect(connectionRevision(afterUrl)).not.toBe(connectionRevision(afterRename));
    expect(await loadMcpOAuthSecrets(afterUrl)).toEqual({ clientSecret: "client-secret-xyz" });
  });

  it("parses and imports Google serverUrl + oauth JSON and cleans keyring on removal", async () => {
    const oauthJson = JSON.stringify({
      mcpServers: {
        "google-slides": {
          serverUrl: GOOGLE_SLIDES_MCP_PRESET.primaryUrl,
          oauth: {
            clientId: "g-cid",
            clientSecret: "g-csec",
            scopes: "https://www.googleapis.com/auth/presentations.readonly https://www.googleapis.com/auth/drive.file",
            authorizationEndpoint: GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint,
            tokenEndpoint: GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint,
          },
        },
      },
    });
    const parsed = parseMcpImport(oauthJson);
    expect(parsed[0]).toMatchObject({
      name: "google-slides",
      url: GOOGLE_SLIDES_MCP_PRESET.primaryUrl,
      authType: "oauth",
      oauth: {
        clientId: "g-cid",
        clientSecret: "g-csec",
        scopes: [
          "https://www.googleapis.com/auth/presentations.readonly",
          "https://www.googleapis.com/auth/drive.file",
        ],
      },
    });

    await importMcpServers(oauthJson);
    const server = readMcpServers()[0];
    expect(server.enabled).toBe(true);
    expect(server.authType).toBe("oauth");
    expect(server.oauth?.authorized).toBe(false);
    expect(secrets.has(mcpSecretAccount(server.id))).toBe(true);

    await removeMcpServer(server.id);
    expect(secrets.size).toBe(0);
    expect(readMcpServers()).toEqual([]);

    // Rejects protocol header override even when oauth is present
    expect(() =>
      parseMcpImport(
        JSON.stringify({
          mcpServers: {
            bad: {
              url: "https://example.com/mcp",
              headers: { "Mcp-Session-Id": "123" },
              oauth: { clientId: "cid" },
            },
          },
        }),
      ),
    ).toThrow();
  });

  it("returns empty headers for unauthenticated servers without a keyring entry", async () => {
    const none = await saveMcpServer({ name: "public", url: "https://example.com/mcp", enabled: true });
    secrets.delete(mcpSecretAccount(none.id));
    expect(mcpAuthType(none)).toBe("none");
    expect(await mcpHeaders(none)).toEqual({});
  });
});
