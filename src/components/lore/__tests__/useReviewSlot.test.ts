import { describe, expect, it, vi } from "vitest";
import { reviewSlot } from "../useReviewSlot";

vi.mock("../../../stores/projectStore", () => ({ useProjectStore: {} }));

const original = { projectPath: "/a", projectSession: 1 };

describe("knowledge review request lifetime", () => {
  it("claims the slot synchronously and ignores output from a stopped run", () => {
    const slot = reviewSlot(original, () => original);
    const first = slot.begin()!;
    expect(slot.begin()).toBeNull();
    const sink = vi.fn();
    const receive = first.guard(sink);
    receive("before");
    slot.stop();
    const retry = slot.begin()!;
    first.release();
    receive("late");
    expect(first.signal.aborted).toBe(true);
    expect(retry.current()).toBe(true);
    expect(slot.begin()).toBeNull();
    expect(sink).toHaveBeenCalledTimes(1);
    retry.release();
    expect(slot.begin()).not.toBeNull();
  });

  it("dismisses before the exit animation even when credentials arrive later", async () => {
    const slot = reviewSlot(original, () => original);
    const run = slot.begin()!;
    const dispatch = vi.fn();
    const pending = Promise.resolve().then(() => {
      run.signal.throwIfAborted();
      dispatch();
    });
    slot.close();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(slot.begin()).toBeNull();
  });

  it("does not follow another project or a reopened copy of the original", () => {
    let active = original;
    const slot = reviewSlot(original, () => active);
    const run = slot.begin()!;
    active = { projectPath: "/b", projectSession: 2 };
    expect(run.current()).toBe(false);
    active = { projectPath: "/a", projectSession: 3 };
    expect(run.current()).toBe(false);
    run.release();
    expect(slot.begin()).toBeNull();
  });
});
