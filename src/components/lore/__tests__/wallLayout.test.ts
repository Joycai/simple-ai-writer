import { expect, it } from "vitest";
import { wallLayout } from "../wallLayout";

it("keeps whole rows and neighboring Tab targets across viewport widths", () => {
  for (const columns of [1, 2, 3, 7]) {
    const heights = new Map([[0, 44], [1, 132], [12, 2048]]);
    const layout = (top: number) => wallLayout(10000, columns, 100, 10, heights, top, 600);
    expect(layout(0).start).toBe(0);
    const middle = layout(2620);
    expect(middle.start).toBe(9 * columns);
    expect(middle.end).toBe(16 * columns);
    expect(middle.before).toBe(9 * 110 - 24 - 10);
    const last = layout(2000000);
    expect(last.end).toBe(10000);
    expect(last.after).toBe(0);
    expect(last.start % columns).toBe(0);
  }
});

it("retains space for all unmounted rows without counting the boundary gap twice", () => {
  const { start, end, before, after } = wallLayout(10001, 2, 90, 10, new Map(), 1000, 400);
  expect([start, end]).toEqual([14, 36]);
  expect(before + 10 + (end - start) / 2 * 100 + after).toBe(5001 * 100 - 10);
});
