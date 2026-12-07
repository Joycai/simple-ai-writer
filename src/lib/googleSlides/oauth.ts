/**
 * Google Desktop OAuth 2.0 (PKCE S256 + loopback redirect) and authenticated
 * HTTP transport.
 *
 * Security invariants:
 * - Refresh tokens live exclusively in the OS keyring (`lib/keyStore`), never
 *   in preferences, logs, or project databases.
 * - Access tokens remain strictly in process memory.
 * - Network calls pass through `lib/http.ts` (`purpose: "googleSlides"`).
 */

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fetch } from "../http";
import { deleteApiKey, loadApiKey, saveApiKey } from "../keyStore";
import {
  GOOGLE_DRIVE_API_BASE,
  GOOGLE_OAUTH_AUTH_URL,
  GOOGLE_OAUTH_REVOKE_URL,
  GOOGLE_OAUTH_TOKEN_URL,
  GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT,
  GOOGLE_SLIDES_SCOPE,
  clearGoogleSlidesAccount,
  readGoogleSlidesAccount,
  resolveOAuthClientConfig,
  writeGoogleSlidesAccount,
  type GoogleAccountInfo,
} from "./config";
import { classifyGoogleApiError, GoogleSlidesError } from "./errors";

interface OAuthLoopbackHandle {
  sessionId: string;
  port: number;
  redirectUri: string;
}

type OAuthCallbackResult =
  | { status: "code"; code: string }
  | { status: "error"; error: string; errorDescription?: string | null }
  | { status: "cancelled" }
  | { status: "timeout" };

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

const REFRESH_MARGIN_MS = 60_000;
const NETWORK_TIMEOUT_MS = 30_000;

let tokenCache: TokenCache | null = null;
let inFlightRefresh: Promise<string> | null = null;
let activeSessionId: string | null = null;

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === "AbortError"
    : err instanceof Error && err.name === "AbortError";
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generateCodeVerifier(byteLength = 48): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function deriveCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

function generateOAuthState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function buildAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}): string {
  const q = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: GOOGLE_SLIDES_SCOPE,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    state: params.state,
    access_type: "offline",
    prompt: "consent select_account",
  });
  return `${GOOGLE_OAUTH_AUTH_URL}?${q.toString()}`;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    return await fetch(url, { ...init, signal: controller.signal }, "googleSlides");
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof Error && err.message.startsWith("PRIVACY_")) {
      throw err;
    }
    if (isAbortError(err)) {
      throw new GoogleSlidesError("network_error", "Request to Google timed out.", { cause: err });
    }
    if (err instanceof GoogleSlidesError) throw err;
    throw new GoogleSlidesError(
      "network_error",
      `Network error contacting Google: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

async function exchangeCodeForTokens(params: {
  clientId: string;
  clientSecret?: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<TokenResponse> {
  const body = new URLSearchParams({
    client_id: params.clientId,
    code: params.code,
    code_verifier: params.codeVerifier,
    grant_type: "authorization_code",
    redirect_uri: params.redirectUri,
  });
  if (params.clientSecret) {
    body.set("client_secret", params.clientSecret);
  }
  const res = await fetchWithTimeout(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw classifyGoogleApiError(res.status, text);
  }
  return JSON.parse(text) as TokenResponse;
}

async function fetchGoogleAccountIdentity(
  accessToken: string,
  clientId: string,
): Promise<GoogleAccountInfo> {
  const url = `${GOOGLE_DRIVE_API_BASE}/about?fields=${encodeURIComponent("user(emailAddress,permissionId,displayName)")}`;
  const res = await fetchWithTimeout(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const text = await res.text();
  if (!res.ok) {
    throw classifyGoogleApiError(res.status, text);
  }
  const parsed = JSON.parse(text) as {
    user?: { emailAddress?: string; permissionId?: string; displayName?: string };
  };
  const email = parsed.user?.emailAddress?.trim() || "Google Account";
  const accountId = parsed.user?.permissionId?.trim() || email;
  return {
    accountId,
    email,
    displayName: parsed.user?.displayName?.trim() || undefined,
    connectedAt: Date.now(),
    clientId,
  };
}

/** Cancel any in-flight browser loopback listener. */
export async function cancelPendingGoogleAuth(): Promise<void> {
  const sid = activeSessionId;
  activeSessionId = null;
  if (!sid) return;
  await invoke("oauth_loopback_cancel", { sessionId: sid }).catch(() => {});
}

/**
 * Run the full Desktop OAuth 2.0 + PKCE flow in the system browser and store
 * the refresh token in the OS keyring.
 */
export async function startGoogleAuth(opts?: { lang?: string }): Promise<GoogleAccountInfo> {
  await cancelPendingGoogleAuth();
  const client = await resolveOAuthClientConfig();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await deriveCodeChallenge(codeVerifier);
  const state = generateOAuthState();

  const handle = await invoke<OAuthLoopbackHandle>("oauth_loopback_start", {
    expectedState: state,
    lang: opts?.lang ?? null,
  });
  activeSessionId = handle.sessionId;

  let callback: OAuthCallbackResult;
  try {
    const authUrl = buildAuthUrl({
      clientId: client.clientId,
      redirectUri: handle.redirectUri,
      codeChallenge,
      state,
    });
    try {
      await openUrl(authUrl);
    } catch (err) {
      await invoke("oauth_loopback_cancel", { sessionId: handle.sessionId }).catch(() => {});
      throw new GoogleSlidesError(
        "browser_open_failed",
        `Could not open system browser for Google authorization: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    callback = await invoke<OAuthCallbackResult>("oauth_loopback_wait", {
      sessionId: handle.sessionId,
    });
  } finally {
    if (activeSessionId === handle.sessionId) {
      activeSessionId = null;
    }
  }

  if (callback.status === "cancelled") {
    throw new GoogleSlidesError("auth_cancelled", "Google authorization was cancelled.");
  }
  if (callback.status === "timeout") {
    throw new GoogleSlidesError("auth_timeout", "Google authorization timed out waiting for browser response.");
  }
  if (callback.status === "error") {
    if (callback.error === "access_denied") {
      throw new GoogleSlidesError("auth_cancelled", "Google authorization was declined in browser.");
    }
    const detail = callback.errorDescription
      ? `${callback.error}: ${callback.errorDescription}`
      : callback.error;
    throw new GoogleSlidesError("api_error", `Google authorization failed (${detail}).`);
  }

  const tokens = await exchangeCodeForTokens({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    code: callback.code,
    codeVerifier,
    redirectUri: handle.redirectUri,
  });

  if (!tokens.access_token) {
    throw new GoogleSlidesError("api_error", "Google OAuth response did not include an access token.");
  }

  const account = await fetchGoogleAccountIdentity(tokens.access_token, client.clientId);
  const existingAccount = readGoogleSlidesAccount();
  const refreshToken = tokens.refresh_token
    ? tokens.refresh_token
    : existingAccount?.accountId === account.accountId
      ? await loadApiKey(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT).catch(() => null)
      : null;
  if (!refreshToken) {
    throw new GoogleSlidesError(
      "api_error",
      "Google OAuth did not return a refresh token. Please disconnect and re-authorize.",
    );
  }

  await saveApiKey(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT, refreshToken);
  tokenCache = {
    accessToken: tokens.access_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
  };
  writeGoogleSlidesAccount(account);
  return account;
}

