/**
 * Pure scheduling decisions for roleplay's per-agent exclusive work — the
 * roleplay spelling of lib/agent/scheduler, which both this store and the chat
 * assistant's open sessions share (one definition of "who may start next").
 */

import {
  MAX_CONCURRENT_RUNS,
  hasQueuedJob as hasQueuedJobBy,
  nextRunnableJobIndex as nextRunnableJobIndexBy,
} from "../agent/scheduler";

const activeSlots = new Set<string>();
const releaseListeners = new Set<() => void>();

export function activeRoleplaySlotCount(): number {
  return activeSlots.size;
}

export function tryAcquireRoleplaySlot(slotKey: string): boolean {
  if (activeSlots.has(slotKey)) return true;
  if (activeSlots.size >= MAX_CONCURRENT_RUNS) return false;
  activeSlots.add(slotKey);
  return true;
}

export function releaseRoleplaySlot(slotKey: string): void {
  if (!activeSlots.delete(slotKey)) return;
  for (const listener of [...releaseListeners]) {
    try {
      listener();
    } catch (e) {
      console.warn("[roleplay/scheduler] slot release listener failed:", e);
    }
  }
}

export function onRoleplaySlotReleased(listener: () => void): () => void {
  releaseListeners.add(listener);
  return () => {
    releaseListeners.delete(listener);
  };
}

export function resetRoleplaySlotsForTest(): void {
  activeSlots.clear();
}

interface AgentJobLike {
  agentId: string;
}

const byAgent = (job: AgentJobLike) => job.agentId;

export function hasQueuedJob(queue: readonly AgentJobLike[], agentId: string): boolean {
  return hasQueuedJobBy(queue, agentId, byAgent);
}

/**
 * Pick the first queued job whose agent owns neither a generation slot nor a
 * manual-compaction slot. Both operations replace or extend the same wire
 * history, so they must never run together for one agent.
 */
export function nextRunnableJobIndex(
  queue: readonly AgentJobLike[],
  running: readonly string[],
  compacting: readonly string[],
): number {
  return nextRunnableJobIndexBy(queue, running, compacting, byAgent);
}
