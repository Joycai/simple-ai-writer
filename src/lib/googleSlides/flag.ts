/**
 * Beta feature gate for the Google Slides lab integration.
 * Off by default; stored via PREF_KEYS in config.db (never localStorage).
 */

import { readPref, writePref } from "../prefs";

const GOOGLE_SLIDES_BETA_KEY = "app:googleSlidesBeta";

export function isGoogleSlidesEnabled(): boolean {
  return readPref(GOOGLE_SLIDES_BETA_KEY) === "true";
}

export function setGoogleSlidesEnabled(enabled: boolean): void {
  writePref(GOOGLE_SLIDES_BETA_KEY, enabled ? "true" : "false");
}
