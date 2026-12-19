import { beforeEach, describe, expect, it, vi } from "vitest";

const dist = vi.hoisted(() => ({ terminal: true }));
const store = vi.hoisted(() => new Map<string, string>());

vi.mock("../../distribution", () => ({
  terminalAvailable: () => dist.terminal,
}));

vi.mock("../../prefs", () => ({
  readPref: (k: string) => store.get(k) ?? null,
  writePref: (k: string, v: string) => {
    store.set(k, v);
  },
}));

import { isExternalAgentBetaEnabled, makeAgentPrefs, setExternalAgentBetaEnabled } from "../flag";

describe("extagent/flag", () => {
  beforeEach(() => {
    store.clear();
    dist.terminal = true;
  });

  it("gates beta toggle behind terminalAvailable()", () => {
    expect(isExternalAgentBetaEnabled()).toBe(false);
    setExternalAgentBetaEnabled(true);
    expect(isExternalAgentBetaEnabled()).toBe(true);
    dist.terminal = false;
    expect(isExternalAgentBetaEnabled()).toBe(false);
  });

  it("stores per-agent path and sandbox prefs independently", () => {
    const agy = makeAgentPrefs("app:acpAgyPath", "app:acpSandbox", true);
    const codex = makeAgentPrefs("app:extCodexPath", "app:extCodexSandbox", true);
    expect(agy.isSandbox()).toBe(true);
    expect(codex.isSandbox()).toBe(true);

    agy.setPath("  /bin/agy  ");
    codex.setPath(" /bin/codex ");
    codex.setSandbox(false);

    expect(agy.getPath()).toBe("/bin/agy");
    expect(codex.getPath()).toBe("/bin/codex");
    expect(agy.isSandbox()).toBe(true);
    expect(codex.isSandbox()).toBe(false);
  });
});
