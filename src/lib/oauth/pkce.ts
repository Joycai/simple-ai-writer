/**
 * Shared Desktop OAuth 2.0 PKCE (S256) and loopback redirect primitives.
 *
 * Wraps the Rust loopback listener commands (`oauth_loopback_*`) and browser
 * opener so multiple OAuth integrations (e.g. Google Slides, MCP servers) share
 * one verified implementation.
 */

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

export interface OAuthLoopbackHandle {
  sessionId: string;
  port: number;
  redirectUri: string;
}

export type OAuthCallbackResult =
  | { status: "code"; code: string }
  | { status: "error"; error: string; errorDescription?: string | null }
  | { status: "cancelled" }
  | { status: "timeout" };

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Generate a cryptographically random RFC 7636 PKCE code_verifier (base64url, no padding). */
export function generateCodeVerifier(byteLength = 48): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/** Derive the RFC 7636 S256 code_challenge from a code_verifier. */
export async function deriveCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** Generate a cryptographically random OAuth `state` parameter (base64url, no padding). */
export function generateOAuthState(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/** Start a local loopback HTTP listener for an OAuth redirect callback. */
export async function startLoopbackSession(
  expectedState: string,
  lang?: string | null,
): Promise<OAuthLoopbackHandle> {
  return await invoke<OAuthLoopbackHandle>("oauth_loopback_start", {
    expectedState,
    lang: lang ?? null,
  });
}

/** Wait for the browser to hit the loopback callback (or timeout/cancel). */
export async function waitLoopbackSession(
  sessionId: string,
  timeoutMs?: number,
): Promise<OAuthCallbackResult> {
  return await invoke<OAuthCallbackResult>(
    "oauth_loopback_wait",
    timeoutMs !== undefined ? { sessionId, timeoutMs } : { sessionId },
  );
}

/** Best-effort cancel an in-flight loopback OAuth listener. */
export async function cancelLoopbackSession(sessionId: string): Promise<void> {
  await invoke("oauth_loopback_cancel", { sessionId }).catch(() => {});
}

/** Open an OAuth authorization URL in the user's system browser. */
export async function openAuthorizationUrl(url: string): Promise<void> {
  await openUrl(url);
}
