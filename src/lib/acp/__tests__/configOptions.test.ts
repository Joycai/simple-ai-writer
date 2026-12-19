import { describe, expect, it } from "vitest";
import {
  extractAcpControls,
  formatAcpUsage,
  groupAgyModels,
  isElevatedAcpMode,
  patchConfigOptionValue,
} from "../configOptions";
import { getCachedAcpConfigOptions, setCachedAcpConfigOptions } from "../client";
import type { AcpConfigOption } from "../protocol";

const SAMPLE_CONFIG: AcpConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini Neon" },
      { value: "gemini-4-carbon", name: "Gemini Carbon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { value: "custom-model", name: "Custom" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "auto", name: "Auto" },
      { value: "plan", name: "Plan" },
    ],
  },
];

describe("acp/configOptions", () => {
  it("extracts model, thought level, and mode controls", () => {
    const controls = extractAcpControls(SAMPLE_CONFIG);
    expect(controls.currentModel).toBe("gemini-4-neon");
    expect(controls.models).toHaveLength(5);
    expect(controls.currentThoughtLevel).toBe("high");
    expect(controls.thoughtLevels.map((l) => l.value)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(controls.currentMode).toBe("default");
    expect(controls.modes.map((m) => m.value)).toEqual(["default", "accept-edits", "auto", "plan"]);
  });

  it("classifies elevated execution modes conservatively", () => {
    expect(isElevatedAcpMode(null)).toBe(false);
    expect(isElevatedAcpMode(undefined)).toBe(false);
    expect(isElevatedAcpMode("default")).toBe(false);
    expect(isElevatedAcpMode("plan")).toBe(false);
    expect(isElevatedAcpMode("accept-edits")).toBe(true);
    expect(isElevatedAcpMode("auto")).toBe(true);
    expect(isElevatedAcpMode("custom-mode")).toBe(true);
  });

  it("handles missing configOptions gracefully", () => {
    expect(extractAcpControls(null)).toEqual({
      models: [],
      currentModel: null,
      thoughtLevels: [],
      currentThoughtLevel: null,
      modes: [],
      currentMode: null,
    });
  });

  it("groups models into Gemini, Orchestrator, Claude, Other", () => {
    const groups = groupAgyModels(SAMPLE_CONFIG[0].options);
    expect(groups.map((g) => g.label)).toEqual(["Gemini", "Orchestrator", "Claude", "Other"]);
    expect(groups[0].items.map((i) => i.value)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(groups[1].items.map((i) => i.value)).toEqual(["gemini-pro-orchestrator-neon"]);
    expect(groups[2].items.map((i) => i.value)).toEqual(["claude-opus-5-5"]);
    expect(groups[3].items.map((i) => i.value)).toEqual(["custom-model"]);
  });

  it("formats context usage concisely", () => {
    expect(formatAcpUsage(500, 1000)).toBe("500 / 1k");
    expect(formatAcpUsage(12400, 1_048_576)).toBe("12k / 1M");
    expect(formatAcpUsage(1_520_000, 2_000_000)).toBe("1.5M / 2M");
  });

  it("patches config option value immutably", () => {
    const updated = patchConfigOptionValue(SAMPLE_CONFIG, "model", "gemini-4-carbon");
    expect(updated[0].currentValue).toBe("gemini-4-carbon");
    expect(updated[1].currentValue).toBe("high");
    expect(SAMPLE_CONFIG[0].currentValue).toBe("gemini-4-neon");
  });

  it("resets cached execution mode to default so elevated modes never leak into new chats", () => {
    const elevated = patchConfigOptionValue(SAMPLE_CONFIG, "mode", "auto");
    setCachedAcpConfigOptions(elevated);
    const cached = getCachedAcpConfigOptions();
    expect(extractAcpControls(cached).currentMode).toBe("default");
    expect(extractAcpControls(elevated).currentMode).toBe("auto");
    setCachedAcpConfigOptions(null);
    expect(getCachedAcpConfigOptions()).toBeNull();
  });
});