async function refreshAccessToken(): Promise<string> {
  if (!readGoogleSlidesAccount()) {
    throw new GoogleSlidesError("not_authorized", "Google account is not connected.");
  }
  const refreshToken = await loadApiKey(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT);
  if (!refreshToken) {
    throw new GoogleSlidesError("auth_expired", "Google authorization token is missing from keyring; please reconnect.");
  }
  const client = await resolveOAuthClientConfig();
  const body = new URLSearchParams({
    client_id: client.clientId,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  if (client.clientSecret) {
    body.set("client_secret", client.clientSecret);
  }
  const res = await fetchWithTimeout(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    const classified = classifyGoogleApiError(res.status, text);
    if (res.status === 400 && text.toLowerCase().includes("invalid_grant")) {
      throw new GoogleSlidesError(
        "auth_expired",
        "Google authorization was revoked or expired; please reconnect your account.",
        { status: 400 },
      );
    }
    throw classified;
  }
  const parsed = JSON.parse(text) as TokenResponse;
  if (!parsed.access_token) {
    throw new GoogleSlidesError("auth_expired", "Google refresh response did not return an access token.");
  }
  if (parsed.refresh_token) {
    await saveApiKey(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT, parsed.refresh_token);
  }
  tokenCache = {
    accessToken: parsed.access_token,
    expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000,
  };
  return parsed.access_token;
}

/**
 * Return a valid Bearer access token, refreshing from the OS keyring when
 * near expiry or when forced after a 401.
 */
export async function getAccessToken(opts?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  opts?.signal?.throwIfAborted();
  if (!opts?.forceRefresh && tokenCache && tokenCache.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return tokenCache.accessToken;
  }
  if (opts?.forceRefresh) {
    tokenCache = null;
  }
  if (!inFlightRefresh) {
    inFlightRefresh = refreshAccessToken().finally(() => {
      inFlightRefresh = null;
    });
  }
  return await inFlightRefresh;
}

/**
 * Authenticated fetch to Google Drive / Slides APIs with automatic single-retry
 * on 401 and structured error classification.
 */
export async function googleApiFetch(
  url: string,
  init: RequestInit = {},
  context?: { editUrl?: string; presentationId?: string },
): Promise<Response> {
  const run = async (forceRefresh: boolean): Promise<Response> => {
    const token = await getAccessToken({ forceRefresh, signal: init.signal ?? undefined });
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return await fetchWithTimeout(url, { ...init, headers }, init.signal ?? undefined);
  };

  let res = await run(false);
  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    res = await run(true);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyGoogleApiError(res.status, text, context);
  }
  return res;
}

/**
 * Revoke the Google token remotely (best-effort) and wipe all local credentials.
 * Does not change the Beta toggle (`app:googleSlidesBeta`) or delete project bindings.
 */
export async function disconnectGoogleAccount(): Promise<{ revokedRemotely: boolean }> {
  await cancelPendingGoogleAuth();
  const refreshToken = await loadApiKey(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT).catch(() => null);
  const tokenToRevoke = refreshToken || tokenCache?.accessToken || null;
  let revokedRemotely = false;

  if (tokenToRevoke) {
    try {
      const body = new URLSearchParams({ token: tokenToRevoke });
      const res = await fetchWithTimeout(GOOGLE_OAUTH_REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      await res.body?.cancel().catch(() => {});
      revokedRemotely = res.ok;
    } catch {
      revokedRemotely = false;
    }
  }

  tokenCache = null;
  inFlightRefresh = null;
  await deleteApiKey(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT).catch(() => {});
  clearGoogleSlidesAccount();
  return { revokedRemotely };
}

/** Test-only helper to reset module-level in-memory token state. */
export function resetOAuthStateForTest(): void {
  tokenCache = null;
  inFlightRefresh = null;
  activeSessionId = null;
}
