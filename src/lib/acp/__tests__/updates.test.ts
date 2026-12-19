import { describe, expect, it } from "vitest";
import { applyAcpSessionUpdate } from "../updates";
import { TOOL_ARGS_DETAIL_CHARS, TOOL_RESULT_DETAIL_CHARS } from "../../agent/logFormat";

describe("applyAcpSessionUpdate", () => {
  it("appends agent_message_chunk text", () => {
    const start = { text: "Hello ", log: [] };
    const next = applyAcpSessionUpdate(start, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "world" },
    });
    expect(next.text).toBe("Hello world");
    expect(next.log).toEqual([]);
  });

  it("creates and updates a tool-step in place", () => {
    const t0 = applyAcpSessionUpdate(
      { text: "", log: [] },
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Write file",
        kind: "edit",
        locations: [{ path: "notes.md" }],
        status: "in_progress",
      },
      100,
    );
    expect(t0.log).toHaveLength(1);
    expect(t0.log[0]).toMatchObject({
      kind: "tool-step",
      step: {
        round: 1,
        toolCallId: "tc-1",
        name: "Write file",
        argumentSummary: "edit · notes.md",
        argsTruncated: false,
        status: "running",
      },
    });

    const t1 = applyAcpSessionUpdate(
      t0,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "done!" } }],
      },
      200,
    );
    expect(t1.log).toHaveLength(1);
    expect(t1.log[0]).toMatchObject({
      kind: "tool-step",
      step: {
        toolCallId: "tc-1",
        name: "Write file",
        argumentSummary: "edit · notes.md",
        status: "done",
        resultSummary: "done!",
        resultTruncated: false,
      },
    });
  });

  it("maps failed status and records truncation flags", () => {
    const longPath = "a".repeat(TOOL_ARGS_DETAIL_CHARS + 20);
    const longResult = "r".repeat(TOOL_RESULT_DETAIL_CHARS + 30);
    const t0 = applyAcpSessionUpdate(
      { text: "", log: [] },
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-2",
        kind: "execute",
        locations: [{ path: longPath }],
      },
    );
    const t1 = applyAcpSessionUpdate(t0, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-2",
      status: "failed",
      content: [{ type: "text", text: longResult }],
    });
    expect(t1.log[0]).toMatchObject({
      kind: "tool-step",
      step: {
        status: "error",
        argsTruncated: true,
        resultTruncated: true,
      },
    });
    if (t1.log[0].kind === "tool-step") {
      expect(t1.log[0].step.argumentSummary).toHaveLength(TOOL_ARGS_DETAIL_CHARS);
      expect(t1.log[0].step.resultSummary).toHaveLength(TOOL_RESULT_DETAIL_CHARS);
    }
  });

  it("ignores unknown / noisy update kinds", () => {
    const start = { text: "keep", log: [] };
    expect(applyAcpSessionUpdate(start, { sessionUpdate: "available_commands_update" })).toBe(start);
    expect(applyAcpSessionUpdate(start, { sessionUpdate: "usage_update", used: 10 })).toBe(start);
  });
});
