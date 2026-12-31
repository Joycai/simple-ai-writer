import { describe, expect, it } from "vitest";
import type { TaskPreset } from "../presets";
import { proseDisposition, roundPolicy, shouldAskRoundLimit } from "../runtimePolicy";

const writer: TaskPreset = {
  id: "test", maxRounds: 6, finishPolicy: "force-text", tools: ["list_lore_entities"],
};
const collector: TaskPreset = {
  ...writer, finishPolicy: "allow-tool-end", serverTools: "always",
  finalization: { rounds: 2, tools: [], instruction: "Submit" },
};
const cap = {
  round: 6, maxRounds: 6, finalizationStarted: false, researchEnded: false,
  retryingAfterCut: false, extended: false, handoffForced: false,
};

describe("round termination policy", () => {
  it("asks only for an extendable research round, never single-shot or internal retries", () => {
    expect(shouldAskRoundLimit(writer, cap)).toBe(true);
    expect(shouldAskRoundLimit(writer, { ...cap, round: 1, maxRounds: 1 })).toBe(false);
    expect(shouldAskRoundLimit(writer, { ...cap, retryingAfterCut: true })).toBe(false);
    expect(shouldAskRoundLimit({ ...writer, tools: [] }, cap)).toBe(false);
    expect(shouldAskRoundLimit({ ...writer, finishPolicy: "allow-tool-end" }, cap)).toBe(false);
  });

  it("reserves exactly the collector window and re-evaluates it after an extension", () => {
    const start = { ...cap, round: 5 };
    expect(shouldAskRoundLimit(collector, { ...cap, round: 4 })).toBe(false);
    expect(shouldAskRoundLimit(collector, start)).toBe(true);
    expect(shouldAskRoundLimit(collector, { ...start, researchEnded: true })).toBe(false);
    expect(shouldAskRoundLimit(collector, { ...cap, finalizationStarted: true })).toBe(false);
    expect(roundPolicy(collector, start, ["web_search"])).toMatchObject({
      finalizing: true, roundServerTools: undefined,
    });
    expect(roundPolicy(collector, { ...start, extended: true, maxRounds: 8 }, ["web_search"]))
      .toMatchObject({ finalizing: false, roundServerTools: ["web_search"] });
    expect(roundPolicy(collector, { ...start, finalizationStarted: true, maxRounds: 8 }, undefined))
      .toMatchObject({ finalizing: true });
  });

  it("distinguishes mandatory handoff from forced prose and the separate server grant", () => {
    const early = { ...cap, round: 3 };
    const handoff = { ...writer, finishPolicy: "handoff", serverTools: "always" } as const;
    expect(roundPolicy(handoff, early, ["web_search"]).forceHandoff).toBe(false);
    for (const position of [cap, { ...early, handoffForced: true }]) {
      expect(roundPolicy(handoff, position, ["web_search"])).toMatchObject({
        forceHandoff: true, forceTextNotice: false, withholdTools: false, roundServerTools: undefined,
      });
    }
    expect(roundPolicy(writer, cap, ["web_search"])).toMatchObject({
      forceHandoff: false, forceTextNotice: true, withholdTools: true, roundServerTools: undefined,
    });
    expect(roundPolicy({ ...writer, serverTools: "always" }, cap, ["web_search"]).roundServerTools)
      .toEqual(["web_search"]);
    expect(roundPolicy({ ...writer, serverTools: "no-web" }, early, ["web_search", "code_interpreter"])
      .roundServerTools).toEqual(["code_interpreter"]);
  });

  it("requires the plan before early collection, but accepts final prose", () => {
    expect(proseDisposition(collector, false, false)).toEqual({ kind: "require-plan" });
    expect(proseDisposition(collector, true, false)).toEqual({ kind: "begin-collection", rounds: 2 });
    expect(proseDisposition(collector, false, true)).toEqual({ kind: "answer" });
    expect(proseDisposition(writer, true, false)).toEqual({ kind: "answer" });
  });
});
