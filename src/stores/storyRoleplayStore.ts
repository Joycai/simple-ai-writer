/**
 * Zustand store for Theater Story Mode (`.ai-writer/roleplay/stories/`).
 *
 * Keeps story state strictly isolated per story and does not touch 1:1 Theater's
 * `roleplayStore`. Cross-store concurrency limits are enforced via `scheduler.ts`.
 */

import { create } from "zustand";
import i18n from "../i18n";
import { backupFile } from "../lib/agent/backup";
import { compactTriggerFor, createSessionMeta, noteTurnStart } from "../lib/agent/compact";
import { summarizeForCompaction } from "../lib/agent/compactRun";
import { routeTools } from "../lib/agent/routing";
import { repairToolCallPairing, runAgent } from "../lib/agent/runtime";
import { createStreamThrottle } from "../lib/agent/streamThrottle";
import { createTaskWorkspace, type TaskWorkspaceHandle } from "../lib/agent/taskWorkspace";
import { resolveSubAgentConn } from "../lib/agent/subagentModel";
import type { StreamMessage } from "../lib/ai/types";
import { canAutoSelectAsChat, canSeeImages } from "../lib/ai/configDb";
import { connOptions, plannedLimits, resolveConn } from "../lib/ai/conn";
import { recordRunOutcome } from "../lib/ai/modelHealth";
import { messageCeilingFor } from "../lib/agent/toolCost";
import { measureCharsPerToken } from "../lib/context/budget";
import { distributionAllows } from "../lib/distribution";
import { removeFile } from "../lib/fs/fileio";
import { loadApiKey } from "../lib/keyStore";
import { isSamePath } from "../lib/paths";
import { createArea, loadAreaMeta, saveAreaMeta } from "../lib/roleplay/area";
import { defaultCharacterKnowledge, effectiveKnowledge, sanitizeKnowledge } from "../lib/roleplay/knowledge";
import { mergeStoryKnowledge } from "../lib/roleplay/story/knowledge";
import { addRecord, loadMemoryDoc, reviseRecord, saveMemoryDoc, type MemoryPatch } from "../lib/roleplay/memory";
import type { AgentMemoryStore } from "../lib/roleplay/memoryTools";
import {
  AREA_BUDGET_TOKENS,
  type MemoryKind,
  type MemoryRecord,
  type RoleKnowledgeConfig,
  type RoleplayAgent,
  type SceneTurn,
} from "../lib/roleplay/model";
import { presetFor, subAgentsFor } from "../lib/roleplay/presets";
import {
  onRoleplaySlotReleased,
  releaseRoleplaySlot,
  tryAcquireRoleplaySlot,
} from "../lib/roleplay/scheduler";
import { indexByDir, type TurnContextTrace } from "../lib/roleplay/trace";
import {
  clampAutoTurnLimit,
  defaultSceneInteraction,
  emptySharedKnowledge,
  generateCastId,
  generateNodeId,
  generateSceneId,
  generateStoryId,
  type PlayerStance,
  type SceneInteractionConfig,
  type StoriesIndex,
  type StoryCastMember,
  type StoryFile,
  type StoryScene,
  type StorySharedKnowledge,
  type StorySummary,
  type StoryTurn,
  type TimelineFile,
  type TimelineNode,
  type TurnVisibility,
} from "../lib/roleplay/story/model";
import {
  refreshStoryMemoryBlock,
  refreshStoryStaticContext,
  seedStoryNarratorHistory,
} from "../lib/roleplay/story/context";
import {
  runSceneOrchestration,
  type OrchestratorPauseReason,
  type OrchestratorRequest,
  type PriorityQueueItem,
} from "../lib/roleplay/story/orchestrator";
import { storyConversationReader, storySceneReader } from "../lib/roleplay/story/readers";
import {
  parseAddresseeTag,
  parseAuthorMentions,
  StreamTailGuard,
} from "../lib/roleplay/story/router";
import {
  computeUpstreamMemoryHash,
  inspectStoryActor,
  loadStoryActorSession,
  loadStoryActorStatic,
  prepareStoryContinuedHistory,
  prepareStorySeededHistory,
  saveStoryActorSession,
} from "../lib/roleplay/story/run";
import {
  commitStorySettlement,
  discardStoryScene,
  previewStorySettlement,
  rewindStoryScene,
  type ActorSettlementDraft,
  type StorySettlementPreview,
} from "../lib/roleplay/story/settlement";
import {
  actorSessionPath,
  castMemoryPath,
  deleteStoryDir,
  loadStoriesIndex,
  loadStoryFile,
  loadStorySummary,
  loadTimelineFile,
  saveCastPersonaCard,
  saveSceneMeta,
  saveStoriesIndex,
  saveStoryFile,
  saveTimelineFile,
  sceneTranscriptPath,
  storyAreasRoot,
  storyNarratorMemoryPath,
} from "../lib/roleplay/story/store";
import {
  advanceCursor as advanceTimelineCursor,
  filterCausalRecords,
  insertNodeAt,
  removeNode,
  sceneOrderMap,
} from "../lib/roleplay/story/timeline";
import {
  appendStoryTurn,
  currentPresentCastIds,
  loadStoryTranscript,
} from "../lib/roleplay/story/transcript";
import { useAgentStore } from "./agentStore";
import { useAiStore } from "./aiStore";
import { useAppStore } from "./appStore";
import { useLoreStore } from "./loreStore";
import { toolAppState } from "./toolAppState";

export interface CastMemberDraft {
  id?: string;
  control: "agent" | "player";
  name: string;
  primaryDirPath: string | null;
  knowledge?: RoleKnowledgeConfig;
  modelId: string | null;
  personaInstruction: string;
}

interface SceneRunState {
  turns: StoryTurn[];
  runningActorId: string | null;
  streamingText: string;
  burstCompleted: number;
  pauseReason: OrchestratorPauseReason;
  awaitingTargetName: string | null;
  priorityQueue: PriorityQueueItem[];
  loaded: boolean;
  error: string | null;
}

interface ActorContextState {
  memory: MemoryRecord[];
  memoryStale: boolean;
  contextStale: boolean;
  contextTraceByTurn: Record<number, TurnContextTrace>;
  compacting: boolean;
}

interface StoryNarratorState {
  turns: SceneTurn[];
  history: StreamMessage[] | null;
  running: boolean;
  streaming: string;
  error: string | null;
  modelId: string | null;
}

const emptyNarratorRun = (): StoryNarratorState => ({
  turns: [],
  history: null,
  running: false,
  streaming: "",
  error: null,
  modelId: null,
});

interface StoryRoleplayState {
  projectPath: string | null;
  loaded: boolean;
  loadError: string | null;
  storiesIndex: StoriesIndex;
  storySummaries: Record<string, StorySummary>;
  activeStory: StoryFile | null;
  activeTimeline: TimelineFile | null;
  activeSceneId: string | null;
  stance: PlayerStance;
  sceneRuns: Record<string, SceneRunState>;
  actorContexts: Record<string, ActorContextState>;
  unreadByScene: Record<string, boolean>;
  narratorRuns: Record<string, StoryNarratorState>;
  areaRevision: number;

  loadStories: (projectPath: string) => Promise<void>;
  reset: () => void;
  createStory: (title: string, sharedKnowledge?: StorySharedKnowledge) => Promise<string | null>;
  selectStory: (storyId: string) => Promise<void>;
  renameStory: (storyId: string, title: string) => Promise<void>;
  deleteStory: (storyId: string) => Promise<void>;
  updateSharedKnowledge: (shared: StorySharedKnowledge) => Promise<void>;
  upsertCastMember: (draft: CastMemberDraft) => Promise<string | null>;
  importCastFromSoloAgent: (agent: RoleplayAgent, instruction: string) => Promise<string | null>;
  removeCastMember: (castId: string) => Promise<void>;
  insertTimelineNode: (index: number, label: string, summary?: string) => Promise<string | null>;
  updateTimelineNode: (nodeId: string, patch: Partial<Pick<TimelineNode, "label" | "summary" | "status">>) => Promise<void>;
  deleteTimelineNode: (nodeId: string) => Promise<void>;
  advanceCursor: () => Promise<void>;
  createScene: (
    timelineNodeId: string,
    title: string,
    premise?: string,
    goal?: string,
    initialCastIds?: string[],
  ) => Promise<string | null>;
  selectScene: (sceneId: string) => Promise<void>;
  updateSceneMeta: (
    sceneId: string,
    patch: Partial<Pick<StoryScene, "title" | "premise" | "goal" | "status">>,
  ) => Promise<void>;
  toggleCastInScene: (sceneId: string, castId: string) => Promise<void>;

  setStance: (stance: PlayerStance) => void;
  setLiveInteractionConfig: (sceneId: string, patch: Partial<SceneInteractionConfig>) => Promise<void>;
  sendAuthorTurn: (
    sceneId: string,
    text: string,
    opts: { visibility: TurnVisibility; targetActorIds?: string[] },
  ) => Promise<void>;
  requestDirectorChimeIn: (sceneId: string, castId: string, directorNote?: string) => Promise<void>;
  pullCastAndSpeak: (sceneId: string, castId: string, directorNote?: string) => Promise<void>;
  stepAutoInteract: (sceneId: string, requestedLimit?: number) => Promise<void>;
  continueBurst: (sceneId: string) => Promise<void>;
  stopSceneRun: (sceneId: string) => void;
  addCastMemory: (
    castId: string,
    draft: { kind: MemoryKind; title: string; body: string; subject: string | null },
  ) => Promise<void>;
  reviseCastMemory: (castId: string, recId: string, patch: MemoryPatch) => Promise<void>;
  refreshCastMemory: (castId: string) => Promise<void>;
  refreshActorContext: (castId: string) => Promise<void>;
  recheckActorContexts: () => Promise<void>;
  bumpAreaRevision: () => void;
  previewSettlement: (sceneId: string, brief?: string) => Promise<StorySettlementPreview | null>;
  commitSettlement: (
    sceneId: string,
    drafts: ActorSettlementDraft[],
    summaryText: string,
  ) => Promise<void>;
  discardScene: (sceneId: string) => Promise<void>;
  rewindScene: (sceneId: string, beforeTurnIndex: number) => Promise<void>;
  dismissStaleUpstream: (sceneId: string) => Promise<void>;
  sendNarratorTurn: (text: string) => Promise<boolean>;
  stopNarrator: () => void;
  clearNarrator: () => void;
  setNarratorModelId: (modelId: string | null) => void;
}

const EMPTY_INDEX: StoriesIndex = { activeStoryId: null, order: [] };

const emptySceneRun = (): SceneRunState => ({
  turns: [],
  runningActorId: null,
  streamingText: "",
  burstCompleted: 0,
  pauseReason: "idle",
  awaitingTargetName: null,
  priorityQueue: [],
  loaded: false,
  error: null,
});

const emptyActorContext = (): ActorContextState => ({
  memory: [],
  memoryStale: false,
  contextStale: false,
  contextTraceByTurn: {},
  compacting: false,
});

function summaryOf(story: StoryFile, timeline: TimelineFile): StorySummary {
  return {
    id: story.meta.id,
    title: story.meta.title,
    updatedAt: story.meta.updatedAt,
    castCount: story.cast.length,
    sceneCount: timeline.scenes.filter((s) => s.status !== "discarded").length,
  };
}

function pickInitialSceneId(story: StoryFile, timeline: TimelineFile): string | null {
  if (story.meta.activeSceneId && timeline.scenes.some((s) => s.id === story.meta.activeSceneId)) {
    return story.meta.activeSceneId;
  }
  if (story.meta.cursorNodeId) {
    const onCursor = timeline.scenes.find(
      (s) => s.timelineNodeId === story.meta.cursorNodeId && s.status !== "discarded",
    );
    if (onCursor) return onCursor.id;
  }
  return timeline.scenes.find((s) => s.status !== "discarded")?.id ?? timeline.scenes[0]?.id ?? null;
}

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

