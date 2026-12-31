import type { StoreApi } from "zustand";
import { backupFile } from "../../lib/agent/backup";
import type { TaskWorkspaceHandle } from "../../lib/agent/taskWorkspace";
import { loadMemoryDoc, saveMemoryDoc } from "../../lib/roleplay/memory";
import type { MemoryRecord } from "../../lib/roleplay/model";
import { onRoleplaySlotReleased, releaseRoleplaySlot, tryAcquireRoleplaySlot } from "../../lib/roleplay/scheduler";
import type { TurnContextTrace } from "../../lib/roleplay/trace";
import {
  isSceneEditable, type PlayerStance, type SceneInteractionConfig, type StoriesIndex,
  type StoryCastMember, type StoryDirectorPlan, type StoryScene, type StoryTurn,
  type TimelineFile,
} from "../../lib/roleplay/story/model";
import {
  castMemoryPath, saveDirectorPlan, sceneDirectorPlanPath, sceneTranscriptPath,
  storiesIndexPath, storyFilePath, timelineFilePath,
} from "../../lib/roleplay/story/store";
import { sceneOrderMap } from "../../lib/roleplay/story/timeline";
import { currentPresentCastIds, loadStoryTranscript } from "../../lib/roleplay/story/transcript";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { useAgentStore } from "../agentStore";
import {
  type SceneRunState, type ActorContextState, type StoryNarratorState, type StoryRoleplayState,
  emptyActorContext, emptyNarratorRun, emptySceneRun,
} from "./types";

const sceneAborts = new Map<string, AbortController>();
const narratorAborts = new Map<string, AbortController>();

export function hasActiveStoryRuns(waiting: ReadonlySet<AbortSignal>): boolean {
  for (const c of sceneAborts.values()) {
    if (!c.signal.aborted && !waiting.has(c.signal)) return true;
  }
  for (const c of narratorAborts.values()) {
    if (!c.signal.aborted && !waiting.has(c.signal)) return true;
  }
  return false;
}

/** Shared mutable state belongs to this store instance. Generations keep
 * pending I/O from publishing into a newly opened story or project. */
