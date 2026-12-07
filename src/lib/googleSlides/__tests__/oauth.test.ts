import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openUrl: vi.fn(),
  fetch: vi.fn(),
  keyring: new Map<string, string>(),
  prefs: new Map<string, string>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("../../http", () => ({ fetch: h.fetch }));
vi.mock("../../keyStore", () => ({
  saveApiKey: vi.fn(async (id: string, key: string) => {
    h.keyring.set(id, key);
  }),
  loadApiKey: vi.fn(async (id: string) => h.keyring.get(id) ?? null),
  deleteApiKey: vi.fn(async (id: string) => {
    h.keyring.delete(id);
  }),
}));
vi.mock("../../prefs", () => ({
  readPref: vi.fn((k: string) => h.prefs.get(k) ?? null),
  writePref: vi.fn((k: string, v: string) => {
    h.prefs.set(k, v);
  }),
  deletePref: vi.fn((k: string) => {
    h.prefs.delete(k);
  }),
}));

import {
  GOOGLE_SLIDES_ACCOUNT_PREF,
  GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT,
  GOOGLE_SLIDES_SCOPE,
  readGoogleSlidesAccount,
  saveCustomOAuthClient,
} from "../config";
import { isGoogleSlidesEnabled, setGoogleSlidesEnabled } from "../flag";
import {
  deriveCodeChallenge,
  disconnectGoogleAccount,
  generateCodeVerifier,
  getAccessToken,
  googleApiFetch,
  resetOAuthStateForTest,
  startGoogleAuth,
} from "../oauth";
import { GoogleSlidesError } from "../errors";

beforeEach(() => {
  h.invoke.mockReset();
  h.openUrl.mockReset();
  h.fetch.mockReset();
  h.keyring.clear();
  h.prefs.clear();
  resetOAuthStateForTest();
});

