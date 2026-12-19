import { describe, expect, it } from "vitest";
import {
  buildCodexControls,
  groupCodexModels,
  isElevatedCodexMode,
  resolveCodexPolicy,
} from "../drivers/codex/controls";
import type { CodexModel } from "../drivers/codex/protocol";
import { parseCodexRateLimits, pickCodexQuotaGroup } from "../drivers/codex/usage";

const SAMPLE_MODELS: CodexModel[] = [
  {
    id: "gpt-5.4-codex",
    model: "gpt-5.4-codex",
    displayName: "GPT-5.4 Codex",
    description: "Primary coding model",
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "medium", description: "Balanced" },
      { reasoningEffort: "high", description: "Deep" },
    ],
    defaultReasoningEffort: "medium",
    isDefault: true,
  },
  {
    id: "gpt-5.4",
    model: "gpt-5.4",
    displayName: "GPT-5.4",
    description: "General model",
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: "minimal", description: "Minimal" },
      { reasoningEffort: "xhigh", description: "Max" },
    ],
    defaultReasoningEffort: "xhigh",
    isDefault: false,
  },
  {
    id: "internal-hidden",
    model: "internal-hidden",
    displayName: "Hidden",
    description: "",
    hidden: true,
    supportedReasoningEfforts: [],
    defaultReasoningEffort: "low",
    isDefault: false,
  },
];

describe("codex driver helpers", () => {
  it("builds controls filtering hidden models and syncing supported efforts", () => {
    const c1 = buildCodexControls(SAMPLE_MODELS, null, null, null);
    expect(c1.currentModel).toBe("gpt-5.4-codex");
    expect(c1.models.map((m) => m.value)).toEqual(["gpt-5.4-codex", "gpt-5.4"]);
    expect(c1.currentThoughtLevel).toBe("medium");
    expect(c1.thoughtLevels.map((l) => l.value)).toEqual(["low", "medium", "high"]);
    expect(c1.currentMode).toBe("on-request");
    expect(c1.effortKeyLabel).toBe("effort");

    const c2 = buildCodexControls(SAMPLE_MODELS, "gpt-5.4", "medium", "read-only");
    expect(c2.currentModel).toBe("gpt-5.4");
    expect(c2.thoughtLevels.map((l) => l.value)).toEqual(["minimal", "xhigh"]);
    expect(c2.currentThoughtLevel).toBe("xhigh");
    expect(c2.currentMode).toBe("read-only");
  });

  it("groups Codex models cleanly", () => {
    const groups = groupCodexModels([
      { value: "gpt-5.4-codex", name: "Codex" },
      { value: "gpt-5.4", name: "GPT-5.4" },
      { value: "custom-x", name: "Custom" },
    ]);
    expect(groups.map((g) => g.label)).toEqual(["Codex", "GPT", "Other"]);
  });

  it("classifies only `never` as elevated mode and resolves sandbox policy", () => {
    expect(isElevatedCodexMode("on-request")).toBe(false);
    expect(isElevatedCodexMode("read-only")).toBe(false);
    expect(isElevatedCodexMode("untrusted")).toBe(false);
    expect(isElevatedCodexMode("never")).toBe(true);

    expect(resolveCodexPolicy("read-only", true, "/proj")).toEqual({
      approvalPolicy: "on-request",
      sandboxMode: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });

    expect(resolveCodexPolicy("on-request", true, "/proj")).toMatchObject({
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/proj"] },
    });

    expect(resolveCodexPolicy("never", false, "/proj")).toEqual({
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it("parses account/rateLimits/read responses into normalized quota groups", () => {
    const quota = parseCodexRateLimits(
      {
        ordinaryUsageAllowed: true,
        rateLimits: null,
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            limitName: "Codex",
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
            secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
          },
        },
      },
      999,
    );
    expect(quota.fetchedAt).toBe(999);
    const group = pickCodexQuotaGroup(quota, "gpt-5.4-codex");
    expect(group?.name).toBe("Codex");
    expect(group?.buckets[0]).toMatchObject({
      window: "5h",
      remainingFraction: 0.75,
    });
    expect(group?.buckets[1]).toMatchObject({
      window: "weekly",
      remainingFraction: 0.4,
    });
  });
});
