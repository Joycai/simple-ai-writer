import type { UIEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  nextRef: 0,
  commit: () => {},
}));

vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useCallback: (fn: unknown) => fn,
  useRef: (current: unknown) => (hooks.refs[hooks.nextRef++] ??= { current }),
  useLayoutEffect: (commit: () => void) => { hooks.commit = commit; },
}));

import { useParallelDraftScroll } from "../useParallelDraftScroll";

function scroller() {
  let top = 0;
  const viewport = {
    clientHeight: 100,
    scrollHeight: 400,
    get scrollTop() { return top; },
    set scrollTop(value: number) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
  };
  return viewport;
}

type Scroller = ReturnType<typeof scroller>;
let mounted: Scroller | null = null;
let detach: void | (() => void);
let resize: () => void;

function render(draftId: string, text: string, running: boolean, node: Scroller | null, batchId = "batch") {
  hooks.nextRef = 0;
  const { ref, onScroll } = useParallelDraftScroll(draftId, text, running, batchId);
  if (mounted !== node) {
    detach?.();
    mounted = node;
    detach = ref(node as HTMLDivElement | null);
  }
  hooks.commit();
  return (top: number) => {
    if (!node) throw new Error("No scroll container");
    node.scrollTop = top;
    onScroll({ currentTarget: node } as UIEvent<HTMLDivElement>);
  };
}

beforeEach(() => {
  hooks.refs = [];
  mounted = null;
  detach = undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  detach?.();
  vi.unstubAllGlobals();
});

describe("parallel draft reading position", () => {
  it("starts each completed draft at the top and restores its own position on switch or remount", () => {
    const first = scroller();
    const second = scroller();
    const readFirst = render("first", "first version", false, first);
    expect(first.scrollTop).toBe(0);
    readFirst(80);
    const readSecond = render("second", "second version", false, second);
    expect(second.scrollTop).toBe(0);
    readSecond(100);

    const restored = scroller();
    render("first", "first version", false, restored);
    expect(restored.scrollTop).toBe(80);
    render("first", "first version", false, null);
    const afterConfig = scroller();
    render("first", "first version", false, afterConfig);
    expect(afterConfig.scrollTop).toBe(80);
    render("second", "second version", false, second);
    expect(second.scrollTop).toBe(100);
  });

  it("follows only at the live end, including the final chunk", () => {
    const viewport = scroller();
    const scroll = render("first", "opening", true, viewport);
    expect(viewport.scrollTop).toBe(300);
    scroll(250);
    viewport.scrollHeight = 410;
    render("first", "opening more", true, viewport);
    expect(viewport.scrollTop).toBe(250);

    scroll(310);
    viewport.scrollHeight = 425;
    render("first", "opening more and the ending", false, viewport);
    expect(viewport.scrollTop).toBe(325);
  });

  it("follows text reflow at the live end without moving a reader who scrolled up", () => {
    const viewport = scroller();
    const scroll = render("first", "opening", true, viewport);
    expect(viewport.scrollTop).toBe(300);

    // Narrow the viewport without changing its height or the draft text.
    viewport.scrollHeight = 500;
    resize();
    expect(viewport.scrollTop).toBe(400);

    scroll(250);
    viewport.scrollHeight = 600;
    resize();
    expect(viewport.scrollTop).toBe(250);
  });

  it("opens at the top when the first visible chunk completes the draft", () => {
    const viewport = scroller();
    render("first", "", true, viewport);
    render("first", "all at once", false, viewport);
    expect(viewport.scrollTop).toBe(0);
  });

  it("discards positions when a new batch begins", () => {
    const viewport = scroller();
    const scroll = render("first", "old version", false, viewport);
    scroll(125);
    render("first", "new version", false, viewport, "new batch");
    expect(viewport.scrollTop).toBe(0);
  });

  it("keeps a manually scrolled position when CSS hides the pane during streaming", () => {
    const viewport = scroller();
    const scroll = render("first", "opening", true, viewport);
    scroll(180);
    viewport.clientHeight = 0;
    resize();
    viewport.scrollHeight = 430;
    render("first", "opening more", true, viewport);
    scroll(0); // A hidden pane's reset event should not overwrite its saved position.
    viewport.clientHeight = 100;
    resize();
    expect(viewport.scrollTop).toBe(180);
  });
});