describe("Google Slides OAuth PKCE & lifecycle", () => {
  it("computes RFC 7636 S256 code_challenge without padding", async () => {
    const verifier = generateCodeVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).not.toMatch(/[+/=]/);
    const challenge = await deriveCodeChallenge(verifier);
    expect(challenge).not.toMatch(/[+/=]/);
    expect(challenge.length).toBe(43);
  });

  it("completes desktop OAuth flow, saves refresh token in keyring, and fetches account identity", async () => {
    await saveCustomOAuthClient("desktop-client-id", "desktop-client-secret");

    let capturedAuthUrl = "";
    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "oauth_loopback_start") {
        return {
          sessionId: "sess-1",
          port: 43210,
          redirectUri: "http://127.0.0.1:43210/callback",
        };
      }
      if (cmd === "oauth_loopback_wait") {
        return { status: "code", code: "auth-code-123" };
      }
      return undefined;
    });
    h.openUrl.mockImplementation(async (url: string) => {
      capturedAuthUrl = url;
    });
    h.fetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "access-1",
            refresh_token: "refresh-secret-1",
            expires_in: 3600,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            user: {
              emailAddress: "author@example.com",
              permissionId: "perm-abc",
              displayName: "Author",
            },
          }),
          { status: 200 },
        ),
      );

    const account = await startGoogleAuth({ lang: "zh-CN" });

    expect(account.email).toBe("author@example.com");
    expect(account.accountId).toBe("perm-abc");
    const parsedUrl = new URL(capturedAuthUrl);
    expect(parsedUrl.searchParams.get("scope")).toBe(GOOGLE_SLIDES_SCOPE);
    expect(parsedUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsedUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:43210/callback");

    expect(h.keyring.get(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT)).toBe("refresh-secret-1");
    const storedAccount = JSON.parse(h.prefs.get(GOOGLE_SLIDES_ACCOUNT_PREF) ?? "{}");
    expect(storedAccount.email).toBe("author@example.com");
    expect(JSON.stringify(storedAccount)).not.toContain("refresh-secret-1");
    expect(JSON.stringify(storedAccount)).not.toContain("access-1");
  });

  it("refreshes access token on 401 and classifies invalid_grant as auth_expired", async () => {
    await saveCustomOAuthClient("client-1", "secret-1");
    h.prefs.set(
      GOOGLE_SLIDES_ACCOUNT_PREF,
      JSON.stringify({ accountId: "p1", email: "a@example.com", connectedAt: 1 }),
    );
    h.keyring.set(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT, "refresh-1");

    h.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "stale-token", expires_in: 3600 }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "fresh-token", expires_in: 3600 }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const res = await googleApiFetch("https://www.googleapis.com/drive/v3/files/abc");
    expect(res.ok).toBe(true);
    expect(await getAccessToken()).toBe("fresh-token");

    // Now simulate revoked refresh token
    h.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    await expect(getAccessToken({ forceRefresh: true })).rejects.toMatchObject({
      name: "GoogleSlidesError",
      code: "auth_expired",
    } satisfies Partial<GoogleSlidesError>);
  });

  it("disconnect revokes token, clears keyring + account state, and leaves Beta toggle untouched", async () => {
    setGoogleSlidesEnabled(true);
    h.prefs.set(
      GOOGLE_SLIDES_ACCOUNT_PREF,
      JSON.stringify({ accountId: "p1", email: "a@example.com", connectedAt: 1 }),
    );
    h.keyring.set(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT, "refresh-1");
    h.fetch.mockResolvedValueOnce(new Response("", { status: 200 }));

    const res = await disconnectGoogleAccount();
    expect(res.revokedRemotely).toBe(true);
    expect(h.keyring.has(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT)).toBe(false);
    expect(readGoogleSlidesAccount()).toBeNull();
    expect(isGoogleSlidesEnabled()).toBe(true);
  });

  it("maps browser cancellation cleanly without leaving half-written credentials", async () => {
    await saveCustomOAuthClient("client-1");
    h.invoke
      .mockResolvedValueOnce({ sessionId: "s1", port: 5000, redirectUri: "http://127.0.0.1:5000/callback" })
      .mockResolvedValueOnce({ status: "cancelled" });
    h.openUrl.mockResolvedValueOnce(undefined);

    await expect(startGoogleAuth()).rejects.toMatchObject({ code: "auth_cancelled" });
    expect(h.keyring.has(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT)).toBe(false);
    expect(readGoogleSlidesAccount()).toBeNull();
  });

  it("does not reuse previous account refresh token or wipe it on identity failure when switching accounts", async () => {
    await saveCustomOAuthClient("client-1", "secret-1");
    h.prefs.set(
      GOOGLE_SLIDES_ACCOUNT_PREF,
      JSON.stringify({ accountId: "acc-old", email: "old@example.com", connectedAt: 1 }),
    );
    h.keyring.set(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT, "old-refresh-token");

    h.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "oauth_loopback_start") {
        return { sessionId: "s-sw", port: 5001, redirectUri: "http://127.0.0.1:5001/callback" };
      }
      if (cmd === "oauth_loopback_wait") {
        return { status: "code", code: "code-switch" };
      }
      return undefined;
    });
    h.openUrl.mockResolvedValue(undefined);

    // 1. Transient failure fetching identity leaves old credentials untouched
    h.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "new-acc", expires_in: 3600 }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    await expect(startGoogleAuth()).rejects.toMatchObject({ name: "GoogleSlidesError" });
    expect(h.keyring.get(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT)).toBe("old-refresh-token");
    expect(readGoogleSlidesAccount()?.accountId).toBe("acc-old");

    // 2. Switching to a different account without a refresh_token refuses to reuse acc-old's token
    h.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "new-acc", expires_in: 3600 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ user: { permissionId: "acc-new", emailAddress: "new@example.com" } }),
          { status: 200 },
        ),
      );
    await expect(startGoogleAuth()).rejects.toMatchObject({ code: "api_error" });
    expect(h.keyring.get(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT)).toBe("old-refresh-token");
    expect(readGoogleSlidesAccount()?.accountId).toBe("acc-old");
  });

  it("propagates PRIVACY_CONSENT_REQUIRED unchanged without wrapping as network_error", async () => {
    await saveCustomOAuthClient("client-1", "secret-1");
    h.prefs.set(
      GOOGLE_SLIDES_ACCOUNT_PREF,
      JSON.stringify({ accountId: "p1", email: "a@example.com", connectedAt: 1 }),
    );
    h.keyring.set(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT, "refresh-1");

    h.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 }),
      )
      .mockRejectedValueOnce(new Error("PRIVACY_CONSENT_REQUIRED: denied"));

    await expect(googleApiFetch("https://www.googleapis.com/drive/v3/files")).rejects.toMatchObject({
      message: "PRIVACY_CONSENT_REQUIRED: denied",
    });
  });
});
