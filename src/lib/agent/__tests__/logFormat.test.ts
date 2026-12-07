import { describe, expect, it } from "vitest";
import {
  detailTruncated,
  formatDurationShort,
  formatStepSummary,
  formatToolArgs,
  formatToolArgsDetail,
  formatToolArgsDisplay,
  formatToolResult,
} from "../logFormat";

describe("formatToolArgs", () => {
  it("reduces a Windows path argument to its chapter name", () => {
    const raw = JSON.stringify({
      path: "C:\\Users\\reine\\SynologyDrive\\MyDocument\\character design\\MagicalGirlSapphire\\writing\\番外篇.md",
    });
    expect(formatToolArgs(raw)).toBe("番外篇");
  });

  it("reduces a POSIX path the same way", () => {
    expect(formatToolArgs('{"path":"/home/a/project/writing/chapter-01.md"}')).toBe("chapter-01");
  });

  it("shows nothing for a no-argument call", () => {
    expect(formatToolArgs("{}")).toBe("");
    expect(formatToolArgs("")).toBe("");
  });

  it("prefers the identifying key over incidental ones", () => {
    expect(formatToolArgs('{"reason":"checking canon","name":"梅莉"}')).toBe("梅莉");
  });

  it("appends one qualifying detail after the identity", () => {
    expect(formatToolArgs('{"name":"青铜罗盘","facet":"器灵"}')).toBe("青铜罗盘 · 器灵");
  });

  it("falls back to the first renderable value when nothing is recognised", () => {
    expect(formatToolArgs('{"weird":"value"}')).toBe("value");
  });

  it("clips an over-long value", () => {
    const out = formatToolArgs(JSON.stringify({ query: "x".repeat(120) }));
    expect(out).toHaveLength(44);
    expect(out.endsWith("…")).toBe(true);
  });

  it("degrades to a clipped string when the JSON does not parse", () => {
    const out = formatToolArgs('{"path": "C:\\\\Users\\\\reine\\\\Synology');
    expect(out.length).toBeLessThanOrEqual(44);
    expect(out).toContain("path");
  });

  it("counts array arguments rather than dumping them", () => {
    expect(formatToolArgs('{"paths":["a","b","c"]}')).toBe("3");
  });
});

describe("formatToolArgsDetail", () => {
  it("indents the arguments the expanded row shows", () => {
    expect(formatToolArgsDetail('{"name":"青铜罗盘","facet":"器灵"}')).toBe(
      '{\n  "name": "青铜罗盘",\n  "facet": "器灵"\n}',
    );
  });

  it("shows a summary truncated mid-JSON verbatim rather than nothing", () => {
    const raw = '{"path": "C:\\\\Users\\\\reine\\\\Synology';
    expect(formatToolArgsDetail(raw)).toBe(raw);
  });

  it("returns empty for a no-argument call", () => {
    expect(formatToolArgsDetail("{}")).toBe("");
    expect(formatToolArgsDetail("")).toBe("");
  });
});

describe("formatToolResult", () => {
  it("collapses a multi-line result onto one clipped line", () => {
    const raw = "# 番外篇：码头雨夜重逢\n\n耳边传来水声，随后是冰冷的触感。沈舟悠悠醒来。";
    const out = formatToolResult(raw);
    expect(out).not.toContain("\n");
    expect(out.startsWith("番外篇")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(38);
  });

  it("keeps a short result whole", () => {
    expect(formatToolResult("No story memory exists.")).toBe("No story memory exists.");
  });

  it("returns empty for a missing result", () => {
    expect(formatToolResult(undefined)).toBe("");
  });
});

describe("detailTruncated", () => {
  it("trusts the runtime's flag over any length", () => {
    // A short body can still be a cut one (the flag says so)…
    expect(detailTruncated(true, "short", 400)).toBe(true);
    // …and a long body can be complete: pretty-printing re-indents past the
    // cap without losing a character. This is the false positive the flag fixes.
    expect(detailTruncated(false, "x".repeat(500), 400)).toBe(false);
  });

  it("falls back to the length heuristic for pre-flag persisted events", () => {
    expect(detailTruncated(undefined, "x".repeat(400), 400)).toBe(true);
    expect(detailTruncated(undefined, "x".repeat(399), 400)).toBe(false);
  });

  it("never badges a capless block", () => {
    expect(detailTruncated(undefined, "x".repeat(10_000))).toBe(false);
  });
});

describe("formatDurationShort / formatStepSummary / formatToolArgsDisplay", () => {
  it("formats durations cleanly under and over one minute", () => {
    expect(formatDurationShort(4200)).toBe("4.2s");
    expect(formatDurationShort(84_000)).toBe("1m 24s");
  });

  it("localizes replace_all in compact display args", () => {
    expect(formatToolArgsDisplay('{"file":"角色.md","replace_all":true}', true)).toBe("角色 · 全部替换");
    expect(formatToolArgsDisplay('{"file":"角色.md","replace_all":true}', false)).toBe("角色 · replace_all");
  });

  it("translates common English tool receipts into concise Chinese summaries", () => {
    expect(
      formatStepSummary(
        {
          round: 1,
          toolCallId: "1",
          name: "edit_lore",
          argumentSummary: "{}",
          status: "done",
          resultSummary: 'Replaced 2 chars with 2 in foo.md (all 3 occurrences).',
        },
        true,
      ),
    ).toBe("替换 3 处");
    expect(
      formatStepSummary(
        {
          round: 1,
          toolCallId: "2",
          name: "search_lore",
          argumentSummary: "{}",
          status: "done",
          resultSummary: "Found 5 matches across 2 files",
        },
        true,
      ),
    ).toBe("命中 5 处");
  });
});
