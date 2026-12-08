import { describe, expect, it } from "vitest";
import {
  collectAssignCommit,
  deltaOf,
  nextBatchDelta,
  rowDisplayState,
  withDelta,
  type AssignDelta,
} from "../collections/assignState";

describe("collectionBatchAssign", () => {
  it("toggles all-in collection between all and remove", () => {
    let changes: Record<string, AssignDelta> = {};
    expect(rowDisplayState(deltaOf(changes, "主线"), 3, 3)).toEqual({
      checked: true,
      indeterminate: false,
    });

    changes = nextBatchDelta(changes, "主线", 3, 3);
    expect(deltaOf(changes, "主线")).toBe("remove");
    expect(rowDisplayState(deltaOf(changes, "主线"), 3, 3)).toEqual({
      checked: false,
      indeterminate: false,
    });

    changes = nextBatchDelta(changes, "主线", 3, 3);
    expect(deltaOf(changes, "主线")).toBeUndefined();
    expect(rowDisplayState(deltaOf(changes, "主线"), 3, 3)).toEqual({
      checked: true,
      indeterminate: false,
    });
  });

  it("toggles none-in collection between none and add", () => {
    let changes: Record<string, AssignDelta> = {};
    expect(rowDisplayState(deltaOf(changes, "番外"), 0, 3)).toEqual({
      checked: false,
      indeterminate: false,
    });

    changes = nextBatchDelta(changes, "番外", 0, 3);
    expect(deltaOf(changes, "番外")).toBe("add");
    expect(rowDisplayState(deltaOf(changes, "番外"), 0, 3)).toEqual({
      checked: true,
      indeterminate: false,
    });

    changes = nextBatchDelta(changes, "番外", 0, 3);
    expect(deltaOf(changes, "番外")).toBeUndefined();
  });

  it("cycles partially-in collection through keep -> add -> remove -> keep", () => {
    let changes: Record<string, AssignDelta> = {};
    expect(rowDisplayState(deltaOf(changes, "共享"), 1, 3)).toEqual({
      checked: false,
      indeterminate: true,
    });

    changes = nextBatchDelta(changes, "共享", 1, 3);
    expect(deltaOf(changes, "共享")).toBe("add");
    expect(rowDisplayState(deltaOf(changes, "共享"), 1, 3)).toEqual({
      checked: true,
      indeterminate: false,
    });

    changes = nextBatchDelta(changes, "共享", 1, 3);
    expect(deltaOf(changes, "共享")).toBe("remove");
    expect(rowDisplayState(deltaOf(changes, "共享"), 1, 3)).toEqual({
      checked: false,
      indeterminate: false,
    });

    changes = nextBatchDelta(changes, "共享", 1, 3);
    expect(deltaOf(changes, "共享")).toBeUndefined();
    expect(rowDisplayState(deltaOf(changes, "共享"), 1, 3)).toEqual({
      checked: false,
      indeterminate: true,
    });
  });

  it("matches collection names case-insensitively", () => {
    let changes: Record<string, AssignDelta> = withDelta({}, "Draft", "add");
    expect(deltaOf(changes, "draft")).toBe("add");
    changes = withDelta(changes, "DRAFT", "remove");
    expect(Object.keys(changes)).toEqual(["DRAFT"]);
    expect(deltaOf(changes, "Draft")).toBe("remove");
  });

  it("collects both add and remove lists including newly created collections", () => {
    let changes: Record<string, AssignDelta> = {};
    changes = nextBatchDelta(changes, "主线", 3, 3); // remove
    changes = nextBatchDelta(changes, "新卷", 0, 3); // add (simulates pendingNew)
    changes = nextBatchDelta(changes, "草稿", 1, 3); // add
    expect(collectAssignCommit(changes)).toEqual({
      add: ["新卷", "草稿"],
      remove: ["主线"],
    });
  });
});
