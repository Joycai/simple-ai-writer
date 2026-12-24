import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, string>());

vi.mock("../../distribution", () => ({
  terminalAvailable: () => true,
}));

vi.mock("../../prefs", () => ({
  readPref: (k: string) => store.get(k) ?? null,
  writePref: (k: string, v: string) => {
    store.set(k, v);
  },
}));

import { agyDriver } from "../drivers/agy/driver";
import { codexDriver } from "../drivers/codex/driver";

describe("external agent default mode sandbox gate", () => {
  beforeEach(() => {
    store.clear();
  });

  it("allows elevated default mode for agy only while sandbox is enabled", () => {
    expect(agyDriver.getDefaultMode()).toBe("default");

    agyDriver.setDefaultMode("auto");
    expect(agyDriver.getDefaultMode()).toBe("auto");

    agyDriver.setSandbox(false);
    expect(agyDriver.getDefaultMode()).toBe("default");

    // Attempting to save an elevated mode while sandbox is off clamps to default.
    agyDriver.setDefaultMode("accept-edits");
    expect(store.get("app:acpAgyDefaultMode")).toBe("default");

    // Non-elevated mode (`plan`) stays allowed without sandbox.
    agyDriver.setDefaultMode("plan");
    expect(agyDriver.getDefaultMode()).toBe("plan");
  });

  it("allows elevated default mode for codex only while sandbox is enabled", () => {
    expect(codexDriver.getDefaultMode()).toBe("on-request");

    codexDriver.setDefaultMode("never");
    expect(codexDriver.getDefaultMode()).toBe("never");

    codexDriver.setSandbox(false);
    expect(codexDriver.getDefaultMode()).toBe("on-request");

    codexDriver.setDefaultMode("never");
    expect(store.get("app:extCodexDefaultMode")).toBe("on-request");

    codexDriver.setDefaultMode("read-only");
    expect(codexDriver.getDefaultMode()).toBe("read-only");
  });

  it("clamps unknown mode values to safe defaults", () => {
    agyDriver.setDefaultMode("nonexistent");
    expect(store.get("app:acpAgyDefaultMode")).toBe("default");
    expect(agyDriver.getDefaultMode()).toBe("default");

    codexDriver.setDefaultMode("nonexistent");
    expect(store.get("app:extCodexDefaultMode")).toBe("on-request");
    expect(codexDriver.getDefaultMode()).toBe("on-request");
  });
});
