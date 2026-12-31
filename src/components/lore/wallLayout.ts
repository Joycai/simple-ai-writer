/** Row sizes include the CSS gap. Unvisited rows are estimates until mounted. */
export function wallLayout(
  count: number, columns: number, estimate: number, gap: number,
  heights: ReadonlyMap<number, number>, scroll: number, viewport: number,
) {
  const rows = Math.ceil(count / columns);
  const offsets = [0];
  for (let i = 0; i < rows; i++) offsets.push(offsets[i] + (heights.get(i) ?? estimate) + gap);
  const rowAt = (y: number) => {
    let low = 0, high = rows;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (offsets[mid] <= y) low = mid;
      else high = mid;
    }
    return low;
  };
  // Keep adjacent focus targets mounted while native Tab scrolls into view.
  const first = Math.max(0, rowAt(scroll) - 3);
  const after = Math.min(rows, rowAt(scroll + viewport) + 4);
  return {
    start: first * columns,
    end: Math.min(count, after * columns),
    before: Math.max(0, offsets[first] - gap),
    after: Math.max(0, offsets[rows] - offsets[after] - gap),
  };
}
