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

  it("stores per-agent path, sandbox, and default mode prefs independently", () => {
    const agy = makeAgentPrefs("app:acpAgyPath", "app:acpSandbox", true, "app:acpAgyDefaultMode");
    const codex = makeAgentPrefs("app:extCodexPath", "app:extCodexSandbox", true, "app:extCodexDefaultMode");
    expect(agy.isSandbox()).toBe(true);
    expect(codex.isSandbox()).toBe(true);
    expect(agy.getDefaultMode()).toBeNull();
    expect(codex.getDefaultMode()).toBeNull();

    agy.setPath("  /bin/agy  ");
    codex.setPath(" /bin/codex ");
    codex.setSandbox(false);
    agy.setDefaultMode(" auto ");
    codex.setDefaultMode("never");

    expect(agy.getPath()).toBe("/bin/agy");
    expect(codex.getPath()).toBe("/bin/codex");
    expect(agy.isSandbox()).toBe(true);
    expect(codex.isSandbox()).toBe(false);
    expect(agy.getDefaultMode()).toBe("auto");
    expect(codex.getDefaultMode()).toBe("never");

    dist.terminal = false;
    agy.setDefaultMode("default");
    expect(agy.getDefaultMode()).toBe("auto");
  });
});
