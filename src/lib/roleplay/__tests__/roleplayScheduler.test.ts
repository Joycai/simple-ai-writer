import { describe, expect, it, vi } from "vitest";
import {
  activeRoleplaySlotCount,
  hasQueuedJob,
  nextRunnableJobIndex,
  onRoleplaySlotReleased,
  releaseRoleplaySlot,
  resetRoleplaySlotsForTest,
  tryAcquireRoleplaySlot,
} from "../scheduler";

const queue = (agentIds: string[]) => agentIds.map((agentId) => ({ agentId }));

describe("roleplay scheduler", () => {
  it("does not start queued work for an agent that is being compacted", () => {
    expect(nextRunnableJobIndex(queue(["lin", "wu"]), [], ["lin"])).toBe(1);
    expect(nextRunnableJobIndex(queue(["lin"]), [], ["lin"])).toBe(-1);
    expect(nextRunnableJobIndex(queue(["lin"]), [], [])).toBe(0);
  });

  it("excludes running and compacting agents through the same decision", () => {
    expect(nextRunnableJobIndex(queue(["lin", "wu", "bei"]), ["lin"], ["wu"])).toBe(2);
    expect(nextRunnableJobIndex(queue(["lin", "wu"]), ["lin"], ["wu"])).toBe(-1);
  });

  it("detects an existing queued job before manual compaction reserves the agent", () => {
    expect(hasQueuedJob(queue(["lin"]), "lin")).toBe(true);
    expect(hasQueuedJob(queue(["lin"]), "wu")).toBe(false);
  });

  it("enforces shared MAX_CONCURRENT_RUNS=3 across solo and story slots and notifies on release", () => {
    resetRoleplaySlotsForTest();
    const onRelease = vi.fn();
    const unsub = onRoleplaySlotReleased(onRelease);
    try {
      expect(tryAcquireRoleplaySlot("solo:rp-1")).toBe(true);
      expect(tryAcquireRoleplaySlot("story:sn-1:sc-shen")).toBe(true);
      expect(tryAcquireRoleplaySlot("solo:rp-2")).toBe(true);
      expect(activeRoleplaySlotCount()).toBe(3);

      // Fourth concurrent run (across solo/story boundary) is blocked.
      expect(tryAcquireRoleplaySlot("story:sn-1:sc-lin")).toBe(false);

      releaseRoleplaySlot("solo:rp-1");
      expect(onRelease).toHaveBeenCalledTimes(1);
      expect(activeRoleplaySlotCount()).toBe(2);
      expect(tryAcquireRoleplaySlot("story:sn-1:sc-lin")).toBe(true);
    } finally {
      unsub();
      resetRoleplaySlotsForTest();
    }
  });

  it("continues notifying downstream listeners when one slot-release listener throws", () => {
    resetRoleplaySlotsForTest();
    const bad = vi.fn(() => { throw new Error("listener boom"); });
    const good = vi.fn();
    const u1 = onRoleplaySlotReleased(bad);
    const u2 = onRoleplaySlotReleased(good);
    try {
      tryAcquireRoleplaySlot("solo:rp-1");
      expect(() => releaseRoleplaySlot("solo:rp-1")).not.toThrow();
      expect(bad).toHaveBeenCalledTimes(1);
      expect(good).toHaveBeenCalledTimes(1);
    } finally {
      u1();
      u2();
      resetRoleplaySlotsForTest();
    }
  });
});
