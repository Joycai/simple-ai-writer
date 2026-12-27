/**
 * Shared Beta gate and per-agent machine-local preference helpers.
 *
 * Only available in direct desktop builds (`terminalAvailable()`). Reuses the
 * existing `app:acpBeta` / `app:acpAgyPath` / `app:acpSandbox` pref keys for
 * seamless backward compatibility.
 */

import { terminalAvailable } from "../distribution";
import { readPref, writePref } from "../prefs";

const BETA_KEY = "app:acpBeta";

export function isExternalAgentBetaEnabled(): boolean {
  return terminalAvailable() && readPref(BETA_KEY) === "1";
}

export function setExternalAgentBetaEnabled(enabled: boolean): void {
  if (!terminalAvailable()) return;
  writePref(BETA_KEY, enabled ? "1" : "0");
}

export function makeAgentPrefs(
  pathKey: string,
  sandboxKey: string,
  defaultSandbox = true,
  defaultModeKey?: string,
) {
  return {
    getPath(): string {
      return (readPref(pathKey) ?? "").trim();
    },
    setPath(path: string): void {
      if (!terminalAvailable()) return;
      writePref(pathKey, path.trim());
    },
    isSandbox(): boolean {
      const raw = readPref(sandboxKey);
      return defaultSandbox ? raw !== "0" : raw === "1";
    },
    setSandbox(on: boolean): void {
      if (!terminalAvailable()) return;
      writePref(sandboxKey, on ? "1" : "0");
    },
    getDefaultMode(): string | null {
      if (!defaultModeKey) return null;
      const raw = (readPref(defaultModeKey) ?? "").trim();
      return raw.length > 0 ? raw : null;
    },
    setDefaultMode(mode: string | null): void {
      if (!terminalAvailable() || !defaultModeKey) return;
      writePref(defaultModeKey, mode?.trim() ?? "");
    },
  };
}
