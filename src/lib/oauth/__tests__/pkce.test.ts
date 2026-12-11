import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));

import {
  cancelLoopbackSession,
  deriveCodeChallenge,
  generateCodeVerifier,
  generateOAuthState,
  openAuthorizationUrl,
  startLoopbackSession,
  waitLoopbackSession,
  type OAuthCallbackResult,
  type OAuthLoopbackHandle,
} from "../pkce";

beforeEach(() => {
  h.invoke.mockReset();
  h.openUrl.mockReset();
});

describe("OAuth 2.0 PKCE primitives", () => {
  it("generateCodeVerifier produces RFC 7636 URL-safe random verifiers without padding", () => {
    const v1 = generateCodeVerifier();
    const v2 = generateCodeVerifier();

    // 48 bytes base64url = 64 chars (within RFC 7636 43..128 bounds)
    expect(v1.length).toBe(64);
    expect(v1.length).toBeGreaterThanOrEqual(43);
    expect(v1.length).toBeLessThanOrEqual(128);
    expect(v1).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(v1).not.toBe(v2);

    const custom = generateCodeVerifier(32);
    expect(custom.length).toBe(43);
    expect(custom).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("deriveCodeChallenge matches the RFC 7636 Appendix B S256 test vector", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    await expect(deriveCodeChallenge(verifier)).resolves.toBe(expected);
  });

  it("generateOAuthState produces unique URL-safe values without padding", () => {
    const s1 = generateOAuthState();
    const s2 = generateOAuthState();

    // 24 bytes base64url = 32 chars
    expect(s1.length).toBe(32);
    expect(s1).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(s1).not.toBe(s2);

    const custom = generateOAuthState(16);
    expect(custom.length).toBe(22);
    expect(custom).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("OAuth loopback session wrappers", () => {
  it("startLoopbackSession invokes oauth_loopback_start with normalized lang", async () => {
    const handle: OAuthLoopbackHandle = {
      sessionId: "sess-1",
      port: 41234,
      redirectUri: "http://127.0.0.1:41234/callback",
    };
    h.invoke.mockResolvedValue(handle);

    const r1 = await startLoopbackSession("state-abc");
    expect(r1).toEqual(handle);
    expect(h.invoke).toHaveBeenNthCalledWith(1, "oauth_loopback_start", {
      expectedState: "state-abc",
      lang: null,
    });

    await startLoopbackSession("state-xyz", "zh-CN");
    expect(h.invoke).toHaveBeenNthCalledWith(2, "oauth_loopback_start", {
      expectedState: "state-xyz",
      lang: "zh-CN",
    });

    await startLoopbackSession("state-null", null);
    expect(h.invoke).toHaveBeenNthCalledWith(3, "oauth_loopback_start", {
      expectedState: "state-null",
      lang: null,
    });
  });

  it("waitLoopbackSession invokes oauth_loopback_wait with or without timeoutMs", async () => {
    const codeResult: OAuthCallbackResult = { status: "code", code: "abc" };
    const timeoutResult: OAuthCallbackResult = { status: "timeout" };
    h.invoke.mockResolvedValueOnce(codeResult).mockResolvedValueOnce(timeoutResult);

    await expect(waitLoopbackSession("sess-1")).resolves.toEqual(codeResult);
    expect(h.invoke).toHaveBeenNthCalledWith(1, "oauth_loopback_wait", {
      sessionId: "sess-1",
    });

    await expect(waitLoopbackSession("sess-2", 60_000)).resolves.toEqual(timeoutResult);
    expect(h.invoke).toHaveBeenNthCalledWith(2, "oauth_loopback_wait", {
      sessionId: "sess-2",
      timeoutMs: 60_000,
    });
  });

  it("cancelLoopbackSession invokes oauth_loopback_cancel and swallows errors", async () => {
    h.invoke.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("already closed"));

    await expect(cancelLoopbackSession("sess-1")).resolves.toBeUndefined();
    expect(h.invoke).toHaveBeenNthCalledWith(1, "oauth_loopback_cancel", {
      sessionId: "sess-1",
    });

    await expect(cancelLoopbackSession("sess-2")).resolves.toBeUndefined();
    expect(h.invoke).toHaveBeenNthCalledWith(2, "oauth_loopback_cancel", {
      sessionId: "sess-2",
    });
  });

  it("openAuthorizationUrl delegates to plugin-opener openUrl", async () => {
    h.openUrl.mockResolvedValueOnce(undefined);
    await openAuthorizationUrl("https://accounts.example.com/authorize?state=1");
    expect(h.openUrl).toHaveBeenCalledWith("https://accounts.example.com/authorize?state=1");
  });
});
