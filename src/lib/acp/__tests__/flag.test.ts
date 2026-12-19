import { beforeEach, describe, expect, it, vi } from "vitest";

const prefs = new Map<string, string>();
let allowed = true;

vi.mock("../../prefs", () => ({
  readPref: (k: string) => prefs.get(k) ?? null,
  writePref: (k: string, v: string) => {
    prefs.set(k, v);
  },
}));

vi.mock("../../distribution", () => ({
  terminalAvailable: () => allowed,
}));

import { acpReady, getAgyPath, isAcpEnabled, isAcpSandbox, setAcpEnabled, setAcpSandbox, setAgyPath } from "../flag";

describe("acp/flag", () => {
  beforeEach(() => {
    prefs.clear();
    allowed = true;
  });

  it("defaults off with sandbox on", () => {
    expect(isAcpEnabled()).toBe(false);
    expect(acpReady()).toBe(false);
    expect(isAcpSandbox()).toBe(true);
  });

  it("requires both enabled and non-empty path for acpReady", () => {
    setAcpEnabled(true);
    expect(isAcpEnabled()).toBe(true);
    expect(acpReady()).toBe(false);
    setAgyPath("  /usr/local/bin/agy  ");
    expect(getAgyPath()).toBe("/usr/local/bin/agy");
    expect(acpReady()).toBe(true);
    setAcpSandbox(false);
    expect(isAcpSandbox()).toBe(false);
  });

  it("stays absent on app-store builds", () => {
    allowed = false;
    setAcpEnabled(true);
    setAgyPath("/usr/local/bin/agy");
    expect(isAcpEnabled()).toBe(false);
    expect(acpReady()).toBe(false);
  });
});
