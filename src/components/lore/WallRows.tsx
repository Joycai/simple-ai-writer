import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import type { LoreEntity } from "../../lib/lore";
import { wallLayout } from "./wallLayout";

interface Props {
  entries: LoreEntity[];
  viewport: HTMLDivElement | null;
  table?: boolean;
  children: (entry: LoreEntity) => ReactNode;
}

const WINDOW_THRESHOLD = 48;

/** Keep a native table / auto-fill grid. Only whole rows are replaced by
 * spacers, leaving each mounted row free to wrap and grow with its content. */
export function WallRows(props: Props) {
  if (props.entries.length <= WINDOW_THRESHOLD) return props.entries.map(props.children);
  return <WindowedRows {...props} />;
}

function WindowedRows({ entries, viewport, table, children }: Props) {
  const sizes = useMemo(() => ({
    width: 0, columns: 1, heights: new Map<number, number>(),
  }), [entries]);
  const [range, setRange] = useState({ start: 0, end: 24, before: 0, after: 0 });
  const { start, end, before, after } = range.start < entries.length
    ? range : { start: 0, end: 24, before: 0, after: 0 };
  useLayoutEffect(() => {
    const panel = viewport;
    if (!panel) return;
    const nodes = Array.from(panel.querySelectorAll<HTMLElement>(
      table ? "tbody tr:not([aria-hidden])" : "[data-lore-card]",
    ));
    const container = nodes[0]?.parentElement;
    if (!container) return;
    const update = () => {
      const style = getComputedStyle(container);
      const columns = table ? 1 : style.gridTemplateColumns.split(" ").length;
      const gap = table ? 0 : parseFloat(style.rowGap) || 0;
      if (sizes.width !== panel.clientWidth || sizes.columns !== columns) {
        sizes.heights.clear();
        sizes.width = panel.clientWidth;
        sizes.columns = columns;
      }
      if (start % columns === 0) {
        for (let i = 0; i < nodes.length; i += columns) {
          const height = Math.max(...nodes.slice(i, i + columns).map(node => node.offsetHeight));
          if (height) sizes.heights.set((start + i) / columns, height);
        }
      }
      const top = panel.getBoundingClientRect().top - container.getBoundingClientRect().top;
      const next = wallLayout(entries.length, columns, table ? 48 : 240, gap,
        sizes.heights, top, panel.clientHeight);
      if (start !== next.start || end !== next.end || before !== next.before || after !== next.after)
        setRange(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    nodes.forEach(node => observer.observe(node));
    panel.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      panel.removeEventListener("scroll", update);
    };
  }, [sizes, entries, table, viewport, start, end, before, after]);

  const spacer = (height: number) => height <= 0 ? null : table
    ? <tr aria-hidden="true" style={{ height }} />
    : <div aria-hidden="true" style={{ height, gridColumn: "1 / -1" }} />;
  return <>{spacer(before)}{entries.slice(start, end).map(children)}{spacer(after)}</>;
}
