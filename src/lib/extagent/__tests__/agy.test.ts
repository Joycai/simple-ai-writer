import { describe, expect, it } from "vitest";
import {
  applyExternalDeltaToTurn,
  formatExternalUsage,
  formatQuotaPercent,
  formatQuotaReset,
  lowestQuotaFraction,
  pickAutoAllowOptionId,
} from "../format";
import {
  extractAcpControls,
  groupAgyModels,
  isElevatedAcpMode,
  patchConfigOptionValue,
} from "../drivers/agy/configOptions";
import type { AcpConfigOption } from "../drivers/agy/protocol";
import { acpUpdateToDeltas, extractAcpImageLocations, extractAcpImages } from "../drivers/agy/updates";
import { parseAgyUsageJson, pickAgyQuotaGroup } from "../drivers/agy/usage";
import { TOOL_ARGS_DETAIL_CHARS, TOOL_RESULT_DETAIL_CHARS } from "../../agent/logFormat";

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

describe("agy driver helpers", () => {
  it("extracts model, thought level, and mode controls", () => {
    const controls = extractAcpControls(SAMPLE_CONFIG);
    expect(controls.currentModel).toBe("gemini-4-neon");
    expect(controls.effortKeyLabel).toBe("thought_level");
    expect(controls.models).toHaveLength(5);
    expect(controls.currentThoughtLevel).toBe("high");
    expect(controls.modes.map((m) => m.value)).toEqual(["default", "accept-edits", "auto", "plan"]);
  });

  it("classifies elevated modes conservatively", () => {
    expect(isElevatedAcpMode(null)).toBe(false);
    expect(isElevatedAcpMode("default")).toBe(false);
    expect(isElevatedAcpMode("plan")).toBe(false);
    expect(isElevatedAcpMode("accept-edits")).toBe(true);
    expect(isElevatedAcpMode("auto")).toBe(true);
  });

  it("groups models and patches config options immutably", () => {
    const groups = groupAgyModels(SAMPLE_CONFIG[0].options);
    expect(groups.map((g) => g.label)).toEqual(["Gemini", "Orchestrator", "Claude", "Other"]);
    const updated = patchConfigOptionValue(SAMPLE_CONFIG, "model", "gemini-4-carbon");
    expect(updated[0].currentValue).toBe("gemini-4-carbon");
    expect(SAMPLE_CONFIG[0].currentValue).toBe("gemini-4-neon");
  });

  it("formats context usage concisely", () => {
    expect(formatExternalUsage(500, 1000)).toBe("500 / 1k");
    expect(formatExternalUsage(12400, 1_048_576)).toBe("12k / 1M");
    expect(formatExternalUsage(1_520_000, 2_000_000)).toBe("1.5M / 2M");
  });

  it("converts ACP updates to deltas and projects tool steps", () => {
    const kinds = new Map<string, string>();
    const startDeltas = acpUpdateToDeltas(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Write file",
        kind: "edit",
        locations: [{ path: "notes.md" }],
        status: "in_progress",
      },
      kinds,
    );
    let turn = applyExternalDeltaToTurn({ text: "", log: [] }, startDeltas[0], 100);
    expect(turn.log).toHaveLength(1);
    expect(turn.log[0]).toMatchObject({
      kind: "tool-step",
      step: { name: "Write file", argumentSummary: "edit · notes.md", status: "running" },
    });

    const longResult = "r".repeat(TOOL_RESULT_DETAIL_CHARS + 30);
    const updateDeltas = acpUpdateToDeltas(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        locations: [{ path: "a".repeat(TOOL_ARGS_DETAIL_CHARS + 10) }],
        content: [{ type: "text", text: longResult }],
      },
      kinds,
    );
    for (const d of updateDeltas) {
      turn = applyExternalDeltaToTurn(turn, d, 200);
    }
    expect(turn.log[0]).toMatchObject({
      kind: "tool-step",
      step: { status: "done", argsTruncated: true, resultTruncated: true },
    });
  });

  it("extracts inline images and candidate locations", () => {
    expect(
      extractAcpImages({
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", data: "QUJD", mimeType: "IMAGE/PNG; charset=utf-8" },
      }),
    ).toEqual([{ data: "QUJD", mimeType: "image/png" }]);

    expect(
      extractAcpImageLocations(
        {
          sessionUpdate: "tool_call_update",
          status: "completed",
          kind: "read",
          locations: [{ path: "assets/in.png" }],
        },
        "edit",
      ),
    ).toEqual([]);

    expect(
      extractAcpImageLocations(
        {
          sessionUpdate: "tool_call_update",
          status: "completed",
          locations: [{ path: "assets/cover.png" }],
        },
        "execute",
      ),
    ).toEqual(["assets/cover.png"]);
  });

  it("parses agy usage --json and formats reset durations", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly",
                  window: "weekly",
                  remaining_fraction: 0.0525,
                  reset_time: "2026-12-20T16:52:00Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  name: "5h",
                  window: "5h",
                  remaining_fraction: 0.4,
                  reset_time: "2026-12-19T16:01:57Z",
                },
              ],
            },
          ],
        },
      },
    });
    const quota = parseAgyUsageJson(raw, 100);
    const gemini = pickAgyQuotaGroup(quota, "gemini-4-neon");
    expect(gemini?.name).toBe("Gemini Models");
    expect(lowestQuotaFraction(gemini)).toBeCloseTo(0.0525);
    expect(formatQuotaPercent(0.0525)).toBe("5%");
    const now = Date.parse("2026-12-19T14:34:00Z");
    expect(formatQuotaReset("2026-12-20T16:52:00Z", true, now)).toBe("1 天 2 小时");
    expect(formatQuotaReset("2026-12-19T16:01:57Z", false, now)).toBe("1h 27m");
  });

  it("picks the best auto-allow permission option id", () => {
    expect(
      pickAutoAllowOptionId([
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Allow always", kind: "allow_always" },
      ]),
    ).toBe("always");
    expect(
      pickAutoAllowOptionId([
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ]),
    ).toBe("once");
    expect(
      pickAutoAllowOptionId([
        { optionId: "custom-allow", name: "OK", kind: "allow_custom" },
      ]),
    ).toBe("custom-allow");
    expect(
      pickAutoAllowOptionId([
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ]),
    ).toBeNull();
  });
});
