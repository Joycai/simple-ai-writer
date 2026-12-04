import { describe, expect, it } from "vitest";
import type { WritingFocus } from "../../../stores/openDocument";
import { resolveParallelWritingTarget } from "../parallelWritingTarget";

const file = "/workspace/notes.md";
const focus = (text: string): WritingFocus => ({
  filePath: file, text, settled: true, pendingPath: null,
});
const selection = { selection: "line", range: { from: 0, to: 4 } };

describe("parallel writing result target", () => {
  it("only applies to the original document after the editor settles", () => {
    const current = focus("line");
    expect(resolveParallelWritingTarget({ ...current, settled: false }, file, "line", selection, null)).toBeNull();
    expect(resolveParallelWritingTarget(current, "/workspace/another.md", "line", selection, null)).toBeNull();
    expect(resolveParallelWritingTarget(current, null, "line", selection, null)).toBeNull();
  });

  it("relocates an unchanged unique selection and rejects an ambiguous or edited selection", () => {
    expect(resolveParallelWritingTarget(focus("old line"), file, "line", selection, null))
      .toEqual({ from: 4, to: 8, replace: true });
    expect(resolveParallelWritingTarget(focus("old line and line"), file, "line", selection, null)).toBeNull();
    expect(resolveParallelWritingTarget(focus("new text"), file, "line", selection, null)).toBeNull();
  });

  it("ignores an old offset when an edit moves a different copy of the passage into that range", () => {
    const source = "red line\nline";
    const secondLine = { selection: "line", range: { from: 9, to: 13 } };
    const expand = { mode: "expand", ...secondLine } as const;
    expect(resolveParallelWritingTarget(focus(source), file, source, secondLine, null))
      .toEqual({ from: 9, to: 13, replace: true });
    expect(resolveParallelWritingTarget(focus(source), file, source, null, expand))
      .toEqual({ from: 13, to: 13, replace: false });

    const shifted = focus("abcd\n" + source);
    expect(shifted.text.slice(secondLine.range.from, secondLine.range.to)).toBe(secondLine.selection);
    expect(resolveParallelWritingTarget(shifted, file, source, secondLine, null)).toBeNull();
    expect(resolveParallelWritingTarget(shifted, file, source, null, expand)).toBeNull();
  });

  it("does not relocate to the surviving copy after the original selection is deleted", () => {
    const source = "same\n\nsame";
    const second = { selection: "same", range: { from: 6, to: 10 } };
    const current = focus("same");
    expect(resolveParallelWritingTarget(current, file, source, second, null)).toBeNull();
    expect(resolveParallelWritingTarget(current, file, source, null, { mode: "expand", ...second })).toBeNull();
  });

  it("keeps the generated opening, end or expansion location instead of a new selection", () => {
    const current = focus("old line and ending");
    expect(resolveParallelWritingTarget(current, file, "line", null, { mode: "opening", ...selection }))
      .toEqual({ from: 0, to: 0, replace: false });
    expect(resolveParallelWritingTarget(current, file, "line", null, { mode: "end", ...selection }))
      .toEqual({ from: current.text.length, to: current.text.length, replace: false });
    expect(resolveParallelWritingTarget(current, file, "line", null, { mode: "expand", ...selection }))
      .toEqual({ from: 8, to: 8, replace: false });
    expect(resolveParallelWritingTarget(focus("old line and line"), file, "line", null, { mode: "expand", ...selection }))
      .toBeNull();
  });
});
