import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";

const mocks = vi.hoisted(() => ({
  notifyLocalChange: vi.fn(),
  cleanups: [] as Array<() => void>,
}));

vi.mock("react", () => ({
  useEffect: (fn: () => void | (() => void)) => {
    const cleanup = fn();
    if (typeof cleanup === "function") mocks.cleanups.push(cleanup);
  },
}));

const loreStore = create(() => ({ mutationSeq: 0 }));
const projectStore = create(() => ({
  projectPath: "/project" as string | null,
  customCategories: [] as Array<{ id: string }>,
  categoryExtensions: {} as Record<string, unknown>,
}));
const syncStore = create(() => ({
  phase: "idle" as "idle" | "planning" | "preview" | "running" | "done",
  notifyLocalChange: mocks.notifyLocalChange,
}));

vi.mock("../loreStore", () => ({ useLoreStore: loreStore }));
vi.mock("../projectStore", () => ({ useProjectStore: projectStore }));
vi.mock("../syncStore", () => ({ useSyncStore: syncStore }));

const { useLoreSyncInvalidation } = await import("../../useLoreSyncInvalidation");

describe("useLoreSyncInvalidation", () => {
  beforeEach(() => {
    mocks.notifyLocalChange.mockClear();
    mocks.cleanups.length = 0;
    loreStore.setState({ mutationSeq: 0 });
    projectStore.setState({
      projectPath: "/project",
      customCategories: [],
      categoryExtensions: {},
    });
    syncStore.setState({ phase: "idle" });
  });

  afterEach(() => {
    for (const fn of mocks.cleanups) fn();
    mocks.cleanups.length = 0;
  });

  it("forwards loreStore.mutationSeq increments for the open project", () => {
    useLoreSyncInvalidation();
    loreStore.setState({ mutationSeq: 1 });
    expect(mocks.notifyLocalChange).toHaveBeenCalledTimes(1);
    expect(mocks.notifyLocalChange).toHaveBeenCalledWith("/project");
  });

  it("forwards category schema edits on the same project, including during preview, but ignores running/done", () => {
    useLoreSyncInvalidation();

    projectStore.setState({ customCategories: [{ id: "npc" }] });
    expect(mocks.notifyLocalChange).toHaveBeenCalledTimes(1);
    expect(mocks.notifyLocalChange).toHaveBeenCalledWith("/project");

    syncStore.setState({ phase: "preview" });
    projectStore.setState({ categoryExtensions: { npc: { slots: [] } } });
    expect(mocks.notifyLocalChange).toHaveBeenCalledTimes(2);

    syncStore.setState({ phase: "running" });
    projectStore.setState({ customCategories: [{ id: "item" }] });
    expect(mocks.notifyLocalChange).toHaveBeenCalledTimes(2);

    syncStore.setState({ phase: "done" });
    projectStore.setState({ categoryExtensions: {} });
    expect(mocks.notifyLocalChange).toHaveBeenCalledTimes(2);
  });

  it("does not fire when switching projects or when no project is open", () => {
    useLoreSyncInvalidation();

    projectStore.setState({
      projectPath: "/other",
      customCategories: [{ id: "npc" }],
      categoryExtensions: { npc: { slots: [] } },
    });
    expect(mocks.notifyLocalChange).not.toHaveBeenCalled();

    projectStore.setState({ projectPath: null });
    loreStore.setState({ mutationSeq: 1 });
    expect(mocks.notifyLocalChange).not.toHaveBeenCalled();
  });
});
