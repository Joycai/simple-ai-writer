import { describe, expect, it, vi } from "vitest";
import { estimateMessagesTokens } from "../../ai/tokenEstimate";
import type { StreamMessage } from "../../ai/types";
import { includeWorkspaceInstructions } from "../../context/workspaceInstructions";
import { trimHistory } from "../historyTrim";

vi.mock("../../ai/tokenEstimate", { spy: true });

function fixture(n: number, argument = "{}"): StreamMessage[] {
  const history: StreamMessage[] = [
    { role: "system", content: "system" }, { role: "user", content: "question" },
  ];
  for (let i = 0; i < (n - 2) / 2; i++) {
    const id = "t" + i;
    history.push({
      role: "assistant", content: null,
      tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: argument } }],
    }, { role: "tool", tool_call_id: id, content: "x".repeat(512) });
  }
  return history;
}

function projection(size: number) {
  let full = 0;
  let visits = 0;
  return {
    project(messages: readonly StreamMessage[]) {
      if (messages.length === size) full++;
      visits += messages.length;
      return [...messages];
    },
    counts: () => ({ full, visits }),
  };
}

describe("history trimming cost and equivalence", () => {
  if (import.meta.env.VITE_MEASURE_HISTORY === "1") {
    it("reports the synchronous cost independently of setup and assertions", () => {
      function measure(size: number) {
        const history = fixture(size);
        const limit = Math.floor(estimateMessagesTokens(history) / 3);
        const probe = projection(size);
        const start = performance.now();
        const dropped = trimHistory(history, limit, probe.project);
        const ms = performance.now() - start;
        return { size, dropped, ms: ms.toFixed(4), ...probe.counts() };
      }
      measure(100);
      for (const size of [100, 1000, 10000]) {
        for (let i = 0; i < 3; i++) console.log(JSON.stringify(measure(size)));
      }
    });
  }

  it.each([
    [100, 42, 2203],
    [1000, 421, 23063],
    [10000, 4212, 231553],
  ])("retains the baseline cutoff for %i messages using two full projections", (size, dropped, after) => {
    const history = fixture(size);
    const limit = Math.floor(estimateMessagesTokens(history) / 3);
    const probe = projection(size);
    const last = structuredClone(history.slice(-2));
    const first = history[3];
    const estimator = vi.mocked(estimateMessagesTokens).mockClear();
    expect(trimHistory(history, limit, probe.project)).toBe(dropped);
    expect(estimator.mock.calls.filter(([input]) => input.length === size)).toHaveLength(2);
    expect(estimateMessagesTokens(history)).toBe(after);
    expect(probe.counts()).toEqual({ full: 2, visits: size * 2 + dropped });
    expect(history.slice(-2)).toEqual(last);
    expect(history[3]).toBe(first);
    expect(history[3]).toMatchObject({ tool_call_id: "t0" });
    expect(history[3 + (dropped - 1) * 2].content).toContain("dropped");
    expect(history[3 + dropped * 2].content).toBe("x".repeat(512));
  });

  it("uses the same limit on full estimates when forced into the arguments pass", () => {
    const history = fixture(1000, JSON.stringify({ body: "字".repeat(320) }));
    const probe = projection(history.length);
    const last = structuredClone(history.slice(-2));
    expect(trimHistory(history, 1, probe.project)).toBe(996);
    expect(probe.counts().full).toBe(2);
    expect(history.slice(-2)).toEqual(last);
  });

  it("keeps the no-ceiling and within-budget early exits", () => {
    const history = fixture(1000);
    const probe = projection(history.length);
    expect(trimHistory(history, undefined, probe.project)).toBe(0);
    expect(probe.counts().full).toBe(0);
    expect(trimHistory(history, estimateMessagesTokens(history), probe.project)).toBe(0);
    expect(probe.counts().full).toBe(1);
  });

  it.each([true, false])("charges workspace + system override once at an exact cutoff (system=%s)", system => {
    const history = fixture(8);
    if (!system) history.shift();
    const first = system ? 3 : 2;
    const placeholder = [structuredClone(history[first])];
    trimHistory(placeholder, 1);
    const budget = [...history];
    budget[first] = placeholder[0];
    const limit = estimateMessagesTokens(includeWorkspaceInstructions(budget, "rules", "override"));
    const below = structuredClone(history);
    expect(trimHistory(history, limit, undefined, "rules", "override")).toBe(1);
    expect(history).toEqual(budget);
    expect(trimHistory(below, limit - 1, undefined, "rules", "override")).toBe(2);
  });

  it("preserves a multipart system message alongside a prepended workspace override", () => {
    const history = fixture(8);
    history[0] = {
      role: "system",
      content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
    };
    const before = structuredClone(history[0]);
    expect(trimHistory(history, 1, undefined, "rules", "override")).toBe(2);
    expect(history[0]).toEqual(before);
  });

  it("counts each occurrence of a shared message, mutating that object only once", () => {
    const history = fixture(10);
    history[5] = history[3];
    const candidate = structuredClone(history);
    trimHistory([candidate[3]], 1);
    expect(trimHistory(history, estimateMessagesTokens(candidate))).toBe(1);
    expect(history).toEqual(candidate);
  });

  it("does not publish optional cuts if a non-local projection breaks the final estimate", () => {
    const history = fixture(8);
    const before = structuredClone(history);
    const project = (messages: readonly StreamMessage[]) => messages.map((message, i) =>
      i === 0 && messages.length > 1 && messages[3].content !== before[3].content
        ? { ...message, role: "system" as const, content: "new system layer" }
        : message);
    expect(trimHistory(history, 1, project)).toBe(0);
    expect(history).toEqual(before);
  });
});
