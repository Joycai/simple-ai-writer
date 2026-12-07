/**
 * Non-credential configuration and account metadata for Google Slides.
 *
 * OAuth refresh tokens and custom client secrets stay in the OS keyring via
 * `lib/keyStore`; preferences (`app:googleSlidesClientId`, `app:googleSlidesAccount`)
 * hold only non-secret identifiers and are marked machine-local in `lib/prefs.ts`.
 */

import { deleteApiKey, loadApiKey, saveApiKey } from "../keyStore";
import { deletePref, readPref, writePref } from "../prefs";
import { GoogleSlidesError } from "./errors";

export const GOOGLE_SLIDES_SCOPE = "https://www.googleapis.com/auth/drive.file";

export const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_OAUTH_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
export const GOOGLE_DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
export const GOOGLE_SLIDES_API_BASE = "https://slides.googleapis.com/v1";

const GOOGLE_SLIDES_CLIENT_ID_PREF = "app:googleSlidesClientId";
export const GOOGLE_SLIDES_ACCOUNT_PREF = "app:googleSlidesAccount";

export const GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT = "google-slides:refresh-token";
const GOOGLE_SLIDES_CLIENT_SECRET_ACCOUNT = "google-slides:client-secret";

export interface GoogleAccountInfo {
  accountId: string;
  email: string;
  displayName?: string;
  connectedAt: number;
  clientId?: string;
}

interface OAuthClientConfig {
  clientId: string;
  clientSecret?: string;
  source: "custom" | "builtin";
}

function builtInClientId(): string {
  return (import.meta.env?.VITE_GOOGLE_SLIDES_CLIENT_ID ?? "").trim();
}

function builtInClientSecret(): string {
  return (import.meta.env?.VITE_GOOGLE_SLIDES_CLIENT_SECRET ?? "").trim();
}

export function hasBuiltInOAuthClient(): boolean {
  return builtInClientId().length > 0;
}

export function readCustomClientId(): string {
  return (readPref(GOOGLE_SLIDES_CLIENT_ID_PREF) ?? "").trim();
}

export async function saveCustomOAuthClient(clientId: string, clientSecret?: string): Promise<void> {
  const trimmedId = clientId.trim();
  const trimmedSecret = (clientSecret ?? "").trim();
  if (!trimmedId) {
    await clearCustomOAuthClient();
    return;
  }
  writePref(GOOGLE_SLIDES_CLIENT_ID_PREF, trimmedId);
  if (trimmedSecret) {
    await saveApiKey(GOOGLE_SLIDES_CLIENT_SECRET_ACCOUNT, trimmedSecret);
  }
}

export async function clearCustomOAuthClient(): Promise<void> {
  deletePref(GOOGLE_SLIDES_CLIENT_ID_PREF);
  await deleteApiKey(GOOGLE_SLIDES_CLIENT_SECRET_ACCOUNT);
}

export async function hasStoredCustomClientSecret(): Promise<boolean> {
  const secret = await loadApiKey(GOOGLE_SLIDES_CLIENT_SECRET_ACCOUNT).catch(() => null);
  return typeof secret === "string" && secret.trim().length > 0;
}

export async function resolveOAuthClientConfig(): Promise<OAuthClientConfig> {
  const customId = readCustomClientId();
  if (customId) {
    const customSecret = (await loadApiKey(GOOGLE_SLIDES_CLIENT_SECRET_ACCOUNT))?.trim() || undefined;
    return { clientId: customId, clientSecret: customSecret, source: "custom" };
  }
  const envId = builtInClientId();
  if (envId) {
    const envSecret = builtInClientSecret() || undefined;
    return { clientId: envId, clientSecret: envSecret, source: "builtin" };
  }
  throw new GoogleSlidesError(
    "missing_client_config",
    "Google Desktop OAuth Client ID is not configured. Add one in Settings -> Lab -> Google Slides.",
  );
}

export function readGoogleSlidesAccount(): GoogleAccountInfo | null {
  const raw = readPref(GOOGLE_SLIDES_ACCOUNT_PREF);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GoogleAccountInfo>;
    if (
      typeof parsed.accountId !== "string"
      || !parsed.accountId
      || typeof parsed.email !== "string"
      || !parsed.email
    ) {
      return null;
    }
    return {
      accountId: parsed.accountId,
      email: parsed.email,
      displayName: typeof parsed.displayName === "string" && parsed.displayName ? parsed.displayName : undefined,
      connectedAt: typeof parsed.connectedAt === "number" ? parsed.connectedAt : Date.now(),
      clientId: typeof parsed.clientId === "string" && parsed.clientId ? parsed.clientId : undefined,
    };
  } catch {
    return null;
  }
}

export function writeGoogleSlidesAccount(info: GoogleAccountInfo): void {
  writePref(GOOGLE_SLIDES_ACCOUNT_PREF, JSON.stringify(info));
}

export function clearGoogleSlidesAccount(): void {
  deletePref(GOOGLE_SLIDES_ACCOUNT_PREF);
}

export function isGoogleSlidesAuthorized(): boolean {
  return readGoogleSlidesAccount() !== null;
}

/** Keyring account names owned by Google Slides, for `lib/appReset` to sweep. */
export function googleSlidesSecretAccounts(): string[] {
  const accounts: string[] = [];
  if (readGoogleSlidesAccount()) accounts.push(GOOGLE_SLIDES_REFRESH_TOKEN_ACCOUNT);
  if (readCustomClientId()) accounts.push(GOOGLE_SLIDES_CLIENT_SECRET_ACCOUNT);
  return accounts;
}
