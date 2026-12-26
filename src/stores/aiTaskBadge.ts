import { invoke } from "@tauri-apps/api/core";
import { hasAiActivity, subscribeAiActivity } from "../lib/aiActivity";
import { useAgentStore } from "./agentStore";
import { useAiTaskStore } from "./aiTaskStore";
import { useBatchStore } from "./batchStore";
import { useConsistencyStore } from "./consistencyStore";
import { useDigestStore } from "./digestStore";
import { useImageStore } from "./imageStore";
import { useMemoryStore } from "./memoryStore";
import { useOutputRecoveryStore } from "./outputRecoveryStore";
import { useRoleplayStore } from "./roleplayStore";
import { hasActiveStoryRuns, useStoryRoleplayStore } from "./storyRoleplayStore";

const RETRY_DELAYS_MS = [100, 500, 1500];

function isAiRunning(): boolean {
  const chat = useAgentStore.getState();
  const roleplay = useRoleplayStore.getState();
  const task = useAiTaskStore.getState();
  const memory = useMemoryStore.getState();
  const waiting = new Set<AbortSignal>();
  for (const card of [
    ...chat.pending, ...chat.pendingPlans, ...chat.pendingQuestions,
    ...chat.pendingRoundLimits, ...chat.pendingTruncations,
  ]) {
    if (card.runId instanceof AbortController) waiting.add(card.runId.signal);
  }
  const active = (controller: AbortController | null | undefined) =>
    !!controller && !controller.signal.aborted && !waiting.has(controller.signal);

  return (task.isRunning && active(task.abortController))
    || chat.runningChats.some((id) => active(chat.chatAborts[id]))
    || roleplay.running.some((id) => active(roleplay.aborts[id]))
    || hasActiveStoryRuns(waiting)
    || chat.compactingChats.length > 0
    || roleplay.compacting.length > 0
    || useImageStore.getState().running
    || useBatchStore.getState().running
    || active(useConsistencyStore.getState().abortController)
    || memory.isGenerating || memory.chapterGen !== null
    || useDigestStore.getState().gen !== null
    || useOutputRecoveryStore.getState().running !== null
    || hasAiActivity(waiting);
}

/** Installed once from the app entry point, independent of the visible panel. */
export function installAiTaskBadge(): void {
  let scheduled = false;
  let writing = false;
  let requested = false;
  let sent: boolean | undefined;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  async function publish() {
    writing = true;
    try {
      while (sent !== requested) {
        const next = requested;
        try {
          await invoke("set_ai_task_badge", { visible: next });
          sent = next;
          retries = 0;
        } catch (error) {
          console.warn("[ai task badge]", error);
          sent = undefined;
          if (requested !== next) continue;
          const delay = RETRY_DELAYS_MS[retries++];
          if (delay !== undefined) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (!writing && sent !== requested) void publish();
            }, delay);
          }
          break;
        }
      }
    } finally {
      writing = false;
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const next = isAiRunning();
      if (requested === next) return;
      requested = next;
      retries = 0;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (!writing) void publish();
    });
  }

  useAgentStore.subscribe(schedule);
  useAiTaskStore.subscribe(schedule);
  useBatchStore.subscribe(schedule);
  useConsistencyStore.subscribe(schedule);
  useDigestStore.subscribe(schedule);
  useImageStore.subscribe(schedule);
  useMemoryStore.subscribe(schedule);
  useOutputRecoveryStore.subscribe(schedule);
  useRoleplayStore.subscribe(schedule);
  useStoryRoleplayStore.subscribe(schedule);
  subscribeAiActivity(schedule);

  requested = isAiRunning();
  void publish();
}