export const useStoryRoleplayStore = create<StoryRoleplayState>((set, get) => {
  let loadGeneration = 0;
  let recheckSeq = 0;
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
  let slotSeq = 0;
  const activeSlotKeys = new Set<string>();
  const workspaces = new Map<string, TaskWorkspaceHandle>();
  const actorSignatures = new Map<string, string>();
  const tracesByScene = new Map<string, Record<string, Record<number, TurnContextTrace>>>();
  const memoryQueues = new Map<string, Promise<unknown>>();
  const transcriptQueues = new Map<string, Promise<unknown>>();

  const queueMemoryWrite = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = memoryQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    memoryQueues.set(key, next);
    try {
      return await next;
    } finally {
      if (memoryQueues.get(key) === next) memoryQueues.delete(key);
    }
  };

  const withMemoryLocks = async <T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> => {
    const sorted = [...new Set(paths)].sort();
    const runAt = (idx: number): Promise<T> =>
      idx >= sorted.length ? fn() : queueMemoryWrite(sorted[idx], () => runAt(idx + 1));
    return runAt(0);
  };

  const queueTranscriptWrite = async <T>(sceneId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = transcriptQueues.get(sceneId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    transcriptQueues.set(sceneId, next);
    try {
      return await next;
    } finally {
      if (transcriptQueues.get(sceneId) === next) transcriptQueues.delete(sceneId);
    }
  };

  const withTranscriptLocks = async <T>(sceneIds: readonly string[], fn: () => Promise<T>): Promise<T> => {
    const sorted = [...new Set(sceneIds)].sort();
    const runAt = (idx: number): Promise<T> =>
      idx >= sorted.length ? fn() : queueTranscriptWrite(sorted[idx], () => runAt(idx + 1));
    return runAt(0);
  };

  const downstreamSceneIdsFor = (timeline: TimelineFile, sceneId: string): string[] => {
    const { sceneOrder } = sceneOrderMap(timeline);
    const currentOrder = sceneOrder.get(sceneId);
    if (currentOrder === undefined) return [];
    return timeline.scenes
      .filter((s) => s.id !== sceneId && s.status !== "discarded" && (sceneOrder.get(s.id) ?? -1) > currentOrder)
      .map((s) => s.id);
  };

  const abortSceneEntries = (sceneIds: readonly string[]) => {
    for (const scId of sceneIds) {
      sceneAborts.get(scId)?.abort();
      sceneAborts.delete(scId);
      if (get().sceneRuns[scId]) {
        patchSceneRun(scId, (cur) => ({
          ...cur,
          runningActorId: null,
          streamingText: "",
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

  const loadSceneAndCastContexts = async (
    projectPath: string,
    story: StoryFile,
    timeline: TimelineFile,
    sceneId: string | null,
    gen: number,
  ) => {
    const startMemRev = new Map<string, number>();
    const startStaticRev = new Map<string, number>();
    for (const m of story.cast) {
      if (m.control !== "agent") continue;
      startMemRev.set(m.id, memoryRevByCast.get(m.id) ?? 0);
      startStaticRev.set(m.id, staticRevByCast.get(m.id) ?? 0);
    }
    const loreIndex = useLoreStore.getState().index;
    const contexts: Record<string, ActorContextState> = {};

    await Promise.all(
      story.cast
        .filter((m) => m.control === "agent")
        .map(async (member) => {
          const doc = await loadMemoryDoc(castMemoryPath(projectPath, story.meta.id, member.id));
          let contextStale = false;
          if (sceneId) {
            const sigKey = `${story.meta.id}:${sceneId}:${member.id}`;
            let baseline = actorSignatures.get(sigKey);
            if (!baseline) {
              const sess = await loadStoryActorSession(projectPath, story.meta.id, sceneId, member.id, timeline);
              if (sess?.meta.contextHash) {
                baseline = sess.meta.contextHash;
                actorSignatures.set(sigKey, baseline);
              }
            }
            if (baseline) {
              const info = await inspectStoryActor({
                projectPath,
                storyId: story.meta.id,
                sceneId,
                timeline,
                shared: story.meta.sharedKnowledge,
                member,
                loreIndex,
              }).catch(() => null);
              if (info && info.contextHash !== baseline) contextStale = true;
            }
          }
          contexts[member.id] = {
            memory: doc.records,
            memoryStale: false,
            contextStale,
            contextTraceByTurn: {},
            compacting: false,
          };
        }),
    );

    let turns: StoryTurn[] = [];
    let loadedTranscript = false;
    if (sceneId && !get().sceneRuns[sceneId]?.loaded) {
      const parsed = await loadStoryTranscript(sceneTranscriptPath(projectPath, story.meta.id, sceneId));
      turns = parsed.turns;
      loadedTranscript = true;
    }

    if (
      gen !== loadGeneration
      || get().projectPath !== projectPath
      || get().activeStory?.meta.id !== story.meta.id
      || (sceneId !== null && get().activeSceneId !== sceneId)
    ) {
      return;
    }
    set((st) => {
      const liveStory = st.activeStory;
      if (!liveStory || liveStory.meta.id !== story.meta.id) return {};
      const freshSceneTraces = sceneId ? tracesByScene.get(`${story.meta.id}:${sceneId}`) : undefined;
      const nextContexts: Record<string, ActorContextState> = {};
      for (const member of liveStory.cast) {
        if (member.control !== "agent") continue;
        const loadedCtx = contexts[member.id] ?? emptyActorContext();
        const prevCtx = st.actorContexts[member.id];
        const memChanged = (memoryRevByCast.get(member.id) ?? 0) !== (startMemRev.get(member.id) ?? 0);
        const staticChanged = (staticRevByCast.get(member.id) ?? 0) !== (startStaticRev.get(member.id) ?? 0);
        nextContexts[member.id] = {
          ...loadedCtx,
          ...(memChanged && prevCtx
            ? {
                memory: prevCtx.memory,
                memoryStale: prevCtx.memoryStale,
              }
            : {}),
          ...(staticChanged && prevCtx
            ? {
                contextStale: prevCtx.contextStale,
              }
            : {}),
          contextTraceByTurn: freshSceneTraces?.[member.id] ?? {},
          compacting: prevCtx?.compacting ?? false,
        };
      }
      const existingRun = sceneId ? st.sceneRuns[sceneId] : undefined;
      const liveSceneObj =
        sceneId === st.activeSceneId
          ? (st.activeTimeline ?? timeline).scenes.find((s) => s.id === sceneId)
          : undefined;
      const nextTurnsForStance = existingRun?.loaded ? existingRun.turns : turns;
      return {
        actorContexts: nextContexts,
        ...(sceneId === st.activeSceneId && (loadedTranscript || existingRun?.loaded)
          ? { stance: reconcileStance(st.stance, liveSceneObj, nextTurnsForStance) }
          : {}),
        ...(sceneId && loadedTranscript && !existingRun?.loaded
          ? {
              sceneRuns: {
                ...st.sceneRuns,
                [sceneId]: {
                  ...(existingRun ?? emptySceneRun()),
                  turns,
                  loaded: true,
                },
              },
            }
          : {}),
      };
    });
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

  const executeActorTurn = async (
    sceneId: string,
    castId: string,
    opts: { directorNote?: string; signal: AbortSignal },
    isCurrentRun: () => boolean,
  ): Promise<{ explicitPause?: boolean; failed?: boolean }> => {
    const { projectPath, activeStory, activeTimeline } = get();
    if (!projectPath || !activeStory || !activeTimeline) return { failed: true };
    const storyId = activeStory.meta.id;
    const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
    const member = activeStory.cast.find((c) => c.id === castId && c.control === "agent");
    if (!scene || !member || scene.status === "discarded") return { failed: true };

    const slotKey = `story:${sceneId}:${castId}:${++slotSeq}`;
    if (!(await acquireSlot(slotKey, opts.signal))) return { failed: true };

    const curStance = get().stance;
    const latestStory = get().activeStory;
    const latestTimeline = get().activeTimeline;
    const latestScene = latestTimeline?.scenes.find((s) => s.id === sceneId);
    const latestMember = latestStory?.cast.find((c) => c.id === castId && c.control === "agent");
    if (
      !isCurrentRun()
      || !latestStory
      || latestStory.meta.id !== storyId
      || !latestTimeline
      || !latestScene
      || latestScene.status === "discarded"
      || !latestMember
      || (curStance.mode === "takeover" && curStance.castId === castId)
    ) {
      releaseSlot(slotKey);
      return { failed: true };
    }

    let workspace = workspaces.get(`${storyId}:${sceneId}:${castId}`) ?? null;
    const tailGuard = new StreamTailGuard();
    let lastRawOutput = "";
    let pendingText: string | null = null;
    const stream = createStreamThrottle(() => {
      const next = pendingText;
      pendingText = null;
      if (next === null || !isCurrentRun()) return;
      patchSceneRun(sceneId, (cur) => ({ ...cur, streamingText: next }));
    });

    try {
      const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
      opts.signal.throwIfAborted();
      const postTurnsStory = get().activeStory;
      const postTurnsTimeline = get().activeTimeline;
      const postTurnsScene = postTurnsTimeline?.scenes.find((s) => s.id === sceneId);
      const postTurnsStance = get().stance;
      if (
        !isCurrentRun()
        || !postTurnsStory
        || postTurnsStory.meta.id !== storyId
        || !postTurnsTimeline
        || !postTurnsScene
        || postTurnsScene.status === "discarded"
        || !currentPresentCastIds(postTurnsScene.castIds, turns).includes(castId)
        || (postTurnsStance.mode === "takeover" && postTurnsStance.castId === castId)
      ) {
        return { failed: true };
      }
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: cur.loaded ? cur.turns : turns,
        loaded: true,
        runningActorId: castId,
        streamingText: "",
        error: null,
      }));

      const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
      const resolved = resolveConn(models, providers, latestMember.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
      if (!resolved.ok) {
        if (isCurrentRun()) {
          patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: resolved.error }));
        }
        return { failed: true };
      }

      const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
      opts.signal.throwIfAborted();
      if (!isCurrentRun()) return { failed: true };
      const conn = connOptions({ ...resolved, apiKey });
      const planned = plannedLimits({ model: resolved.model, provider: resolved.provider });
      const preset = presetFor("character");
      const effectiveSubs = subAgentsFor("character", subAgents);
      const {
        contextUtilization,
        loreBudgetTokens,
        autoCompact,
        compactTriggerTokens,
        compactTriggerRatio,
      } = useAppStore.getState();
      const messageCeiling = messageCeilingFor(
        planned.contextSize,
        contextUtilization,
        preset,
        effectiveSubs,
        models,
        { providers, modelGroups },
      );

      const loreIndex = useLoreStore.getState().index;
      const loreScope = useLoreStore.getState().scope;
      const castMap = new Map(latestStory.cast.map((c) => [c.id, c] as const));

      const recentSample = turns.slice(-4).map((t) => t.text).join("\n") || latestMember.name;
      const charsPerToken = measureCharsPerToken(recentSample);

      const existingSession = await loadStoryActorSession(projectPath, storyId, sceneId, castId, latestTimeline);
      opts.signal.throwIfAborted();
      if (!isCurrentRun()) return { failed: true };

      const maxTurnIndex = turns[turns.length - 1]?.index ?? 0;
      const validSession = existingSession && existingSession.meta.lastSyncedTurnIndex <= maxTurnIndex
        ? existingSession
        : null;

      let history: Awaited<ReturnType<typeof prepareStorySeededHistory>>["history"];
      let meta: Awaited<ReturnType<typeof prepareStorySeededHistory>>["meta"];
      let contextTrace: TurnContextTrace;

      const startMemRev = memoryRevByCast.get(castId) ?? 0;
      const startStaticRev = staticRevByCast.get(castId) ?? 0;

      if (!validSession) {
        const seeded = await prepareStorySeededHistory({
          projectPath,
          storyId,
          scene: latestScene,
          timeline: latestTimeline,
          shared: latestStory.meta.sharedKnowledge,
          member: latestMember,
          castMap,
          turns,
          loreIndex,
          loreScope,
          loreBudgetChars: loreBudgetTokens * charsPerToken,
          areaBudgetChars: AREA_BUDGET_TOKENS * charsPerToken,
          directorNote: opts.directorNote,
        });
        opts.signal.throwIfAborted();
        if (!isCurrentRun()) return { failed: true };
        history = seeded.history;
        meta = seeded.meta;
        actorSignatures.set(`${storyId}:${sceneId}:${castId}`, seeded.contextHash);
        const memUnchanged = (memoryRevByCast.get(castId) ?? 0) === startMemRev;
        const staticUnchanged = (staticRevByCast.get(castId) ?? 0) === startStaticRev;
        const isSameStory = get().activeStory?.meta.id === storyId;
        const isViewing = isSameStory && get().activeSceneId === sceneId;
        if (isViewing && memUnchanged) bumpMemoryRev(castId);
        if (isViewing && staticUnchanged) bumpStaticRev(castId);
        if (isSameStory) {
          patchActorContext(castId, (c) => ({
            ...c,
            ...(memUnchanged
              ? { memory: seeded.memoryRecords, ...(isViewing ? { memoryStale: false } : {}) }
              : {}),
            ...(staticUnchanged && isViewing ? { contextStale: false } : {}),
          }));
        }
        contextTrace = {
          resident: seeded.resident,
          stalePaths: seeded.stalePaths,
          lore: seeded.report,
          area: seeded.recall,
          refs: [],
          charsPerToken,
        };
      } else {
        const triggerTokens = compactTriggerFor({
          contextSize: planned.contextSize,
          messageCeiling,
          triggerTokens: compactTriggerTokens,
          triggerRatio: compactTriggerRatio,
        }).tokens;
        const cont = await prepareStoryContinuedHistory({
          projectPath,
          storyId,
          scene: latestScene,
          timeline: latestTimeline,
          shared: latestStory.meta.sharedKnowledge,
          member: latestMember,
          castMap,
          turns,
          history: validSession.history,
          meta: validSession.meta,
          loreIndex,
          loreScope,
          loreBudgetChars: loreBudgetTokens * charsPerToken,
          areaBudgetChars: AREA_BUDGET_TOKENS * charsPerToken,
          ceilingTokens: messageCeiling,
          autoCompact,
          triggerTokens,
          directorNote: opts.directorNote,
          summarize: (input) => summarizeForCompaction(conn, input, opts.signal),
        });
        opts.signal.throwIfAborted();
        if (!isCurrentRun()) return { failed: true };
        history = cont.history;
        meta = validSession.meta;
        const memUnchanged = (memoryRevByCast.get(castId) ?? 0) === startMemRev;
        const isSameStory = get().activeStory?.meta.id === storyId;
        const isViewing = isSameStory && get().activeSceneId === sceneId;
        if (cont.memoryRecords && memUnchanged && isViewing) {
          bumpMemoryRev(castId);
        }
        if (cont.memoryRecords && memUnchanged && isSameStory) {
          patchActorContext(castId, (c) => ({
            ...c,
            memory: cont.memoryRecords!,
            ...(isViewing ? { memoryStale: false } : {}),
          }));
        }
        const prevTraces = tracesByScene.get(`${storyId}:${sceneId}`)?.[castId] ?? {};
        const prevKeys = Object.keys(prevTraces).map(Number);
        const lastTrace = prevKeys.length ? prevTraces[Math.max(...prevKeys)] : undefined;
        contextTrace = {
          resident: lastTrace?.resident ?? [],
          stalePaths: lastTrace?.stalePaths ?? [],
          lore: cont.loreReport,
          area: cont.recall,
          refs: [],
          charsPerToken,
        };
      }

      if (!workspace) {
        workspace = createTaskWorkspace(projectPath, resolved.model.id);
        workspaces.set(`${storyId}:${sceneId}:${castId}`, workspace);
      }

      const routed = routeTools(preset, effectiveSubs, workspace, models, { providers, modelGroups });
      const merged = mergeStoryKnowledge(latestMember, latestStory.meta.sharedKnowledge, loreIndex, loreScope);
      const resolveTimeline = () =>
        get().activeStory?.meta.id === storyId && get().activeTimeline
          ? get().activeTimeline!
          : latestTimeline;

      await runAgent({
        accounting: { projectPath, model: resolved.model, task: "roleplay:character" },
        ...conn,
        inputCeilingTokens: messageCeiling,
        preset: { ...preset, tools: routed.tools, serverTools: routed.serverTools },
        messages: history,
        toolContext: {
          projectPath,
          loreIndex: merged.resolved.effectiveIndex,
          loreScope: merged.resolved.effectiveScope,
          hiddenFacetAccess: merged.resolved.hiddenAccess,
          multimodal: canSeeImages(resolved.model),
          appState: toolAppState,
          visionDelegate: routed.visionDelegate,
          searchReadsPages: routed.searchReadsPages,
          taskWorkspace: workspace,
          signal: opts.signal,
          scenes: undefined,
          conversation: storyConversationReader(
            projectPath,
            storyId,
            sceneId,
            castId,
            resolveTimeline,
            castMap,
          ),
          agentMemory: {
            list: async () => {
              const tl = resolveTimeline();
              const doc = await loadMemoryDoc(castMemoryPath(projectPath, storyId, castId));
              return filterCausalRecords(doc.records, sceneId, tl);
            },
            add: async (rec) => {
              if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
              const tl = resolveTimeline();
              const sceneOrderNo = (sceneOrderMap(tl).sceneOrder.get(sceneId) ?? 0) + 1;
              const nextTurnNo = (get().sceneRuns[sceneId]?.turns.length ?? turns.length) + 1;
              const record = await mutateCastMemory(
                projectPath,
                storyId,
                castId,
                (doc) =>
                  addRecord(
                    doc,
                    { ...rec, turn: nextTurnNo, scene: sceneOrderNo, storySceneId: sceneId },
                    Math.floor(Date.now() / 1000),
                  ),
                opts.signal,
              );
              if (!record) throw new Error("memory unavailable");
              return record;
            },
            revise: async (recId, patch) => {
              if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
              const tl = resolveTimeline();
              const nextPatch: MemoryPatch =
                patch.status === "done" || patch.status === "void"
                  ? { ...patch, resolvedInSceneId: sceneId }
                  : patch.status === "open"
                    ? { ...patch, resolvedInSceneId: null }
                    : patch;
              return mutateCastMemory(
                projectPath,
                storyId,
                castId,
                (doc) => {
                  const visible = filterCausalRecords(doc.records, sceneId, tl);
                  if (!visible.some((r) => r.id === recId)) return null;
                  return reviseRecord(doc, recId, nextPatch, Math.floor(Date.now() / 1000));
                },
                opts.signal,
              );
            },
          } satisfies AgentMemoryStore,
          resolveSubAgent: (kind) =>
            resolveSubAgentConn(kind, models, providers, effectiveSubs, loadApiKey, modelGroups),
        },
        signal: opts.signal,
        onEvent: () => {},
        onOutputText: (text) => {
          lastRawOutput = text;
          pendingText = tailGuard.feed(text);
          stream.schedule();
        },
      });
      stream.flush();
      if (!resolved.modelGroup) recordRunOutcome(resolved.model.id, null);

      if (opts.signal.aborted || !isCurrentRun()) return { failed: true };

      const curStory = get().activeStory;
      const curTimeline = get().activeTimeline;
      const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
      const curMember = curStory?.cast.find((c) => c.id === castId && c.control === "agent");
      const postRunStance = get().stance;
      if (
        get().projectPath !== projectPath
        || !curStory
        || curStory.meta.id !== storyId
        || !curTimeline
        || !curScene
        || curScene.status === "discarded"
        || !curMember
        || (postRunStance.mode === "takeover" && postRunStance.castId === castId)
      ) {
        return { failed: true };
      }

      const finalRaw = tailGuard.flush(lastRawOutput);
      const latestLoreIndex = useLoreStore.getState().index;
      const loreByDir = [...indexByDir(latestLoreIndex).values()];
      const currentTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
      const presentIds = currentPresentCastIds(curScene.castIds, currentTurns);
      if (opts.signal.aborted || !isCurrentRun() || !presentIds.includes(castId)) return { failed: true };
      const presentCandidates = curStory.cast
        .filter((m) => presentIds.includes(m.id))
        .map((m) => {
          const loreEnt = m.primaryDirPath
            ? loreByDir.find((e) => isSamePath(e.dirPath, m.primaryDirPath!))
            : undefined;
          return { id: m.id, name: m.name, aliases: loreEnt?.aliases };
        });
      const parsed = parseAddresseeTag(finalRaw, presentCandidates, castId);

      if (parsed.cleanText) {
        const savedTurn = await queueTranscriptWrite(sceneId, async () => {
          if (opts.signal.aborted || !isCurrentRun()) return null;
          const liveStory = get().activeStory;
          const liveTimeline = get().activeTimeline;
          const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
          const liveMember = liveStory?.cast.find((c) => c.id === castId && c.control === "agent");
          const liveStance = get().stance;
          if (
            get().projectPath !== projectPath
            || !liveStory
            || liveStory.meta.id !== storyId
            || !liveTimeline
            || !liveScene
            || liveScene.status === "discarded"
            || !liveMember
            || (liveStance.mode === "takeover" && liveStance.castId === castId)
          ) {
            return null;
          }
          const tPath = sceneTranscriptPath(projectPath, storyId, sceneId);
          const curTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
          if (
            opts.signal.aborted
            || !isCurrentRun()
            || !currentPresentCastIds(liveScene.castIds, curTurns).includes(castId)
          ) {
            return null;
          }
          const nextTurn: StoryTurn = {
            index: curTurns.length + 1,
            kind: "dialogue",
            actorId: castId,
            actorName: liveMember.name,
            controlledBy: "agent",
            visibility: "public",
            ...(parsed.targetActorIds.length ? { targetActorIds: parsed.targetActorIds } : {}),
            at: Math.floor(Date.now() / 1000),
            text: parsed.cleanText,
          };
          await appendStoryTurn(tPath, storyId, sceneId, nextTurn);
          if (
            get().projectPath !== projectPath
            || get().activeStory?.meta.id !== storyId
            || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded")
          ) {
            return null;
          }
          const stillCurrent = !opts.signal.aborted && isCurrentRun();
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            turns: [...curTurns, nextTurn],
            ...(stillCurrent ? { runningActorId: null, streamingText: "" } : {}),
            loaded: true,
          }));
          if (!stillCurrent) return null;
          if (nextTurn.index === maxTurnIndex + 1) {
            meta.lastSyncedTurnIndex = nextTurn.index;
            await saveStoryActorSession(projectPath, storyId, sceneId, castId, { history, meta });
          }
          return nextTurn;
        });
        if (!savedTurn || opts.signal.aborted || !isCurrentRun()) return { failed: true };
        const traceKey = `${storyId}:${sceneId}`;
        const prevSceneTraces = tracesByScene.get(traceKey) ?? {};
        tracesByScene.set(traceKey, {
          ...prevSceneTraces,
          [castId]: { ...(prevSceneTraces[castId] ?? {}), [savedTurn.index]: contextTrace },
        });
        if (get().activeSceneId === sceneId && get().activeStory?.meta.id === storyId) {
          patchActorContext(castId, (c) => ({
            ...c,
            contextTraceByTurn: { ...c.contextTraceByTurn, [savedTurn.index]: contextTrace },
          }));
        }
        if (get().activeSceneId !== sceneId && get().activeStory?.meta.id === storyId) {
          set((st) => ({ unreadByScene: { ...st.unreadByScene, [sceneId]: true } }));
        }
      } else {
        await queueTranscriptWrite(sceneId, async () => {
          if (opts.signal.aborted || !isCurrentRun()) return;
          const liveStory = get().activeStory;
          const liveTimeline = get().activeTimeline;
          const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
          const liveMember = liveStory?.cast.find((c) => c.id === castId && c.control === "agent");
          const liveStance = get().stance;
          if (
            get().projectPath !== projectPath
            || !liveStory
            || liveStory.meta.id !== storyId
            || !liveTimeline
            || !liveScene
            || liveScene.status === "discarded"
            || !liveMember
            || (liveStance.mode === "takeover" && liveStance.castId === castId)
          ) {
            return;
          }
          const curTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
          if (
            opts.signal.aborted
            || !isCurrentRun()
            || !currentPresentCastIds(liveScene.castIds, curTurns).includes(castId)
          ) {
            return;
          }
          if (curTurns.length === maxTurnIndex) {
            if (maxTurnIndex > 0) meta.lastSyncedTurnIndex = maxTurnIndex;
            await saveStoryActorSession(projectPath, storyId, sceneId, castId, { history, meta });
          }
          if (!opts.signal.aborted && isCurrentRun()) {
            patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
          }
        });
        if (opts.signal.aborted || !isCurrentRun()) return { failed: true };
      }
      return { explicitPause: parsed.explicitPause };
    } catch (e) {
      stream.flush();
      if ((e as Error).name === "AbortError" || opts.signal.aborted) {
        if (isCurrentRun()) {
          patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
        }
        return { failed: true };
      }
      const msg = e instanceof Error ? e.message : String(e);
      const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
      const resolved = resolveConn(models, providers, latestMember.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
      if (resolved.ok && !resolved.modelGroup) recordRunOutcome(resolved.model.id, msg);
      if (isCurrentRun()) {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: msg }));
      }
      return { failed: true };
    } finally {
      releaseSlot(slotKey);
    }
  };

  const startOrchestration = async (sceneId: string, request: OrchestratorRequest): Promise<void> => {
    const startProjectPath = get().projectPath;
    const startStoryId = get().activeStory?.meta.id;
    if (!startProjectPath || !startStoryId) return;

    sceneAborts.get(sceneId)?.abort();
    const controller = new AbortController();
    sceneAborts.set(sceneId, controller);

    const isCurrentRun = () =>
      sceneAborts.get(sceneId) === controller
      && get().projectPath === startProjectPath
      && get().activeStory?.meta.id === startStoryId;

    let outcome: Awaited<ReturnType<typeof runSceneOrchestration>> | null = null;
    try {
      outcome = await runSceneOrchestration(
        {
          signal: controller.signal,
          getLiveInteractionConfig: () => {
            const cur = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
            return cur?.interaction ?? defaultSceneInteraction();
          },
          getPresentCast: () => {
            const curStory = get().activeStory;
            const curScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
            if (!curStory || !curScene) return [];
            const curTurns = get().sceneRuns[sceneId]?.turns ?? [];
            const presentIds = currentPresentCastIds(curScene.castIds, curTurns);
            return curStory.cast.filter((m) => presentIds.includes(m.id));
          },
          getStance: () => get().stance,
          getTurns: () => get().sceneRuns[sceneId]?.turns ?? [],
          popPriorityQueue: () => {
            const curQueue = get().sceneRuns[sceneId]?.priorityQueue ?? [];
            if (!curQueue.length) return undefined;
            const [head, ...rest] = curQueue;
            if (isCurrentRun()) patchSceneRun(sceneId, (cur) => ({ ...cur, priorityQueue: rest }));
            return head;
          },
          getRouterConn: async (modelId) => {
            const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
            const resolved = resolveConn(
              models,
              providers,
              modelId ?? activeModelId,
              modelGroups,
              canAutoSelectAsChat,
            );
            if (!resolved.ok) return undefined;
            const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
            controller.signal.throwIfAborted();
            return {
              conn: connOptions({ ...resolved, apiKey }),
              accounting: { projectPath: startProjectPath, model: resolved.model, task: "roleplay:router" },
            };
          },
          runActorTurn: (cid, o) => executeActorTurn(sceneId, cid, o, isCurrentRun),
          onProgress: (progress) => {
            if (!isCurrentRun()) return;
            patchSceneRun(sceneId, (cur) => ({
              ...cur,
              burstCompleted: progress.burstCompleted,
              pauseReason: progress.pauseReason,
              awaitingTargetName: progress.awaitingTargetName,
            }));
          },
        },
        request,
      );
    } finally {
      const wasOwner = isCurrentRun();
      if (sceneAborts.get(sceneId) === controller) {
        sceneAborts.delete(sceneId);
      }
      if (wasOwner) {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
        const liveScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
        if (
          !controller.signal.aborted
          && outcome?.pauseReason !== "awaiting-player"
          && liveScene
          && liveScene.status !== "discarded"
          && get().projectPath === startProjectPath
          && get().activeStory?.meta.id === startStoryId
          && (get().sceneRuns[sceneId]?.priorityQueue.length ?? 0) > 0
        ) {
          void startOrchestration(sceneId, { trigger: "director-join" }).catch((err) => {
            patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
          });
        }
      }
    }
  };

  return {
    projectPath: null,
    loaded: false,
    loadError: null,
    storiesIndex: EMPTY_INDEX,
    storySummaries: {},
    activeStory: null,
    activeTimeline: null,
    activeSceneId: null,
    stance: { mode: "director", targetCastId: null },
    sceneRuns: {},
    actorContexts: {},
    unreadByScene: {},
    narratorRuns: {},
    areaRevision: 0,

    reset: () => {
      loadGeneration++;
      recheckSeq++;
      abortAllScenes();
      workspaces.clear();
      actorSignatures.clear();
      tracesByScene.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      set({
        projectPath: null,
        loaded: false,
        loadError: null,
        storiesIndex: EMPTY_INDEX,
        storySummaries: {},
        activeStory: null,
        activeTimeline: null,
        activeSceneId: null,
        stance: { mode: "director", targetCastId: null },
        sceneRuns: {},
        actorContexts: {},
        unreadByScene: {},
        narratorRuns: {},
        areaRevision: 0,
      });
    },

    loadStories: async (projectPath) => {
      if (!distributionAllows("roleplay")) return;
      if (get().projectPath === projectPath && get().loaded) return;
      if (get().projectPath !== projectPath) {
        recheckSeq++;
        abortAllScenes();
        workspaces.clear();
        actorSignatures.clear();
        tracesByScene.clear();
        memoryRevByCast.clear();
        staticRevByCast.clear();
      }
      const gen = ++loadGeneration;
      set({ projectPath, loaded: false, loadError: null, sceneRuns: {}, actorContexts: {} });
      try {
        const { index, rebuilt } = await loadStoriesIndex(projectPath);
        if (gen !== loadGeneration) return;
        if (rebuilt) {
          await saveStoriesIndex(projectPath, index).catch(() => {});
        }
        const summaries: Record<string, StorySummary> = {};
        await Promise.all(index.order.map(async (id) => {
          const summary = await loadStorySummary(projectPath, id);
          if (summary) summaries[id] = summary;
        }));
        if (gen !== loadGeneration) return;

        const validOrder = index.order.filter((id) => Boolean(summaries[id]));
        const activeId =
          index.activeStoryId && summaries[index.activeStoryId]
            ? index.activeStoryId
            : (validOrder[0] ?? null);
        const cleanIndex: StoriesIndex = { activeStoryId: activeId, order: validOrder };

        let activeStory: StoryFile | null = null;
        let activeTimeline: TimelineFile | null = null;
        let activeSceneId: string | null = null;
        if (activeId) {
          const [story, timeline] = await Promise.all([
            loadStoryFile(projectPath, activeId),
            loadTimelineFile(projectPath, activeId),
          ]);
          if (gen !== loadGeneration) return;
          activeStory = story;
          activeTimeline = timeline;
          if (story) activeSceneId = pickInitialSceneId(story, timeline);
        }

        set({
          projectPath,
          loaded: true,
          loadError: null,
          storiesIndex: cleanIndex,
          storySummaries: summaries,
          activeStory,
          activeTimeline,
          activeSceneId,
          stance: { mode: "director", targetCastId: null },
        });

        if (activeStory && activeTimeline) {
          await loadSceneAndCastContexts(projectPath, activeStory, activeTimeline, activeSceneId, gen);
        }
      } catch (e) {
        if (gen !== loadGeneration) return;
        set({
          projectPath,
          loaded: true,
          loadError: String(e),
          storiesIndex: EMPTY_INDEX,
          storySummaries: {},
          activeStory: null,
          activeTimeline: null,
          activeSceneId: null,
        });
      }
    },

    createStory: async (title, sharedKnowledge) => {
      const { projectPath } = get();
      if (!projectPath || !distributionAllows("roleplay")) return null;
      abortAllScenes();
      const gen = ++loadGeneration;
      recheckSeq++;
      workspaces.clear();
      actorSignatures.clear();
      tracesByScene.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const storyId = generateStoryId(nowMs, Math.random());
      const nodeId = generateNodeId(nowMs, Math.random());
      const sceneId = generateSceneId(nowMs, Math.random());

      const node: TimelineNode = {
        id: nodeId,
        label: "序幕",
        summary: "",
        status: "active",
      };
      const scene: StoryScene = {
        id: sceneId,
        title: "开场",
        timelineNodeId: nodeId,
        premise: "",
        goal: "",
        status: "draft",
        castIds: [],
        interaction: defaultSceneInteraction(),
        createdAt: nowSec,
        updatedAt: nowSec,
      };
      const story: StoryFile = {
        meta: {
          id: storyId,
          title: title.trim() || "未命名故事",
          sharedKnowledge: sharedKnowledge ?? emptySharedKnowledge(),
          cursorNodeId: nodeId,
          activeSceneId: sceneId,
          createdAt: nowSec,
          updatedAt: nowSec,
        },
        cast: [],
      };
      const timeline: TimelineFile = { nodes: [node], scenes: [scene] };

      await saveStoryFile(projectPath, story);
      if (gen !== loadGeneration || get().projectPath !== projectPath) return null;
      await saveTimelineFile(projectPath, storyId, timeline);
      if (gen !== loadGeneration || get().projectPath !== projectPath) return null;
      await saveSceneMeta(projectPath, storyId, scene);
      if (gen !== loadGeneration || get().projectPath !== projectPath) return null;

      const freshIndex = get().storiesIndex;
      const nextIndex: StoriesIndex = {
        activeStoryId: storyId,
        order: [storyId, ...freshIndex.order.filter((id) => id !== storyId)],
      };
      await saveStoriesIndex(projectPath, nextIndex);
      if (gen !== loadGeneration || get().projectPath !== projectPath) return null;

      set((st) => ({
        storiesIndex: nextIndex,
        storySummaries: { ...st.storySummaries, [storyId]: summaryOf(story, timeline) },
        activeStory: story,
        activeTimeline: timeline,
        activeSceneId: sceneId,
        stance: { mode: "director", targetCastId: null },
        sceneRuns: { [sceneId]: { ...emptySceneRun(), loaded: true } },
        actorContexts: {},
      }));
      await loadSceneAndCastContexts(projectPath, story, timeline, sceneId, gen);
      return storyId;
    },

    selectStory: async (storyId) => {
      const { projectPath, storiesIndex } = get();
      if (!projectPath || !storiesIndex.order.includes(storyId)) return;
      abortAllScenes();
      workspaces.clear();
      actorSignatures.clear();
      tracesByScene.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      const gen = ++loadGeneration;
      recheckSeq++;
      const [story, timeline] = await Promise.all([
        loadStoryFile(projectPath, storyId),
        loadTimelineFile(projectPath, storyId),
      ]);
      if (!story || gen !== loadGeneration || get().projectPath !== projectPath) return;
      const nextIndex: StoriesIndex = { ...storiesIndex, activeStoryId: storyId };
      await saveStoriesIndex(projectPath, nextIndex);
      if (gen !== loadGeneration || get().projectPath !== projectPath) return;
      const nextSceneId = pickInitialSceneId(story, timeline);
      set((st) => ({
        storiesIndex: nextIndex,
        storySummaries: { ...st.storySummaries, [storyId]: summaryOf(story, timeline) },
        activeStory: story,
        activeTimeline: timeline,
        activeSceneId: nextSceneId,
        stance: { mode: "director", targetCastId: null },
        sceneRuns: {},
        actorContexts: {},
        unreadByScene: {},
      }));
      await loadSceneAndCastContexts(projectPath, story, timeline, nextSceneId, gen);
    },

    renameStory: async (storyId, title) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath) return;
      const trimmed = title.trim();
      if (!trimmed) return;
      const target =
        activeStory?.meta.id === storyId ? activeStory : await loadStoryFile(projectPath, storyId);
      if (!target || get().projectPath !== projectPath) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const nextStory: StoryFile = {
        ...target,
        meta: { ...target.meta, title: trimmed, updatedAt: nowSec },
      };
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath) return;
      set((st) => ({
        activeStory: st.activeStory?.meta.id === storyId ? nextStory : st.activeStory,
        storySummaries: {
          ...st.storySummaries,
          [storyId]: st.activeStory?.meta.id === storyId && activeTimeline
            ? summaryOf(nextStory, activeTimeline)
            : {
                ...(st.storySummaries[storyId] ?? { id: storyId, castCount: nextStory.cast.length, sceneCount: 0 }),
                title: trimmed,
                updatedAt: nowSec,
              },
        },
      }));
    },

    deleteStory: async (storyId) => {
      const { projectPath } = get();
      if (!projectPath) return;
      abortAllScenes();
      const gen = ++loadGeneration;
      recheckSeq++;
      workspaces.clear();
      actorSignatures.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      for (const k of [...tracesByScene.keys()]) {
        if (k.startsWith(`${storyId}:`)) tracesByScene.delete(k);
      }
      await deleteStoryDir(projectPath, storyId, Date.now());
      if (gen !== loadGeneration || get().projectPath !== projectPath) return;
      const curIndex = get().storiesIndex;
      const nextOrder = curIndex.order.filter((id) => id !== storyId);
      const nextActiveId =
        curIndex.activeStoryId === storyId ? (nextOrder[0] ?? null) : curIndex.activeStoryId;
      const nextIndex: StoriesIndex = { activeStoryId: nextActiveId, order: nextOrder };
      await saveStoriesIndex(projectPath, nextIndex);
      if (gen !== loadGeneration || get().projectPath !== projectPath) return;

      const nextSummaries = { ...get().storySummaries };
      delete nextSummaries[storyId];

      let nextStory: StoryFile | null = null;
      let nextTimeline: TimelineFile | null = null;
      let nextSceneId: string | null = null;
      if (nextActiveId) {
        const [story, timeline] = await Promise.all([
          loadStoryFile(projectPath, nextActiveId),
          loadTimelineFile(projectPath, nextActiveId),
        ]);
        if (gen !== loadGeneration || get().projectPath !== projectPath) return;
        nextStory = story;
        nextTimeline = timeline;
        if (story) nextSceneId = pickInitialSceneId(story, timeline);
      }

      set((st) => {
        const nextNarratorRuns = { ...st.narratorRuns };
        delete nextNarratorRuns[storyId];
        return {
          storiesIndex: nextIndex,
          storySummaries: nextSummaries,
          activeStory: nextStory,
          activeTimeline: nextTimeline,
          activeSceneId: nextSceneId,
          stance: { mode: "director", targetCastId: null },
          sceneRuns: {},
          actorContexts: {},
          unreadByScene: {},
          narratorRuns: nextNarratorRuns,
        };
      });
      if (nextStory && nextTimeline) {
        await loadSceneAndCastContexts(projectPath, nextStory, nextTimeline, nextSceneId, gen);
      }
    },

    updateSharedKnowledge: async (shared) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const nowSec = Math.floor(Date.now() / 1000);
      const nextStory: StoryFile = {
        ...activeStory,
        meta: { ...activeStory.meta, sharedKnowledge: shared, updatedAt: nowSec },
      };
      await saveStoryFile(projectPath, nextStory);
      bumpAllStaticRev(nextStory.cast);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      set((st) => {
        const nextContexts = { ...st.actorContexts };
        for (const id of Object.keys(nextContexts)) {
          nextContexts[id] = { ...nextContexts[id], contextStale: true };
        }
        return {
          activeStory: nextStory,
          actorContexts: nextContexts,
          storySummaries: activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, activeTimeline) }
            : st.storySummaries,
        };
      });
    },

    upsertCastMember: async (draft) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const existing = draft.id ? activeStory.cast.find((c) => c.id === draft.id) : undefined;
      const castId = existing?.id ?? generateCastId(nowMs, Math.random());
      const name = draft.name.trim() || castId;

      let areaId = draft.control === "agent" ? (existing?.areaId ?? null) : null;
      if (draft.control === "agent" && !areaId) {
        const rootDir = storyAreasRoot(projectPath, storyId);
        const areaMeta = await createArea(projectPath, `${name}的旧事`, nowMs, Math.random(), rootDir);
        areaMeta.boundTo = castId;
        await saveAreaMeta(projectPath, areaMeta, rootDir);
        areaId = areaMeta.id;
      }

      const member: StoryCastMember = {
        id: castId,
        control: draft.control,
        name,
        primaryDirPath: draft.primaryDirPath,
        ...(draft.control === "agent"
          ? { knowledge: sanitizeKnowledge(draft.knowledge ?? defaultCharacterKnowledge(), draft.primaryDirPath) }
          : {}),
        modelId: draft.control === "agent" ? draft.modelId : null,
        areaId,
        ...(existing?.sourceAgentId ? { sourceAgentId: existing.sourceAgentId } : {}),
        personaInstruction: draft.personaInstruction,
        createdAt: existing?.createdAt ?? nowSec,
        updatedAt: nowSec,
      };

      const curStory = get().activeStory;
      if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return null;
      const nextCast = existing
        ? curStory.cast.map((c) => (c.id === castId ? member : c))
        : [...curStory.cast, member];
      const nextStory: StoryFile = {
        meta: { ...curStory.meta, updatedAt: nowSec },
        cast: nextCast,
      };

      await saveCastPersonaCard(projectPath, storyId, member, draft.personaInstruction);
      await saveStoryFile(projectPath, nextStory);
      bumpStaticRev(castId);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;

      set((st) => {
        const nextContexts = { ...st.actorContexts };
        if (member.control === "agent") {
          nextContexts[castId] = {
            ...(nextContexts[castId] ?? emptyActorContext()),
            ...(existing ? { contextStale: true } : {}),
          };
        }
        return {
          activeStory: nextStory,
          actorContexts: nextContexts,
          storySummaries: activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, activeTimeline) }
            : st.storySummaries,
        };
      });
      return castId;
    },

    importCastFromSoloAgent: async (agent, instruction) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || agent.kind !== "character") return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const castId = generateCastId(nowMs, Math.random());
      const rootDir = storyAreasRoot(projectPath, storyId);
      const areaMeta = await createArea(projectPath, `${agent.name}的旧事`, nowMs, Math.random(), rootDir);
      areaMeta.boundTo = castId;
      await saveAreaMeta(projectPath, areaMeta, rootDir);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;

      const latestStory = get().activeStory!;
      const knowledge = effectiveKnowledge(agent) ?? defaultCharacterKnowledge();
      const member: StoryCastMember = {
        id: castId,
        control: "agent",
        name: agent.name,
        primaryDirPath: agent.primaryDirPath,
        knowledge: sanitizeKnowledge(knowledge, agent.primaryDirPath),
        modelId: agent.modelId,
        areaId: areaMeta.id,
        sourceAgentId: agent.id,
        personaInstruction: instruction,
        createdAt: nowSec,
        updatedAt: nowSec,
      };

      const nextStory: StoryFile = {
        meta: { ...latestStory.meta, updatedAt: nowSec },
        cast: [...latestStory.cast, member],
      };

      await saveCastPersonaCard(projectPath, storyId, member, instruction);
      await saveStoryFile(projectPath, nextStory);
      bumpStaticRev(castId);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;

      set((st) => {
        const tl = st.activeTimeline ?? activeTimeline;
        return {
          activeStory: nextStory,
          actorContexts: { ...st.actorContexts, [castId]: emptyActorContext() },
          storySummaries: tl
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, tl) }
            : st.storySummaries,
        };
      });
      return castId;
    },

    removeCastMember: async (castId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const target = activeStory.cast.find((c) => c.id === castId);
      if (!target) return;

      // Abort if currently generating for this cast member.
      const castAbortScenes = Object.entries(get().sceneRuns)
        .filter(([, run]) => run.runningActorId === castId)
        .map(([scId]) => scId);
      if (castAbortScenes.length) abortSceneEntries(castAbortScenes);

      const nowSec = Math.floor(Date.now() / 1000);
      if (target.areaId) {
        const rootDir = storyAreasRoot(projectPath, storyId);
        const areaMeta = await loadAreaMeta(projectPath, target.areaId, false, rootDir).catch(() => null);
        if (areaMeta) {
          await saveAreaMeta(
            projectPath,
            { ...areaMeta, boundTo: null, formerName: target.name },
            rootDir,
          ).catch(() => {});
        }
      }
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const curStory = get().activeStory!;
      const curTimeline = get().activeTimeline ?? activeTimeline;
      const nextStory: StoryFile = {
        meta: { ...curStory.meta, updatedAt: nowSec },
        cast: curStory.cast.filter((c) => c.id !== castId),
      };
      await saveStoryFile(projectPath, nextStory);
      bumpStaticRev(castId);

      let nextTimeline = curTimeline;
      if (curTimeline) {
        const nextScenes = curTimeline.scenes.map((scene) => {
          if (!scene.castIds.includes(castId)) return scene;
          return { ...scene, castIds: scene.castIds.filter((id) => id !== castId), updatedAt: nowSec };
        });
        nextTimeline = { ...curTimeline, scenes: nextScenes };
        await saveTimelineFile(projectPath, storyId, nextTimeline);
        await Promise.all(
          nextScenes
            .filter((s, i) => s !== curTimeline.scenes[i])
            .map((s) => saveSceneMeta(projectPath, storyId, s)),
        );
      }
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const curStance = get().stance;
      const nextStance: PlayerStance =
        (curStance.mode === "player-role" && curStance.playerCastId === castId)
        || (curStance.mode === "takeover" && curStance.castId === castId)
          ? { mode: "director", targetCastId: null }
          : curStance;

      set((st) => {
        const nextContexts = { ...st.actorContexts };
        delete nextContexts[castId];
        return {
          activeStory: nextStory,
          activeTimeline: nextTimeline,
          actorContexts: nextContexts,
          stance: nextStance,
          storySummaries: nextTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, nextTimeline) }
            : st.storySummaries,
        };
      });
    },

    insertTimelineNode: async (index, label, summary = "") => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const nodeId = generateNodeId(nowMs, Math.random());
      const node: TimelineNode = {
        id: nodeId,
        label: label.trim() || "新节点",
        summary: summary.trim(),
        status: "planned",
      };
      const nextTimeline = insertNodeAt(activeTimeline, index, node);
      const nextStory: StoryFile = {
        ...activeStory,
        meta: {
          ...activeStory.meta,
          cursorNodeId: activeStory.meta.cursorNodeId ?? nodeId,
          updatedAt: nowSec,
        },
      };
      await saveTimelineFile(projectPath, storyId, nextTimeline);
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
      set({ activeTimeline: nextTimeline, activeStory: nextStory });
      return nodeId;
    },

    updateTimelineNode: async (nodeId, patch) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const nodes = activeTimeline.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n));
      const nextTimeline: TimelineFile = { ...activeTimeline, nodes };
      await saveTimelineFile(projectPath, storyId, nextTimeline);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      set({ activeTimeline: nextTimeline });
    },

    deleteTimelineNode: async (nodeId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      if (activeTimeline.nodes.length <= 1) return;
      const initialOrder = activeTimeline.nodes.findIndex((n) => n.id === nodeId);
      if (initialOrder < 0) return;
      const storyId = activeStory.meta.id;
      const { sceneOrder: initialSceneOrder } = sceneOrderMap(activeTimeline);
      const initialRemovedIds = activeTimeline.scenes
        .filter((s) => s.timelineNodeId === nodeId)
        .map((s) => s.id);
      const initialAffectedIds = [
        ...initialRemovedIds,
        ...activeTimeline.scenes
          .filter((s) => s.status !== "discarded" && (initialSceneOrder.get(s.id) ?? -1) >= initialOrder)
          .map((s) => s.id),
      ];
      for (const scId of initialRemovedIds) {
        tracesByScene.delete(`${storyId}:${scId}`);
        for (const key of [...workspaces.keys()]) {
          if (key.startsWith(`${storyId}:${scId}:`)) workspaces.delete(key);
        }
      }
      abortSceneEntries(initialAffectedIds);

      const lockSceneIds = [
        ...new Set(
          activeTimeline.scenes
            .filter((s) => s.timelineNodeId === nodeId || (initialSceneOrder.get(s.id) ?? -1) >= initialOrder)
            .map((s) => s.id),
        ),
      ];
      const applied = await withTranscriptLocks(lockSceneIds, async () => {
        const liveStory = get().activeStory;
        const liveTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !liveStory || liveStory.meta.id !== storyId || !liveTimeline) {
          return null;
        }
        const memPaths = liveStory.cast
          .filter((c) => c.control === "agent")
          .map((c) => castMemoryPath(projectPath, storyId, c.id));
        return withMemoryLocks(memPaths, async () => {
          const curStory = get().activeStory;
          const curTimeline = get().activeTimeline;
          if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) {
            return null;
          }
          const deletedNodeOrder = curTimeline.nodes.findIndex((n) => n.id === nodeId);
          if (deletedNodeOrder < 0 || curTimeline.nodes.length <= 1) return null;
          const removedSceneIds = new Set(
            curTimeline.scenes.filter((s) => s.timelineNodeId === nodeId).map((s) => s.id),
          );
          const nowSec = Math.floor(Date.now() / 1000);
          const nextTimeline = removeNode(curTimeline, nodeId);
          const { sceneOrder: nextSceneOrder } = sceneOrderMap(nextTimeline);
          const sessionScenesToClear = nextTimeline.scenes
            .filter((s) => s.status !== "discarded" && (nextSceneOrder.get(s.id) ?? -1) >= deletedNodeOrder)
            .map((s) => s.id);

          for (const scId of [...removedSceneIds, ...sessionScenesToClear]) {
            sceneAborts.get(scId)?.abort();
            sceneAborts.delete(scId);
            tracesByScene.delete(`${storyId}:${scId}`);
            for (const key of [...workspaces.keys()]) {
              if (key.startsWith(`${storyId}:${scId}:`)) workspaces.delete(key);
            }
          }

          const liveAiMembers = curStory.cast.filter((c) => c.control === "agent");
          for (const member of liveAiMembers) {
            const memPath = castMemoryPath(projectPath, storyId, member.id);
            const doc = await loadMemoryDoc(memPath, true);
            let changed = false;
            const nextRecords: MemoryRecord[] = [];
            for (const r of doc.records) {
              if (r.storySceneId && removedSceneIds.has(r.storySceneId)) {
                changed = true;
                continue;
              }
              if (r.resolvedInSceneId && removedSceneIds.has(r.resolvedInSceneId) && r.status !== "open") {
                changed = true;
                nextRecords.push({ ...r, status: "open", resolvedInSceneId: null });
                continue;
              }
              nextRecords.push(r);
            }
            if (changed) {
              await backupFile(projectPath, memPath).catch(() => {});
              await saveMemoryDoc(memPath, member.id, { records: nextRecords, next: doc.next });
              bumpMemoryRev(member.id);
            }
            await Promise.all(
              sessionScenesToClear.map((sid) =>
                removeFile(actorSessionPath(projectPath, storyId, sid, member.id)).catch(() => {}),
              ),
            );
          }

          const liveActiveSceneId = get().activeSceneId;
          const nextSceneId =
            liveActiveSceneId && nextTimeline.scenes.some((s) => s.id === liveActiveSceneId && s.status !== "discarded")
              ? liveActiveSceneId
              : (nextTimeline.scenes.find((s) => s.status !== "discarded")?.id ?? null);
          const nextCursor =
            curStory.meta.cursorNodeId === nodeId
              ? (nextTimeline.nodes[0]?.id ?? null)
              : curStory.meta.cursorNodeId;
          const nextStory: StoryFile = {
            ...curStory,
            meta: {
              ...curStory.meta,
              cursorNodeId: nextCursor,
              activeSceneId: nextSceneId,
              updatedAt: nowSec,
            },
          };
          await saveTimelineFile(projectPath, storyId, nextTimeline);
          await saveStoryFile(projectPath, nextStory);
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
          const nextSceneObj = nextSceneId ? nextTimeline.scenes.find((s) => s.id === nextSceneId) : undefined;
          const gen = ++loadGeneration;
          set((st) => {
            const nextSceneRuns = { ...st.sceneRuns };
            const nextUnread = { ...st.unreadByScene };
            for (const scId of removedSceneIds) {
              delete nextSceneRuns[scId];
              delete nextUnread[scId];
            }
            for (const scId of sessionScenesToClear) {
              if (nextSceneRuns[scId]) {
                nextSceneRuns[scId] = {
                  ...nextSceneRuns[scId],
                  runningActorId: null,
                  streamingText: "",
                  pauseReason: "aborted",
                  priorityQueue: [],
                };
              }
            }
            const loadedTurns = nextSceneId && nextSceneRuns[nextSceneId]?.loaded ? nextSceneRuns[nextSceneId].turns : [];
            return {
              activeTimeline: nextTimeline,
              activeStory: nextStory,
              activeSceneId: nextSceneId,
              stance: reconcileStance(st.stance, nextSceneObj, loadedTurns),
              sceneRuns: nextSceneRuns,
              unreadByScene: nextUnread,
              storySummaries: { ...st.storySummaries, [storyId]: summaryOf(nextStory, nextTimeline) },
            };
          });
          return { nextTimeline, nextStory, nextSceneId, gen };
        });
      });
      if (!applied || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      await loadSceneAndCastContexts(projectPath, applied.nextStory, applied.nextTimeline, applied.nextSceneId, applied.gen);
    },

    advanceCursor: async () => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const nowSec = Math.floor(Date.now() / 1000);
      const advanced = advanceTimelineCursor(activeStory.meta, activeTimeline, nowSec);
      const nextStory: StoryFile = { ...activeStory, meta: advanced.meta };
      await saveTimelineFile(projectPath, storyId, advanced.timeline);
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const targetSceneId = advanced.meta.activeSceneId;
      const targetScene = targetSceneId ? advanced.timeline.scenes.find((s) => s.id === targetSceneId) : undefined;
      const targetTurns = targetSceneId ? await ensureSceneTurns(projectPath, storyId, targetSceneId) : [];
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const gen = ++loadGeneration;
      set((st) => ({
        activeStory: nextStory,
        activeTimeline: advanced.timeline,
        activeSceneId: targetSceneId,
        stance: reconcileStance(st.stance, targetScene, targetTurns),
      }));
      await loadSceneAndCastContexts(projectPath, nextStory, advanced.timeline, targetSceneId, gen);
    },

    createScene: async (timelineNodeId, title, premise = "", goal = "", initialCastIds) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      if (!activeTimeline.nodes.some((n) => n.id === timelineNodeId)) return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const sceneId = generateSceneId(nowMs, Math.random());
      const scene: StoryScene = {
        id: sceneId,
        title: title.trim() || "新场景",
        timelineNodeId,
        premise: premise.trim(),
        goal: goal.trim(),
        status: "draft",
        castIds: initialCastIds ? [...initialCastIds] : [],
        interaction: defaultSceneInteraction(),
        createdAt: nowSec,
        updatedAt: nowSec,
      };
      const nextTimeline: TimelineFile = {
        ...activeTimeline,
        scenes: [...activeTimeline.scenes, scene],
      };
      const nextStory: StoryFile = {
        ...activeStory,
        meta: { ...activeStory.meta, activeSceneId: sceneId, updatedAt: nowSec },
      };
      await saveSceneMeta(projectPath, storyId, scene);
      await saveTimelineFile(projectPath, storyId, nextTimeline);
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
      const gen = ++loadGeneration;
      set((st) => ({
        activeTimeline: nextTimeline,
        activeStory: nextStory,
        activeSceneId: sceneId,
        stance: reconcileStance(st.stance, scene, []),
        sceneRuns: { ...st.sceneRuns, [sceneId]: { ...emptySceneRun(), loaded: true } },
        storySummaries: { ...st.storySummaries, [storyId]: summaryOf(nextStory, nextTimeline) },
      }));
      await loadSceneAndCastContexts(projectPath, nextStory, nextTimeline, sceneId, gen);
      return sceneId;
    },

    selectScene: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      const gen = ++loadGeneration;
      const nextStory: StoryFile = {
        ...activeStory,
        meta: { ...activeStory.meta, activeSceneId: sceneId, cursorNodeId: scene.timelineNodeId },
      };
      await saveStoryFile(projectPath, nextStory);
      if (gen !== loadGeneration || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const parsedTurns = await queueTranscriptWrite(
        sceneId,
        async () => (await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, sceneId))).turns,
      );
      if (gen !== loadGeneration || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const latestStory = get().activeStory!;
      const latestTimeline = get().activeTimeline ?? activeTimeline;
      const latestScene = latestTimeline.scenes.find((s) => s.id === sceneId) ?? scene;
      const syncedStory: StoryFile = {
        ...latestStory,
        meta: { ...latestStory.meta, activeSceneId: sceneId, cursorNodeId: latestScene.timelineNodeId },
      };

      set((st) => {
        const nextUnread = { ...st.unreadByScene };
        delete nextUnread[sceneId];
        const existingRun = st.sceneRuns[sceneId];
        const effectiveTurns =
          existingRun?.loaded && existingRun.turns.length > parsedTurns.length
            ? existingRun.turns
            : parsedTurns;
        return {
          activeStory: syncedStory,
          activeSceneId: sceneId,
          stance: reconcileStance(st.stance, latestScene, effectiveTurns),
          unreadByScene: nextUnread,
          sceneRuns: {
            ...st.sceneRuns,
            [sceneId]: {
              ...(existingRun ?? emptySceneRun()),
              turns: effectiveTurns,
              loaded: true,
            },
          },
        };
      });
      await loadSceneAndCastContexts(projectPath, syncedStory, latestTimeline, sceneId, gen);
    },

    updateSceneMeta: async (sceneId, patch) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      await queueTranscriptWrite(sceneId, async () => {
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !curTimeline) return;
        const curTarget = curTimeline.scenes.find((s) => s.id === sceneId);
        if (
          !curTarget
          || curTarget.status === "discarded"
          || (patch.status && curTarget.status === "settled" && patch.status !== "settled")
        ) {
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const mergedUpdated: StoryScene = { ...curTarget, ...patch, updatedAt: nowSec };
        await saveSceneMeta(projectPath, storyId, mergedUpdated);
        const preSaveTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !preSaveTimeline) return;
        const preSaveScene = preSaveTimeline.scenes.find((s) => s.id === sceneId);
        if (
          !preSaveScene
          || preSaveScene.status === "discarded"
          || (patch.status && preSaveScene.status === "settled" && patch.status !== "settled")
        ) {
          return;
        }
        const nextScene: StoryScene = { ...preSaveScene, ...patch, updatedAt: nowSec };
        const mergedTimeline: TimelineFile = {
          ...preSaveTimeline,
          scenes: preSaveTimeline.scenes.map((s) => (s.id === sceneId ? nextScene : s)),
        };
        await saveTimelineFile(projectPath, storyId, mergedTimeline);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => {
          if (!st.activeTimeline) return {};
          const cur = st.activeTimeline.scenes.find((s) => s.id === sceneId);
          if (
            !cur
            || cur.status === "discarded"
            || (patch.status && cur.status === "settled" && patch.status !== "settled")
          ) {
            return {};
          }
          return {
            activeTimeline: {
              ...st.activeTimeline,
              scenes: st.activeTimeline.scenes.map((s) => (s.id === sceneId ? { ...cur, ...patch, updatedAt: nowSec } : s)),
            },
          };
        });
      });
    },

    toggleCastInScene: async (sceneId, castId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;

      await queueTranscriptWrite(sceneId, async () => {
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) return;
        const scene = curTimeline.scenes.find((s) => s.id === sceneId);
        const member = curStory.cast.find((c) => c.id === castId);
        if (!scene || !member || scene.status === "discarded") return;

        const curTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

        const nowSec = Math.floor(Date.now() / 1000);
        const presentNow = currentPresentCastIds(scene.castIds, curTurns);
        const isPresent = presentNow.includes(castId);

        if (isPresent && get().sceneRuns[sceneId]?.runningActorId === castId) {
          abortSceneEntries([sceneId]);
        }
        const resetStanceIfLeaving = () => {
          if (!isPresent || get().activeSceneId !== sceneId) return;
          const st = get().stance;
          if (
            (st.mode === "player-role" && st.playerCastId === castId)
            || (st.mode === "takeover" && st.castId === castId)
          ) {
            set({ stance: { mode: "director", targetCastId: null } });
          }
        };

        // Before any turns exist, initial cast list toggles directly.
        // Once dialogue has begun, append system enter/leave events so historical presence spans stay exact.
        if (curTurns.length === 0) {
          const nextCastIds = isPresent
            ? scene.castIds.filter((id) => id !== castId)
            : [...scene.castIds, castId];
          const updated: StoryScene = { ...scene, castIds: nextCastIds, updatedAt: nowSec };
          const latestTimeline = get().activeTimeline ?? curTimeline;
          const nextTimeline: TimelineFile = {
            ...latestTimeline,
            scenes: latestTimeline.scenes.map((s) => (s.id === sceneId ? updated : s)),
          };
          await saveSceneMeta(projectPath, storyId, updated);
          await saveTimelineFile(projectPath, storyId, nextTimeline);
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
          set({ activeTimeline: nextTimeline });
          resetStanceIfLeaving();
          return;
        }

        const tPath = sceneTranscriptPath(projectPath, storyId, sceneId);
        const turn: StoryTurn = {
          index: curTurns.length + 1,
          kind: "system",
          actorId: castId,
          actorName: member.name,
          controlledBy: "author",
          visibility: "public",
          systemEvent: { type: isPresent ? "leave" : "enter", actorId: castId },
          at: nowSec,
          text: isPresent ? `${member.name}离开了场景。` : `${member.name}来到了场景中。`,
        };
        await appendStoryTurn(tPath, storyId, sceneId, turn);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded")
        ) {
          return;
        }
        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          turns: [...curTurns, turn],
          loaded: true,
        }));
        resetStanceIfLeaving();
      });
    },

    // Stance changes NEVER mutate history[0]; zero prompt-cache invalidation.
    setStance: (stance) => {
      if (stance.mode === "takeover") {
        const abortScenes = Object.entries(get().sceneRuns)
          .filter(([, run]) => run.runningActorId === stance.castId)
          .map(([scId]) => scId);
        if (abortScenes.length) abortSceneEntries(abortScenes);
      }
      set({ stance });
    },

    stopSceneRun: (sceneId) => {
      sceneAborts.get(sceneId)?.abort();
      sceneAborts.delete(sceneId);
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        runningActorId: null,
        streamingText: "",
        pauseReason: "aborted",
        priorityQueue: [],
      }));
    },

    setLiveInteractionConfig: async (sceneId, patch) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "discarded") return;
      const nowSec = Math.floor(Date.now() / 1000);
      // Update synchronously WITHOUT aborting any running burst so orchestrator picks up the new limit live.
      set((st) => {
        if (get().projectPath !== projectPath || st.activeStory?.meta.id !== storyId || !st.activeTimeline) {
          return {};
        }
        const target = st.activeTimeline.scenes.find((s) => s.id === sceneId);
        if (!target || target.status === "discarded") return {};
        return {
          activeTimeline: {
            ...st.activeTimeline,
            scenes: st.activeTimeline.scenes.map((s) => {
              if (s.id !== sceneId) return s;
              const nextInteraction: SceneInteractionConfig = {
                ...s.interaction,
                ...patch,
                autoTurnLimit: clampAutoTurnLimit(
                  patch.autoTurnLimit !== undefined ? patch.autoTurnLimit : s.interaction.autoTurnLimit,
                ),
              };
              return { ...s, interaction: nextInteraction, updatedAt: nowSec };
            }),
          },
        };
      });
      await queueTranscriptWrite(sceneId, async () => {
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !curTimeline) return;
        const liveScene = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!liveScene || liveScene.status === "discarded") return;
        await saveSceneMeta(projectPath, storyId, liveScene);
        const preSaveTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !preSaveTimeline) return;
        const preSaveScene = preSaveTimeline.scenes.find((s) => s.id === sceneId);
        if (!preSaveScene || preSaveScene.status === "discarded") return;
        await saveTimelineFile(projectPath, storyId, preSaveTimeline);
      });
    },

    requestDirectorChimeIn: async (sceneId, castId, directorNote) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene || scene.status === "discarded") return;
      const existingRun = get().sceneRuns[sceneId];
      const turns = existingRun?.loaded
        ? existingRun.turns
        : (await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, sceneId))).turns;
      const latestTimeline = get().activeTimeline;
      const latestScene = latestTimeline?.scenes.find((s) => s.id === sceneId);
      if (
        get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || !latestScene
        || latestScene.status === "discarded"
      ) {
        return;
      }
      if (!currentPresentCastIds(latestScene.castIds, turns).includes(castId)) return;

      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: cur.loaded ? cur.turns : turns,
        loaded: true,
        priorityQueue: [...cur.priorityQueue, { actorId: castId, directorNote }],
      }));
      // If an orchestration burst is actively running, it will pop `priorityQueue` at the next boundary.
      const activeCtrl = sceneAborts.get(sceneId);
      if (activeCtrl && !activeCtrl.signal.aborted) return;
      void startOrchestration(sceneId, { trigger: "director-join" }).catch((err) => {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
      });
    },

    pullCastAndSpeak: async (sceneId, castId, directorNote) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;

      await queueTranscriptWrite(sceneId, async () => {
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) return;
        const scene = curTimeline.scenes.find((s) => s.id === sceneId);
        const member = curStory.cast.find((c) => c.id === castId);
        if (!scene || !member || scene.status === "discarded") return;

        const curTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        if (currentPresentCastIds(scene.castIds, curTurns).includes(castId)) return;

        const nowSec = Math.floor(Date.now() / 1000);
        if (curTurns.length === 0) {
          const updated: StoryScene = { ...scene, castIds: [...scene.castIds, castId], updatedAt: nowSec };
          const latestTimeline = get().activeTimeline ?? curTimeline;
          const nextTimeline: TimelineFile = {
            ...latestTimeline,
            scenes: latestTimeline.scenes.map((s) => (s.id === sceneId ? updated : s)),
          };
          await saveSceneMeta(projectPath, storyId, updated);
          await saveTimelineFile(projectPath, storyId, nextTimeline);
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
          set({ activeTimeline: nextTimeline });
          return;
        }

        const tPath = sceneTranscriptPath(projectPath, storyId, sceneId);
        const turn: StoryTurn = {
          index: curTurns.length + 1,
          kind: "system",
          actorId: castId,
          actorName: member.name,
          controlledBy: "author",
          visibility: "public",
          systemEvent: { type: "enter", actorId: castId },
          at: nowSec,
          text: `${member.name}来到了场景中。`,
        };
        await appendStoryTurn(tPath, storyId, sceneId, turn);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded")
        ) {
          return;
        }
        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          turns: [...curTurns, turn],
          loaded: true,
        }));
      });
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      await get().requestDirectorChimeIn(sceneId, castId, directorNote);
    },

    stepAutoInteract: async (sceneId, requestedLimit) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene || scene.status === "discarded") return;
      if (!get().sceneRuns[sceneId]?.loaded) {
        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !latestScene
          || latestScene.status === "discarded"
        ) {
          return;
        }
        patchSceneRun(sceneId, (cur) => ({ ...cur, turns: cur.loaded ? cur.turns : turns, loaded: true }));
      }
      get().stopSceneRun(sceneId);
      void startOrchestration(sceneId, { trigger: "auto-step", requestedLimit }).catch((err) => {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
      });
    },

    continueBurst: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene || scene.status === "discarded") return;
      if (!get().sceneRuns[sceneId]?.loaded) {
        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !latestScene
          || latestScene.status === "discarded"
        ) {
          return;
        }
        patchSceneRun(sceneId, (cur) => ({ ...cur, turns: cur.loaded ? cur.turns : turns, loaded: true }));
      }
      get().stopSceneRun(sceneId);
      void startOrchestration(sceneId, { trigger: "continue" }).catch((err) => {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
      });
    },

    sendAuthorTurn: async (sceneId, text, opts) => {
      const { projectPath, activeStory, activeTimeline } = get();
      const trimmed = text.trim();
      if (!projectPath || !activeStory || !activeTimeline || !trimmed) return;
      const storyId = activeStory.meta.id;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene || scene.status === "discarded") return;

      get().stopSceneRun(sceneId);
      const nowSec = Math.floor(Date.now() / 1000);

      const persisted = await queueTranscriptWrite(sceneId, async () => {
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
        const tPath = sceneTranscriptPath(projectPath, storyId, sceneId);
        const existingTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
        const curStory = get().activeStory ?? activeStory;
        const curTimeline = get().activeTimeline;
        const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
        if (!curScene || curScene.status === "discarded") return null;
        const presentIds = currentPresentCastIds(curScene.castIds, existingTurns);
        const liveStance = reconcileStance(get().stance, curScene, existingTurns);
        // Include speaking actor when author takes over in private whisper mode so
        // the AI sees its own line when control resumes.
        const effectiveVisibility: TurnVisibility =
          opts.visibility !== "public" && liveStance.mode === "takeover"
            ? { only: [...new Set([...opts.visibility.only, liveStance.castId])] }
            : opts.visibility;
        const presentCast = curStory.cast.filter((c) => presentIds.includes(c.id));
        const mentionedTargets = parseAuthorMentions(trimmed, presentCast);
        let explicitTargets = [...new Set([...(opts.targetActorIds ?? []), ...mentionedTargets])];
        const selfActorId =
          liveStance.mode === "takeover"
            ? liveStance.castId
            : liveStance.mode === "player-role"
              ? liveStance.playerCastId
              : null;
        if (selfActorId) {
          explicitTargets = explicitTargets.filter((id) => id !== selfActorId);
        }
        if (effectiveVisibility !== "public") {
          const allowed = new Set(effectiveVisibility.only);
          explicitTargets = explicitTargets.filter((id) => allowed.has(id));
        }

        let turn: StoryTurn;
        if (liveStance.mode === "player-role") {
          const pc = curStory.cast.find((c) => c.id === liveStance.playerCastId);
          turn = {
            index: existingTurns.length + 1,
            kind: "dialogue",
            actorId: pc?.id ?? liveStance.playerCastId,
            actorName: pc?.name ?? "玩家",
            controlledBy: "author",
            visibility: effectiveVisibility,
            ...(explicitTargets.length ? { targetActorIds: explicitTargets } : {}),
            at: nowSec,
            text: trimmed,
          };
        } else if (liveStance.mode === "takeover") {
          const target = curStory.cast.find((c) => c.id === liveStance.castId);
          turn = {
            index: existingTurns.length + 1,
            kind: "dialogue",
            actorId: target?.id ?? liveStance.castId,
            actorName: target?.name ?? "角色",
            controlledBy: "author",
            visibility: effectiveVisibility,
            ...(explicitTargets.length ? { targetActorIds: explicitTargets } : {}),
            at: nowSec,
            text: trimmed,
          };
        } else {
          turn = {
            index: existingTurns.length + 1,
            kind: "director",
            actorId: null,
            actorName: i18n.t("roleplay.persona.none", { defaultValue: "导演" }),
            controlledBy: "author",
            visibility: effectiveVisibility,
            ...(explicitTargets.length ? { targetActorIds: explicitTargets } : {}),
            at: nowSec,
            text: trimmed,
          };
        }

        await appendStoryTurn(tPath, storyId, sceneId, turn);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded")
        ) {
          return null;
        }
        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          turns: [...existingTurns, turn],
          loaded: true,
          error: null,
          pauseReason: "idle",
          awaitingTargetName: null,
          burstCompleted: 0,
        }));
        return { turn, presentCast, curScene, explicitTargets, liveStance, effectiveVisibility };
      });
      if (!persisted || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const { turn, presentCast, curScene, explicitTargets, liveStance, effectiveVisibility } = persisted;
      if (curScene.status === "draft") {
        await get().updateSceneMeta(sceneId, { status: "active" });
      }
      const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
      const latestTurns = get().sceneRuns[sceneId]?.turns ?? [];
      if (
        get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || !latestScene
        || latestScene.status === "discarded"
        || latestTurns[latestTurns.length - 1]?.index !== turn.index
      ) {
        return;
      }

      const presentAi = presentCast.filter((m) => m.control === "agent");
      let resolvedExplicit = explicitTargets;
      if (!resolvedExplicit.length) {
        if (effectiveVisibility !== "public") {
          const visibleAi = presentAi.filter(
            (m) => effectiveVisibility.only.includes(m.id) && !(liveStance.mode === "takeover" && liveStance.castId === m.id),
          );
          if (visibleAi.length === 1) resolvedExplicit = [visibleAi[0].id];
        } else {
          const activeAi = presentAi.filter(
            (m) => !(liveStance.mode === "takeover" && liveStance.castId === m.id),
          );
          if (activeAi.length === 1) resolvedExplicit = [activeAi[0].id];
        }
      }
      const shouldAutoRoute =
        resolvedExplicit.length > 0
        || (effectiveVisibility === "public" && latestScene.interaction.fallbackMode !== "pause");
      if (shouldAutoRoute) {
        // Detached burst launch so author can immediately interrupt with a new message.
        void startOrchestration(sceneId, {
          trigger: "author-turn",
          explicitTargets: resolvedExplicit,
        }).catch((err) => {
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            runningActorId: null,
            streamingText: "",
            error: String(err),
          }));
        });
      }
    },

    addCastMemory: async (castId, draft) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory) return;
      const sceneOrderNo = activeSceneId && activeTimeline
        ? (sceneOrderMap(activeTimeline).sceneOrder.get(activeSceneId) ?? 0) + 1
        : 1;
      await mutateCastMemory(projectPath, activeStory.meta.id, castId, (doc) =>
        addRecord(
          doc,
          { ...draft, turn: 0, scene: sceneOrderNo, ...(activeSceneId ? { storySceneId: activeSceneId } : {}) },
          Math.floor(Date.now() / 1000),
        ),
      );
    },

    reviseCastMemory: async (castId, recId, patch) => {
      const { projectPath, activeStory, activeSceneId } = get();
      if (!projectPath || !activeStory) return;
      await mutateCastMemory(projectPath, activeStory.meta.id, castId, (doc) => {
        const nextPatch: MemoryPatch =
          (patch.status === "done" || patch.status === "void") && activeSceneId
            ? { ...patch, resolvedInSceneId: activeSceneId }
            : patch.status === "open"
              ? { ...patch, resolvedInSceneId: null }
              : patch;
        return reviseRecord(doc, recId, nextPatch, Math.floor(Date.now() / 1000));
      });
    },

    refreshCastMemory: async (castId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId) return;
      if (get().sceneRuns[activeSceneId]?.runningActorId === castId) return;
      const storyId = activeStory.meta.id;
      const memPath = castMemoryPath(projectPath, storyId, castId);
      await queueTranscriptWrite(activeSceneId, () =>
        queueMemoryWrite(memPath, async () => {
          if (
            get().projectPath !== projectPath
            || get().activeStory?.meta.id !== storyId
            || get().activeSceneId !== activeSceneId
            || get().sceneRuns[activeSceneId]?.runningActorId === castId
          ) {
            return;
          }
          const doc = await loadMemoryDoc(memPath);
          const curTimeline = get().activeTimeline ?? activeTimeline;
          const session = await loadStoryActorSession(projectPath, storyId, activeSceneId, castId, curTimeline);
          if (
            get().projectPath !== projectPath
            || get().activeStory?.meta.id !== storyId
            || get().activeSceneId !== activeSceneId
            || get().sceneRuns[activeSceneId]?.runningActorId === castId
          ) {
            return;
          }
          if (session) {
            refreshStoryMemoryBlock(session.meta, doc.records, activeSceneId, curTimeline);
            session.meta.upstreamMemoryHash = computeUpstreamMemoryHash(doc.records, activeSceneId, curTimeline);
            await saveStoryActorSession(projectPath, storyId, activeSceneId, castId, session);
          }
          bumpMemoryRev(castId);
          if (
            get().projectPath !== projectPath
            || get().activeStory?.meta.id !== storyId
            || get().activeSceneId !== activeSceneId
          ) {
            return;
          }
          patchActorContext(castId, (cur) => ({ ...cur, memory: doc.records, memoryStale: false }));
        }),
      );
    },

    refreshActorContext: async (castId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId) return;
      if (get().sceneRuns[activeSceneId]?.runningActorId === castId) return;
      const member = activeStory.cast.find((c) => c.id === castId && c.control === "agent");
      if (!member) return;
      const storyId = activeStory.meta.id;
      const loreIndex = useLoreStore.getState().index;
      await queueTranscriptWrite(activeSceneId, async () => {
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || get().activeSceneId !== activeSceneId
          || get().sceneRuns[activeSceneId]?.runningActorId === castId
        ) {
          return;
        }
        const startStaticRev = staticRevByCast.get(castId) ?? 0;
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline ?? activeTimeline;
        const curMember = curStory?.cast.find((c) => c.id === castId && c.control === "agent");
        if (!curStory || !curMember) return;
        const { primaryText, personaCard } = await loadStoryActorStatic(projectPath, storyId, curMember);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || get().activeSceneId !== activeSceneId
          || get().sceneRuns[activeSceneId]?.runningActorId === castId
        ) {
          return;
        }
        const session = await loadStoryActorSession(projectPath, storyId, activeSceneId, castId, curTimeline);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || get().activeSceneId !== activeSceneId
          || get().sceneRuns[activeSceneId]?.runningActorId === castId
        ) {
          return;
        }
        let contextHash: string | undefined;
        if (session) {
          await refreshStoryStaticContext({
            history: session.history,
            meta: session.meta,
            member: curMember,
            personaCard,
            primaryText,
            shared: curStory.meta.sharedKnowledge,
            loreIndex,
          });
          if (
            get().projectPath !== projectPath
            || get().activeStory?.meta.id !== storyId
            || get().activeSceneId !== activeSceneId
            || get().sceneRuns[activeSceneId]?.runningActorId === castId
          ) {
            return;
          }
          await saveStoryActorSession(projectPath, storyId, activeSceneId, castId, session);
          contextHash = session.meta.contextHash;
        } else {
          contextHash = (await inspectStoryActor({
            projectPath,
            storyId,
            sceneId: activeSceneId,
            timeline: curTimeline,
            shared: curStory.meta.sharedKnowledge,
            member: curMember,
            loreIndex,
          })).contextHash;
        }
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || get().activeSceneId !== activeSceneId
        ) {
          return;
        }
        const staticUnchanged = (staticRevByCast.get(castId) ?? 0) === startStaticRev;
        if (contextHash && (session || staticUnchanged)) {
          actorSignatures.set(`${storyId}:${activeSceneId}:${castId}`, contextHash);
        }
        if (staticUnchanged) {
          bumpStaticRev(castId);
          patchActorContext(castId, (cur) => ({ ...cur, contextStale: false }));
        }
      });
    },

    recheckActorContexts: async () => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId) return;
      const storyId = activeStory.meta.id;
      const seq = ++recheckSeq;
      const loreIndex = useLoreStore.getState().index;
      const startInfo = new Map<string, { rev: number; baseline: string }>();
      for (const member of activeStory.cast) {
        if (member.control !== "agent") continue;
        const baseline = actorSignatures.get(`${storyId}:${activeSceneId}:${member.id}`);
        if (!baseline) continue;
        startInfo.set(member.id, { rev: staticRevByCast.get(member.id) ?? 0, baseline });
      }
      if (!startInfo.size) return;
      const updates: Record<string, boolean> = {};
      await Promise.all(
        activeStory.cast
          .filter((m) => m.control === "agent")
          .map(async (member) => {
            const start = startInfo.get(member.id);
            if (!start) return;
            const info = await inspectStoryActor({
              projectPath,
              storyId,
              sceneId: activeSceneId,
              timeline: activeTimeline,
              shared: activeStory.meta.sharedKnowledge,
              member,
              loreIndex,
            }).catch(() => null);
            if (info) updates[member.id] = info.contextHash !== start.baseline;
          }),
      );
      if (
        seq !== recheckSeq
        || get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || get().activeSceneId !== activeSceneId
      ) {
        return;
      }
      set((st) => {
        const nextContexts = { ...st.actorContexts };
        for (const [id, stale] of Object.entries(updates)) {
          const start = startInfo.get(id);
          if (
            start
            && nextContexts[id]
            && (staticRevByCast.get(id) ?? 0) === start.rev
            && actorSignatures.get(`${storyId}:${activeSceneId}:${id}`) === start.baseline
          ) {
            nextContexts[id] = { ...nextContexts[id], contextStale: stale };
          }
        }
        return { actorContexts: nextContexts };
      });
    },

    bumpAreaRevision: () => {
      set((st) => ({ areaRevision: st.areaRevision + 1 }));
    },

    previewSettlement: async (sceneId, brief) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return null;
      const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
      return previewStorySettlement({
        projectPath,
        story: activeStory,
        timeline: activeTimeline,
        scene,
        loreIndex: useLoreStore.getState().index,
        brief,
        getConnForMember: async (member) => {
          const resolved = resolveConn(
            models,
            providers,
            member.modelId ?? activeModelId,
            modelGroups,
            canAutoSelectAsChat,
          );
          if (!resolved.ok) return null;
          const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
          return {
            conn: connOptions({ ...resolved, apiKey }),
            accounting: { projectPath, model: resolved.model, task: "roleplay:recap" },
          };
        },
      });
    },

    commitSettlement: async (sceneId, drafts, summaryText) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "settled" || initialScene.status === "discarded") return;
      const initialAffected = [sceneId, ...downstreamSceneIdsFor(activeTimeline, sceneId)];
      abortSceneEntries(initialAffected);
      const result = await withTranscriptLocks(initialAffected, async () => {
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) {
          return null;
        }
        const curScene = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curScene || curScene.status === "settled" || curScene.status === "discarded") return null;
        abortSceneEntries([sceneId, ...downstreamSceneIdsFor(curTimeline, sceneId)]);
        const memPaths = curStory.cast
          .filter((c) => c.control === "agent")
          .map((c) => castMemoryPath(projectPath, storyId, c.id));
        return withMemoryLocks(memPaths, async () => {
          const res = await commitStorySettlement({
            projectPath,
            story: curStory,
            timeline: curTimeline,
            scene: curScene,
            drafts,
            summaryText,
          });
          for (const c of curStory.cast) {
            if (c.control === "agent") bumpMemoryRev(c.id);
          }
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
          const gen = ++loadGeneration;
          set((st) => ({
            activeStory: res.story,
            activeTimeline: res.timeline,
            areaRevision: st.areaRevision + 1,
            storySummaries: {
              ...st.storySummaries,
              [storyId]: summaryOf(res.story, res.timeline),
            },
          }));
          return { story: res.story, timeline: res.timeline, gen };
        });
      });
      if (!result || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      await loadSceneAndCastContexts(projectPath, result.story, result.timeline, get().activeSceneId, result.gen);
    },

    discardScene: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "discarded" || initialScene.status === "settled") return;
      const initialAffected = [sceneId, ...downstreamSceneIdsFor(activeTimeline, sceneId)];
      abortSceneEntries(initialAffected);
      const applied = await withTranscriptLocks(initialAffected, async () => {
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) {
          return null;
        }
        const curScene = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curScene || curScene.status === "discarded" || curScene.status === "settled") return null;
        abortSceneEntries([sceneId, ...downstreamSceneIdsFor(curTimeline, sceneId)]);
        const memPaths = curStory.cast
          .filter((c) => c.control === "agent")
          .map((c) => castMemoryPath(projectPath, storyId, c.id));
        return withMemoryLocks(memPaths, async () => {
          const nextTimeline = await discardStoryScene({
            projectPath,
            story: curStory,
            timeline: curTimeline,
            scene: curScene,
          });
          for (const c of curStory.cast) {
            if (c.control === "agent") bumpMemoryRev(c.id);
          }
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
          const latestStory = get().activeStory!;
          const gen = ++loadGeneration;
          set((st) => ({
            activeTimeline: nextTimeline,
            areaRevision: st.areaRevision + 1,
            storySummaries: {
              ...st.storySummaries,
              [storyId]: summaryOf(latestStory, nextTimeline),
            },
          }));
          return { story: latestStory, timeline: nextTimeline, gen };
        });
      });
      if (!applied || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      await loadSceneAndCastContexts(projectPath, applied.story, applied.timeline, get().activeSceneId, applied.gen);
    },

    rewindScene: async (sceneId, beforeTurnIndex) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "discarded" || initialScene.status === "settled") return;
      const initialAffected = [sceneId, ...downstreamSceneIdsFor(activeTimeline, sceneId)];
      abortSceneEntries(initialAffected);
      const applied = await withTranscriptLocks(initialAffected, async () => {
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) {
          return null;
        }
        const curScene = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curScene || curScene.status === "discarded" || curScene.status === "settled") return null;
        abortSceneEntries([sceneId, ...downstreamSceneIdsFor(curTimeline, sceneId)]);
        const memPaths = curStory.cast
          .filter((c) => c.control === "agent")
          .map((c) => castMemoryPath(projectPath, storyId, c.id));
        return withMemoryLocks(memPaths, async () => {
          const keptTurns = await rewindStoryScene({
            projectPath,
            story: curStory,
            scene: curScene,
            beforeTurnIndex,
            timeline: curTimeline,
          });
          for (const c of curStory.cast) {
            if (c.control === "agent") bumpMemoryRev(c.id);
          }
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
          const traceKey = `${storyId}:${sceneId}`;
          const oldSceneTraces = tracesByScene.get(traceKey);
          if (oldSceneTraces) {
            const prunedSceneTraces: Record<string, Record<number, TurnContextTrace>> = {};
            for (const [cid, byTurn] of Object.entries(oldSceneTraces)) {
              const pruned: Record<number, TurnContextTrace> = {};
              for (const [turnNo, trace] of Object.entries(byTurn)) {
                if (Number(turnNo) < beforeTurnIndex) pruned[Number(turnNo)] = trace;
              }
              prunedSceneTraces[cid] = pruned;
            }
            tracesByScene.set(traceKey, prunedSceneTraces);
          }
          const gen = ++loadGeneration;
          const latestStory = get().activeStory!;
          const latestTimeline = get().activeTimeline ?? curTimeline;
          const latestScene = latestTimeline.scenes.find((s) => s.id === sceneId);
          set((st) => {
            const nextContexts: Record<string, ActorContextState> = { ...st.actorContexts };
            if (st.activeSceneId === sceneId) {
              for (const [cid, ctx] of Object.entries(nextContexts)) {
                const pruned: Record<number, TurnContextTrace> = {};
                for (const [turnNo, trace] of Object.entries(ctx.contextTraceByTurn)) {
                  if (Number(turnNo) < beforeTurnIndex) pruned[Number(turnNo)] = trace;
                }
                nextContexts[cid] = { ...ctx, contextTraceByTurn: pruned };
              }
            }
            return {
              actorContexts: nextContexts,
              stance: st.activeSceneId === sceneId ? reconcileStance(st.stance, latestScene, keptTurns) : st.stance,
              areaRevision: st.areaRevision + 1,
            };
          });
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            turns: keptTurns,
            loaded: true,
            burstCompleted: 0,
            pauseReason: "idle",
            awaitingTargetName: null,
            error: null,
          }));
          return { story: latestStory, timeline: latestTimeline, gen };
        });
      });
      if (!applied || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      await loadSceneAndCastContexts(projectPath, applied.story, applied.timeline, get().activeSceneId, applied.gen);
    },

    dismissStaleUpstream: async (sceneId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      await queueTranscriptWrite(sceneId, async () => {
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !curTimeline) return;
        const curTarget = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curTarget || curTarget.status === "discarded" || !curTarget.staleUpstream) return;
        const mergedUpdated: StoryScene = { ...curTarget, staleUpstream: false };
        await saveSceneMeta(projectPath, storyId, mergedUpdated);
        const preSaveTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !preSaveTimeline) return;
        const preSaveScene = preSaveTimeline.scenes.find((s) => s.id === sceneId);
        if (!preSaveScene || preSaveScene.status === "discarded") return;
        const mergedTimeline: TimelineFile = {
          ...preSaveTimeline,
          scenes: preSaveTimeline.scenes.map((s) => (s.id === sceneId ? { ...s, staleUpstream: false } : s)),
        };
        await saveTimelineFile(projectPath, storyId, mergedTimeline);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => {
          if (!st.activeTimeline) return {};
          const cur = st.activeTimeline.scenes.find((s) => s.id === sceneId);
          if (!cur || cur.status === "discarded") return {};
          return {
            activeTimeline: {
              ...st.activeTimeline,
              scenes: st.activeTimeline.scenes.map((s) => (s.id === sceneId ? { ...s, staleUpstream: false } : s)),
            },
          };
        });
      });
    },

    setNarratorModelId: (modelId) => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      patchNarratorRun(storyId, (cur) => ({ ...cur, modelId }));
    },

    clearNarrator: () => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      const existing = narratorAborts.get(storyId);
      if (existing) {
        useAgentStore.getState().rejectAll("narrator cleared", existing);
        existing.abort();
        narratorAborts.delete(storyId);
      }
      patchNarratorRun(storyId, (cur) => ({
        ...emptyNarratorRun(),
        modelId: cur.modelId,
      }));
    },

    stopNarrator: () => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      const existing = narratorAborts.get(storyId);
      if (existing) {
        useAgentStore.getState().rejectAll("aborted by user", existing);
        existing.abort();
        narratorAborts.delete(storyId);
      }
      patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
    },

    sendNarratorTurn: async (text) => {
      const { projectPath, activeStory, activeTimeline } = get();
      const trimmed = text.trim();
      if (!projectPath || !activeStory || !activeTimeline || !trimmed) return false;
      const storyId = activeStory.meta.id;
      const prevRun = get().narratorRuns[storyId] ?? emptyNarratorRun();
      if (prevRun.running) return false;

      const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
      const modelSelection = prevRun.modelId ?? activeModelId;
      const resolved = resolveConn(models, providers, modelSelection, modelGroups, canAutoSelectAsChat);
      if (!resolved.ok) {
        patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "", error: resolved.error }));
        return false;
      }

      const prevCtrl = narratorAborts.get(storyId);
      if (prevCtrl) useAgentStore.getState().rejectAll("superseded", prevCtrl);
      prevCtrl?.abort();
      const controller = new AbortController();
      narratorAborts.set(storyId, controller);
      const isCurrentNarrator = () =>
        narratorAborts.get(storyId) === controller && get().projectPath === projectPath;
      const slotKey = `story-narrator:${storyId}:${++slotSeq}`;

      const authorTurn: SceneTurn = {
        index: prevRun.turns.length + 1,
        speaker: "author",
        speakerName: i18n.t("roleplay.persona.none", { defaultValue: "导演" }),
        at: Math.floor(Date.now() / 1000),
        text: trimmed,
      };
      const nextTurns = [...prevRun.turns, authorTurn];
      const baseHistory = prevRun.history ? [...prevRun.history] : seedStoryNarratorHistory(activeStory, activeTimeline);
      repairToolCallPairing(baseHistory);
      const userMsg: StreamMessage = { role: "user", content: trimmed };
      baseHistory.push(userMsg);
      const narratorMeta = createSessionMeta();

      patchNarratorRun(storyId, (cur) => ({
        ...cur,
        turns: nextTurns,
        history: baseHistory,
        running: true,
        streaming: "",
        error: null,
      }));

      let pendingText: string | null = null;
      let accumulated = "";
      const stream = createStreamThrottle(() => {
        const next = pendingText;
        pendingText = null;
        if (next === null || !isCurrentNarrator()) return;
        patchNarratorRun(storyId, (cur) => ({ ...cur, streaming: next }));
      });

      const narratorMemPath = storyNarratorMemoryPath(projectPath, storyId);

      try {
        if (!(await acquireSlot(slotKey, controller.signal))) {
          if (isCurrentNarrator()) {
            patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
          }
          return true;
        }
        const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
        controller.signal.throwIfAborted();
        if (!isCurrentNarrator()) return true;
        const conn = connOptions({ ...resolved, apiKey });
        const planned = plannedLimits({ model: resolved.model, provider: resolved.provider });
        const preset = presetFor("narrator");
        const effectiveSubs = subAgentsFor("narrator", subAgents);
        const { contextUtilization } = useAppStore.getState();
        const messageCeiling = messageCeilingFor(
          planned.contextSize,
          contextUtilization,
          preset,
          effectiveSubs,
          models,
          { providers, modelGroups },
        );

        let workspace = workspaces.get(`narrator:${storyId}`) ?? null;
        if (!workspace) {
          workspace = createTaskWorkspace(projectPath, resolved.model.id);
          workspaces.set(`narrator:${storyId}`, workspace);
        }
        const routed = routeTools(preset, effectiveSubs, workspace, models, { providers, modelGroups });
        const surface = `story-narrator:${storyId}`;

        noteTurnStart(narratorMeta, userMsg);

        await runAgent({
          accounting: { projectPath, model: resolved.model, task: "roleplay:narrator" },
          ...conn,
          inputCeilingTokens: messageCeiling,
          preset: { ...preset, tools: routed.tools, serverTools: routed.serverTools },
          messages: baseHistory,
          toolContext: {
            projectPath,
            loreIndex: useLoreStore.getState().index,
            loreScope: useLoreStore.getState().scope,
            multimodal: canSeeImages(resolved.model),
            appState: toolAppState,
            visionDelegate: routed.visionDelegate,
            searchReadsPages: routed.searchReadsPages,
            taskWorkspace: workspace,
            signal: controller.signal,
            scenes: storySceneReader(
              projectPath,
              storyId,
              () => (get().activeStory?.meta.id === storyId ? get().activeStory : null),
              () => (get().activeStory?.meta.id === storyId ? get().activeTimeline : null),
            ),
            agentMemory: {
              list: async () => (await loadMemoryDoc(narratorMemPath)).records,
              add: async (rec) => {
                if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                return queueMemoryWrite(narratorMemPath, async () => {
                  if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                  const doc = await loadMemoryDoc(narratorMemPath, true);
                  const res = addRecord(doc, { ...rec, turn: nextTurns.length, scene: 1 }, Math.floor(Date.now() / 1000));
                  await backupFile(projectPath, narratorMemPath).catch(() => {});
                  await saveMemoryDoc(narratorMemPath, `narrator-${storyId}`, res.doc);
                  return res.record;
                });
              },
              revise: async (recId, patch) => {
                if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                return queueMemoryWrite(narratorMemPath, async () => {
                  if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                  const doc = await loadMemoryDoc(narratorMemPath, true);
                  const res = reviseRecord(doc, recId, patch, Math.floor(Date.now() / 1000));
                  if (!res) return null;
                  await backupFile(projectPath, narratorMemPath).catch(() => {});
                  await saveMemoryDoc(narratorMemPath, `narrator-${storyId}`, res.doc);
                  return res.record;
                });
              },
            } satisfies AgentMemoryStore,
            requestApproval: (proposal, onApplyProgress) =>
              useAgentStore.getState().requestApproval(proposal, controller, {
                signal: controller.signal,
                autoApproveKey: controller,
                onApplyProgress,
                surface,
              }),
            resolveSubAgent: (kind) =>
              resolveSubAgentConn(kind, models, providers, effectiveSubs, loadApiKey, modelGroups),
          },
          signal: controller.signal,
          onRoundLimit: (roundsUsed) =>
            useAgentStore.getState().requestRoundExtension(roundsUsed, preset.maxRounds, controller, false, surface),
          onTruncationLimit: (recoveries) =>
            useAgentStore.getState().requestTruncationDecision(recoveries, controller, surface),
          onEvent: () => {},
          onOutputText: (out) => {
            accumulated = out;
            pendingText = out;
            stream.schedule();
          },
        });
        stream.flush();
        if (!resolved.modelGroup) recordRunOutcome(resolved.model.id, null);

        if (!isCurrentNarrator()) return true;
        const replyText = accumulated.trim();
        patchNarratorRun(storyId, (cur) => {
          const replyTurn: SceneTurn[] = replyText
            ? [
                ...cur.turns,
                {
                  index: cur.turns.length + 1,
                  speaker: "agent",
                  speakerName: i18n.t("roleplay.story.narrator.title", { defaultValue: "故事旁白" }),
                  at: Math.floor(Date.now() / 1000),
                  text: replyText,
                },
              ]
            : cur.turns;
          return {
            ...cur,
            turns: replyTurn,
            history: baseHistory,
            running: false,
            streaming: "",
          };
        });
        return true;
      } catch (e) {
        stream.flush();
        if (!isCurrentNarrator()) return true;
        if ((e as Error).name === "AbortError" || controller.signal.aborted) {
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          if (!resolved.modelGroup) recordRunOutcome(resolved.model.id, msg);
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "", error: msg }));
        }
        return true;
      } finally {
        useAgentStore.getState().rejectAll("story narrator ended", controller);
        releaseSlot(slotKey);
        if (narratorAborts.get(storyId) === controller) narratorAborts.delete(storyId);
      }
    },
  };
});
