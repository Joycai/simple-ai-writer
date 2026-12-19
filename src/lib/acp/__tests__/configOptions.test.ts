import { describe, expect, it } from "vitest";
import {
  extractAcpControls,
  formatAcpUsage,
  groupAgyModels,
  patchConfigOptionValue,
} from "../configOptions";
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
];

describe("acp/configOptions", () => {
  it("extracts model and thought level controls", () => {
    const controls = extractAcpControls(SAMPLE_CONFIG);
    expect(controls.currentModel).toBe("gemini-4-neon");
    expect(controls.models).toHaveLength(5);
    expect(controls.currentThoughtLevel).toBe("high");
    expect(controls.thoughtLevels.map((l) => l.value)).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("handles missing configOptions gracefully", () => {
    expect(extractAcpControls(null)).toEqual({
      models: [],
      currentModel: null,
      thoughtLevels: [],
      currentThoughtLevel: null,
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
});