export function createStoryRuntime(
  set: StoreApi<StoryRoleplayState>["setState"],
  get: StoreApi<StoryRoleplayState>["getState"],
) {
  const counters = { loadGeneration: 0, recheckSeq: 0, slotSeq: 0, projectEpoch: 0 };
  let memRevSeq = 0;
  let staticRevSeq = 0;
  const memoryRevByCast = new Map<string, number>();
  const staticRevByCast = new Map<string, number>();
  const bumpMemoryRev = (castId: string) => {
    memoryRevByCast.set(castId, ++memRevSeq);
  };
  const bumpStaticRev = (castId: string) => {
    staticRevByCast.set(castId, ++staticRevSeq);
  };
  const bumpAllStaticRev = (cast: readonly StoryCastMember[]) => {
    for (const c of cast) {
      if (c.control === "agent") staticRevByCast.set(c.id, ++staticRevSeq);
    }
  };
  const activeSlotKeys = new Set<string>();
  const workspaces = new Map<string, TaskWorkspaceHandle>();
  const actorSignatures = new Map<string, string>();
  const tracesByScene = new Map<string, Record<string, Record<number, TurnContextTrace>>>();
  const pendingInteractions = new Map<string, SceneInteractionConfig>();
  const metadataPaths = (path: string, id: string) => [storyFilePath(path, id), timelineFilePath(path, id)];
  const catalogPaths = (path: string, index: StoriesIndex) => [
    storiesIndexPath(path),
    ...index.order.flatMap((id) => metadataPaths(path, id)),
  ];

  // Capture the intended project/story now, but read snapshots inside the
  // queue. A delayed action must never be retargeted to the next open story.
  const metadataAction = <Args extends unknown[], Result>(
    scope: "catalog" | "story" | "timeline" | "both",
    cancelled: Result,
    action: (...args: Args) => Promise<Result>,
  ) => async (...args: Args): Promise<Result> => {
    const { projectPath, activeStory, storiesIndex } = get();
    const epoch = counters.projectEpoch;
    if (!projectPath) return cancelled;
    const id = activeStory?.meta.id;
    let paths: string[];
    if (scope === "catalog") paths = catalogPaths(projectPath, storiesIndex);
    else if (!id) return cancelled;
    else if (scope === "story") paths = [storyFilePath(projectPath, id)];
    else if (scope === "timeline") paths = [timelineFilePath(projectPath, id)];
    else paths = metadataPaths(projectPath, id);
    return queueStoryFiles(paths, async () => {
      if (epoch !== counters.projectEpoch || get().projectPath !== projectPath) return cancelled;
      if (scope !== "catalog" && get().activeStory?.meta.id !== id) return cancelled;
      return action(...args);
    });
  };

  const queueMemoryWrite = <T>(path: string, fn: () => Promise<T>) => queueStoryFiles([path], fn);
  const withMemoryLocks = queueStoryFiles;
  const queueSceneUpdate = <T>(path: string, id: string, sceneId: string, fn: () => Promise<T>) =>
    queueStoryFiles([timelineFilePath(path, id), sceneTranscriptPath(path, id, sceneId)], fn);
  const withTranscriptLocks = <T>(path: string, id: string, sceneIds: readonly string[], fn: () => Promise<T>) =>
    queueStoryFiles([
      ...metadataPaths(path, id),
      ...sceneIds.map((sceneId) => sceneTranscriptPath(path, id, sceneId)),
    ], fn);

  // A settlement or discard may be awaiting several writes while the visible
  // timeline still says "active". Stop new model work immediately in that gap.
  const closingScenes = new Set<string>();
  const canAdvanceScene = (sceneId: string) => {
    const { projectPath, activeStory, activeTimeline } = get();
    return Boolean(projectPath && activeStory
      && isSceneEditable(activeTimeline?.scenes.find((s) => s.id === sceneId)?.status)
      && !closingScenes.has(sceneTranscriptPath(projectPath, activeStory.meta.id, sceneId)));
  };
  const withClosingScene = async <T>(
    path: string, storyId: string, sceneId: string, affected: string[], fn: () => Promise<T>,
  ) => {
    const key = sceneTranscriptPath(path, storyId, sceneId);
    if (closingScenes.has(key)) return null;
    closingScenes.add(key);
    try {
      return await withTranscriptLocks(path, storyId, affected, fn);
    } finally {
      closingScenes.delete(key);
    }
  };

  const downstreamSceneIdsFor = (timeline: TimelineFile, sceneId: string): string[] => {
    const { sceneOrder } = sceneOrderMap(timeline);
    const currentOrder = sceneOrder.get(sceneId);
    if (currentOrder === undefined) return [];
    return timeline.scenes
      .filter((s) => s.id !== sceneId && s.status !== "discarded" && (sceneOrder.get(s.id) ?? -1) > currentOrder)
      .map((s) => s.id);
  };

  const pauseRunningDirectorPlan = (
    projectPath: string | null,
    storyId: string | undefined,
    sceneId: string,
    plan: StoryDirectorPlan | null | undefined,
  ): StoryDirectorPlan | null => {
    if (!plan || plan.status !== "running") return plan ?? null;
    const paused: StoryDirectorPlan = {
      ...plan,
      status: "paused",
      beats: plan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
      updatedAt: Math.floor(Date.now() / 1000),
    };
    if (projectPath && storyId) {
      void queueStoryFiles([sceneDirectorPlanPath(projectPath, storyId, sceneId)], () => saveDirectorPlan(projectPath, storyId, sceneId, paused)).catch(() => {});
    }
    return paused;
  };

  const abortSceneEntries = (sceneIds: readonly string[]) => {
    const projectPath = get().projectPath;
    const storyId = get().activeStory?.meta.id;
    for (const scId of sceneIds) {
      sceneAborts.get(scId)?.abort();
      sceneAborts.delete(scId);
      if (get().sceneRuns[scId]) {
        patchSceneRun(scId, (cur) => ({
          ...cur,
          runningActorId: null,
          streamingText: "",
          directorBusy: "idle",
          directorStreamingText: "",
          directorPlan: pauseRunningDirectorPlan(projectPath, storyId, scId, cur.directorPlan),
          pauseReason: "aborted",
          priorityQueue: [],
        }));
      }
    }
  };

  const ensureSceneTurns = async (
    projectPath: string,
    storyId: string,
    sceneId: string,
  ): Promise<StoryTurn[]> => {
    const run = get().sceneRuns[sceneId];
    if (run?.loaded) return run.turns;
    return (await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, sceneId))).turns;
  };

  const reconcileStance = (
    stance: PlayerStance,
    scene: StoryScene | undefined,
    turns: readonly StoryTurn[],
  ): PlayerStance => {
    if (!scene) return { mode: "director", targetCastId: null };
    const presentNow = currentPresentCastIds(scene.castIds, turns);
    if (
      (stance.mode === "player-role" && !presentNow.includes(stance.playerCastId))
      || (stance.mode === "takeover" && !presentNow.includes(stance.castId))
    ) {
      return { mode: "director", targetCastId: null };
    }
    return stance;
  };

  const abortAllScenes = () => {
    for (const c of sceneAborts.values()) c.abort();
    sceneAborts.clear();
    const abortedNarrators = [...narratorAborts.keys()];
    for (const c of narratorAborts.values()) {
      useAgentStore.getState().rejectAll("story aborted", c);
      c.abort();
    }
    narratorAborts.clear();
    if (abortedNarrators.length) {
      set((st) => {
        const nextRuns = { ...st.narratorRuns };
        let changed = false;
        for (const sid of abortedNarrators) {
          const cur = nextRuns[sid];
          if (cur?.running) {
            nextRuns[sid] = { ...cur, running: false, streaming: "" };
            changed = true;
          }
        }
        return changed ? { narratorRuns: nextRuns } : {};
      });
    }
  };

  const acquireSlot = async (slotKey: string, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return false;
    if (tryAcquireRoleplaySlot(slotKey)) {
      activeSlotKeys.add(slotKey);
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      let unsub = () => {};
      const onAbort = () => {
        unsub();
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      unsub = onRoleplaySlotReleased(() => {
        if (signal.aborted) {
          signal.removeEventListener("abort", onAbort);
          unsub();
          resolve(false);
          return;
        }
        if (tryAcquireRoleplaySlot(slotKey)) {
          signal.removeEventListener("abort", onAbort);
          unsub();
          activeSlotKeys.add(slotKey);
          resolve(true);
        }
      });
    });
  };

  const releaseSlot = (slotKey: string) => {
    if (activeSlotKeys.delete(slotKey)) releaseRoleplaySlot(slotKey);
  };

  const patchSceneRun = (sceneId: string, fn: (cur: SceneRunState) => SceneRunState) => {
    set((st) => ({
      sceneRuns: {
        ...st.sceneRuns,
        [sceneId]: fn(st.sceneRuns[sceneId] ?? emptySceneRun()),
      },
    }));
  };

  const patchActorContext = (castId: string, fn: (cur: ActorContextState) => ActorContextState) => {
    set((st) => ({
      actorContexts: {
        ...st.actorContexts,
        [castId]: fn(st.actorContexts[castId] ?? emptyActorContext()),
      },
    }));
  };

  const patchNarratorRun = (storyId: string, fn: (cur: StoryNarratorState) => StoryNarratorState) => {
    set((st) => ({
      narratorRuns: {
        ...st.narratorRuns,
        [storyId]: fn(st.narratorRuns[storyId] ?? emptyNarratorRun()),
      },
    }));
  };

  const mutateCastMemory = async (
    projectPath: string,
    storyId: string,
    castId: string,
    change: (doc: Awaited<ReturnType<typeof loadMemoryDoc>>) =>
      | { doc: Awaited<ReturnType<typeof loadMemoryDoc>>; record: MemoryRecord }
      | null,
    signal?: AbortSignal,
  ): Promise<MemoryRecord | null> => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const path = castMemoryPath(projectPath, storyId, castId);
    return queueMemoryWrite(path, async () => {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const doc = await loadMemoryDoc(path, true);
      const res = change(doc);
      if (!res) return null;
      await backupFile(projectPath, path);
      await saveMemoryDoc(path, castId, res.doc);
      bumpMemoryRev(castId);
      if (get().projectPath === projectPath && get().activeStory?.meta.id === storyId) {
        patchActorContext(castId, (c) => ({ ...c, memory: res.doc.records, memoryStale: true }));
      }
      return res.record;
    });
  };

  return {
    get, set, sceneAborts, narratorAborts, counters, memoryRevByCast, staticRevByCast,
    bumpMemoryRev, bumpStaticRev, bumpAllStaticRev, workspaces, actorSignatures, tracesByScene,
    pendingInteractions, catalogPaths, metadataAction, queueMemoryWrite, withMemoryLocks,
    queueSceneUpdate, withTranscriptLocks, canAdvanceScene, withClosingScene,
    downstreamSceneIdsFor, pauseRunningDirectorPlan, abortSceneEntries, ensureSceneTurns,
    reconcileStance, abortAllScenes, acquireSlot, releaseSlot, patchSceneRun,
    patchActorContext, patchNarratorRun, mutateCastMemory,
  };
}

export type StoryRuntime = ReturnType<typeof createStoryRuntime>;
