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
  defaultDirectorConfig,
  defaultSceneInteraction,
  emptySharedKnowledge,
  generateCastId,
  generateNodeId,
  generatePlanId,
  generateSceneId,
  generateStoryId,
  type DirectorBeat,
  type PlayerStance,
  type SceneInteractionConfig,
  type StoriesIndex,
  type StoryCastMember,
  type StoryDirectorPlan,
  type StoryFile,
  type StoryScene,
  type StorySharedKnowledge,
  type StorySummary,
  type StoryTurn,
  type TimelineFile,
  type TimelineNode,
  type TransitionSuggestion,
  type TurnVisibility,
} from "../lib/roleplay/story/model";
import {
  buildDirectorContext,
  draftTransitionSuggestion,
  planSceneProgression,
  streamDirectorNarration,
} from "../lib/roleplay/story/director";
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
  clearDirectorPlan as removeDirectorPlanFile,
  deleteStoryDir,
  loadDirectorPlan,
  loadStoriesIndex,
  loadStoryFile,
  loadStorySummary,
  loadTimelineFile,
  saveCastPersonaCard,
  saveDirectorPlan,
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
  directorPlan: StoryDirectorPlan | null;
  directorPlanLoaded: boolean;
  directorBusy: "idle" | "planning" | "narrating" | "transitioning";
  directorStreamingText: string;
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
  setCastModel: (castId: string, modelId: string | null) => Promise<void>;
  setDirectorModel: (modelId: string | null) => Promise<void>;
  setDirectorInstruction: (instruction: string) => Promise<void>;
  resetAllCastModels: () => Promise<void>;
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
  planDirectorProgression: (sceneId: string, idea?: string, revisionNote?: string) => Promise<void>;
  updateDirectorPlanDraft: (
    sceneId: string,
    updater: (plan: StoryDirectorPlan) => StoryDirectorPlan,
  ) => Promise<void>;
  approveAndRunDirectorPlan: (sceneId: string, opts?: { singleStep?: boolean }) => Promise<void>;
  resumeDirectorPlan: (sceneId: string, opts?: { singleStep?: boolean }) => Promise<void>;
  pauseDirectorPlan: (sceneId: string) => Promise<void>;
  skipCurrentDirectorBeat: (sceneId: string) => Promise<void>;
  clearDirectorPlan: (sceneId: string) => Promise<void>;
  writeDirectorNarration: (sceneId: string, hint?: string) => Promise<void>;
  draftSceneTransition: (sceneId: string, hint?: string) => Promise<void>;
  applyTransitionSuggestion: (sceneId: string, suggestion: TransitionSuggestion) => Promise<string | null>;
  dismissTransitionSuggestion: (sceneId: string) => Promise<void>;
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
  directorPlan: null,
  directorPlanLoaded: false,
  directorBusy: "idle",
  directorStreamingText: "",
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
  const storyQueues = new Map<string, Promise<unknown>>();
  const planQueues = new Map<string, Promise<unknown>>();

  const queuePlanWrite = async <T>(sceneId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = planQueues.get(sceneId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    planQueues.set(sceneId, next);
    try {
      return await next;
    } finally {
      if (planQueues.get(sceneId) === next) planQueues.delete(sceneId);
    }
  };

  const queueStoryWrite = async <T>(storyId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = storyQueues.get(storyId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    storyQueues.set(storyId, next);
    try {
      return await next;
    } finally {
      if (storyQueues.get(storyId) === next) storyQueues.delete(storyId);
    }
  };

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
      void queuePlanWrite(sceneId, () => saveDirectorPlan(projectPath, storyId, sceneId, paused)).catch(() => {});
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

    let loadedPlan: StoryDirectorPlan | null = null;
    let didLoadPlan = false;
    if (sceneId && !get().sceneRuns[sceneId]?.directorPlanLoaded) {
      const rawPlan = await loadDirectorPlan(projectPath, story.meta.id, sceneId);
      if (rawPlan && rawPlan.status === "running") {
        loadedPlan = {
          ...rawPlan,
          status: "paused",
          beats: rawPlan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
        };
      } else {
        loadedPlan = rawPlan;
      }
      didLoadPlan = true;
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
      const shouldPatchRun = Boolean(
        sceneId
        && ((loadedTranscript && !existingRun?.loaded) || (didLoadPlan && !existingRun?.directorPlanLoaded)),
      );
      return {
        actorContexts: nextContexts,
        ...(sceneId === st.activeSceneId && (loadedTranscript || existingRun?.loaded)
          ? { stance: reconcileStance(st.stance, liveSceneObj, nextTurnsForStance) }
          : {}),
        ...(shouldPatchRun && sceneId
          ? {
              sceneRuns: {
                ...st.sceneRuns,
                [sceneId]: {
                  ...(existingRun ?? emptySceneRun()),
                  ...(loadedTranscript && !existingRun?.loaded ? { turns, loaded: true } : {}),
                  ...(didLoadPlan && !existingRun?.directorPlanLoaded
                    ? { directorPlan: loadedPlan, directorPlanLoaded: true }
                    : {}),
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

  const resolveDirectorConn = async (
    projectPath: string,
    task: string,
    signal: AbortSignal,
    overrideModelId?: string | null,
  ) => {
    const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
    const directorModel = get().activeStory?.meta.director?.modelId ?? null;
    const resolved = resolveConn(
      models,
      providers,
      overrideModelId ?? directorModel ?? activeModelId,
      modelGroups,
      canAutoSelectAsChat,
    );
    if (!resolved.ok) return { ok: false as const, error: resolved.error };
    const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
    signal.throwIfAborted();
    return {
      ok: true as const,
      resolved,
      conn: connOptions({ ...resolved, apiKey }),
      accounting: { projectPath, model: resolved.model, task },
    };
  };

  const persistPlan = async (
    projectPath: string,
    storyId: string,
    sceneId: string,
    plan: StoryDirectorPlan,
  ): Promise<void> => {
    const canPatch =
      get().projectPath === projectPath
      && get().activeStory?.meta.id === storyId
      && Boolean(get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded"));
    if (canPatch) {
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        directorPlan: plan,
        directorPlanLoaded: true,
      }));
    }
    await queuePlanWrite(sceneId, async () => {
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const liveScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
      if (!liveScene || liveScene.status === "discarded") return;
      const latestRun = get().sceneRuns[sceneId];
      if (latestRun?.directorPlanLoaded && latestRun.directorPlan === null) return;
      const toWrite = latestRun?.directorPlan ?? plan;
      await saveDirectorPlan(projectPath, storyId, sceneId, toWrite);
    });
  };

  const appendDirectorTurn = async (
    projectPath: string,
    storyId: string,
    sceneId: string,
    text: string,
    signal: AbortSignal,
    isCurrentRun: () => boolean,
  ): Promise<StoryTurn | null> => {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const saved = await queueTranscriptWrite(sceneId, async () => {
      if (signal.aborted || !isCurrentRun()) return null;
      const curTimeline = get().activeTimeline;
      const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
      if (
        get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || !curScene
        || curScene.status === "discarded"
      ) {
        return null;
      }
      const curTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
      if (signal.aborted || !isCurrentRun()) return null;
      const turn: StoryTurn = {
        index: curTurns.length + 1,
        kind: "director",
        actorId: null,
        actorName: i18n.t("roleplay.persona.none", { defaultValue: "导演" }),
        controlledBy: "agent",
        visibility: "public",
        at: Math.floor(Date.now() / 1000),
        text: trimmed,
      };
      await appendStoryTurn(sceneTranscriptPath(projectPath, storyId, sceneId), storyId, sceneId, turn);
      if (
        get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded")
      ) {
        return null;
      }
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: [...curTurns, turn],
        loaded: true,
      }));
      if (get().activeSceneId !== sceneId && get().activeStory?.meta.id === storyId) {
        set((st) => ({ unreadByScene: { ...st.unreadByScene, [sceneId]: true } }));
      }
      return turn;
    });
    if (saved) {
      const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
      if (latestScene?.status === "draft") {
        await get().updateSceneMeta(sceneId, { status: "active" });
      }
    }
    return saved;
  };

  const runOrchestrationWithController = async (
    sceneId: string,
    controller: AbortController,
    request: OrchestratorRequest,
    startProjectPath: string,
    startStoryId: string,
  ): Promise<Awaited<ReturnType<typeof runSceneOrchestration>> | null> => {
    const isCurrentRun = () =>
      sceneAborts.get(sceneId) === controller
      && get().projectPath === startProjectPath
      && get().activeStory?.meta.id === startStoryId;

    return await runSceneOrchestration(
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
          const directorModel = get().activeStory?.meta.director?.modelId ?? null;
          const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
          const resolved = resolveConn(
            models,
            providers,
            modelId ?? directorModel ?? activeModelId,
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
      outcome = await runOrchestrationWithController(
        sceneId,
        controller,
        request,
        startProjectPath,
        startStoryId,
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

  const executeDirectorPlan = async (
    sceneId: string,
    opts?: { singleStep?: boolean },
  ): Promise<void> => {
    const startProjectPath = get().projectPath;
    const startStoryId = get().activeStory?.meta.id;
    if (!startProjectPath || !startStoryId) return;
    const initialTimeline = get().activeTimeline;
    const initialScene = initialTimeline?.scenes.find((s) => s.id === sceneId);
    if (!initialTimeline || !initialScene || initialScene.status === "discarded") return;

    const existingPlan = get().sceneRuns[sceneId]?.directorPlan
      ?? (await loadDirectorPlan(startProjectPath, startStoryId, sceneId));
    if (!existingPlan) return;
    if (get().projectPath !== startProjectPath || get().activeStory?.meta.id !== startStoryId) return;

    sceneAborts.get(sceneId)?.abort();
    const controller = new AbortController();
    sceneAborts.set(sceneId, controller);

    const isCurrentRun = () =>
      sceneAborts.get(sceneId) === controller
      && get().projectPath === startProjectPath
      && get().activeStory?.meta.id === startStoryId;

    let plan: StoryDirectorPlan = {
      ...existingPlan,
      status: "running",
      beats: existingPlan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
      updatedAt: Math.floor(Date.now() / 1000),
    };
    await persistPlan(startProjectPath, startStoryId, sceneId, plan);
    if (!isCurrentRun()) return;

    const turns = await ensureSceneTurns(startProjectPath, startStoryId, sceneId);
    if (!isCurrentRun()) return;
    patchSceneRun(sceneId, (cur) => ({
      ...cur,
      turns: cur.loaded ? cur.turns : turns,
      loaded: true,
      error: null,
      pauseReason: "idle",
      awaitingTargetName: null,
    }));

    const streamTurnText = async (
      mode: "narration" | "entrance" | "transition",
      beat: DirectorBeat,
      busyKind: "narrating" | "transitioning",
      task: string,
    ): Promise<StoryTurn | null> => {
      const slotKey = `story-director:${sceneId}:${++slotSeq}`;
      if (!(await acquireSlot(slotKey, controller.signal))) {
        throw new DOMException("Aborted", "AbortError");
      }
      let pending: string | null = null;
      let resolvedModelId: string | null = null;
      const throttle = createStreamThrottle(() => {
        const next = pending;
        pending = null;
        if (next === null || !isCurrentRun()) return;
        patchSceneRun(sceneId, (cur) => ({ ...cur, directorStreamingText: next }));
      });
      try {
        const connRes = await resolveDirectorConn(startProjectPath, task, controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) resolvedModelId = connRes.resolved.model.id;
        const liveStory = get().activeStory;
        const liveTimeline = get().activeTimeline;
        const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
        if (!liveStory || !liveTimeline || !liveScene || liveScene.status === "discarded") return null;
        const curTurns = get().sceneRuns[sceneId]?.turns ?? [];
        const context = await buildDirectorContext({
          projectPath: startProjectPath,
          story: liveStory,
          timeline: liveTimeline,
          scene: liveScene,
          turns: curTurns,
          loreIndex: useLoreStore.getState().index,
          loreScope: useLoreStore.getState().scope,
        });
        controller.signal.throwIfAborted();
        if (!isCurrentRun()) return null;

        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          directorBusy: busyKind,
          directorStreamingText: "",
        }));

        const text = await streamDirectorNarration({
          conn: connRes.conn,
          accounting: connRes.accounting,
          context,
          mode,
          beatTitle: beat.title,
          beatDetail: beat.detail,
          directorInstruction: liveStory.meta.director?.instruction,
          signal: controller.signal,
          onText: (acc) => {
            pending = acc;
            throttle.schedule();
          },
        });
        throttle.flush();
        if (resolvedModelId) recordRunOutcome(resolvedModelId, null);
        if (!isCurrentRun() || controller.signal.aborted) return null;
        const saved = await appendDirectorTurn(
          startProjectPath,
          startStoryId,
          sceneId,
          text,
          controller.signal,
          isCurrentRun,
        );
        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          directorBusy: "idle",
          directorStreamingText: "",
        }));
        return saved;
      } catch (err) {
        throttle.flush();
        if ((err as Error).name !== "AbortError" && !controller.signal.aborted && resolvedModelId) {
          const msg = err instanceof Error ? err.message : String(err);
          recordRunOutcome(resolvedModelId, msg);
        }
        throw err;
      } finally {
        releaseSlot(slotKey);
      }
    };

    try {
      while (isCurrentRun() && !controller.signal.aborted) {
        const beatIdx = plan.beats.findIndex(
          (b) => b.status === "pending" || b.status === "blocked-player",
        );
        if (beatIdx < 0) {
          plan = { ...plan, status: "completed", updatedAt: Math.floor(Date.now() / 1000) };
          await persistPlan(startProjectPath, startStoryId, sceneId, plan);
          break;
        }

        const beat = plan.beats[beatIdx];
        const wasBlockedBefore = beat.status === "blocked-player";
        plan = {
          ...plan,
          beats: plan.beats.map((b, i) => (i === beatIdx ? { ...b, status: "active" } : b)),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        await persistPlan(startProjectPath, startStoryId, sceneId, plan);
        if (!isCurrentRun()) break;

        if (beat.kind === "narration") {
          const saved = await streamTurnText("narration", beat, "narrating", "roleplay:director-narrate");
          if (!isCurrentRun()) break;
          const produced = [
            ...(beat.producedTurnIndices ?? []),
            ...(saved ? [saved.index] : []),
          ];
          plan = {
            ...plan,
            beats: plan.beats.map((b, i) =>
              i === beatIdx ? { ...b, status: "done", producedTurnIndices: produced } : b),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          await persistPlan(startProjectPath, startStoryId, sceneId, plan);
        } else if (beat.kind === "cast-change") {
          const beforeTurnIdx = (get().sceneRuns[sceneId]?.turns ?? []).slice(-1)[0]?.index ?? 0;
          const liveSceneBefore = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
          const turnsBefore = get().sceneRuns[sceneId]?.turns ?? [];
          if (!liveSceneBefore || liveSceneBefore.status === "discarded") break;

          let presentNow = new Set(currentPresentCastIds(liveSceneBefore.castIds, turnsBefore));
          for (const id of beat.enterCastIds ?? []) {
            if (!isCurrentRun() || controller.signal.aborted) break;
            if (!presentNow.has(id)) {
              await get().toggleCastInScene(sceneId, id);
              presentNow.add(id);
            }
          }
          for (const id of beat.leaveCastIds ?? []) {
            if (!isCurrentRun() || controller.signal.aborted) break;
            if (presentNow.has(id)) {
              await get().toggleCastInScene(sceneId, id);
              presentNow.delete(id);
            }
          }
          if (!isCurrentRun() || controller.signal.aborted) break;

          if (beat.detail.trim()) {
            await streamTurnText("entrance", beat, "narrating", "roleplay:director-narrate");
            if (!isCurrentRun()) break;
          }
          const turnsAfter = get().sceneRuns[sceneId]?.turns ?? [];
          const newIndices = turnsAfter.filter((t) => t.index > beforeTurnIdx).map((t) => t.index);
          const produced = [...new Set([...(beat.producedTurnIndices ?? []), ...newIndices])];
          plan = {
            ...plan,
            beats: plan.beats.map((b, i) =>
              i === beatIdx ? { ...b, status: "done", producedTurnIndices: produced } : b),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          await persistPlan(startProjectPath, startStoryId, sceneId, plan);
        } else if (beat.kind === "interact") {
          const targetTurns = clampAutoTurnLimit(beat.maxTurns ?? 2);
          const alreadyDone = beat.turnsExecuted ?? 0;
          const remaining = targetTurns - alreadyDone;
          if (remaining <= 0) {
            plan = {
              ...plan,
              beats: plan.beats.map((b, i) => (i === beatIdx ? { ...b, status: "done" } : b)),
              updatedAt: Math.floor(Date.now() / 1000),
            };
            await persistPlan(startProjectPath, startStoryId, sceneId, plan);
          } else {
            const liveStory = get().activeStory;
            const liveScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
            const curTurns = get().sceneRuns[sceneId]?.turns ?? [];
            if (!liveStory || !liveScene || liveScene.status === "discarded") break;

            const presentIds = currentPresentCastIds(liveScene.castIds, curTurns);
            const presentCast = liveStory.cast.filter((c) => presentIds.includes(c.id));
            const stanceNow = get().stance;
            const isHumanControlled = (m: StoryCastMember) =>
              m.control === "player" || (stanceNow.mode === "takeover" && stanceNow.castId === m.id);

            const validTargets = (beat.targetCastIds ?? []).filter((id) => presentIds.includes(id));
            const firstTargetMember = validTargets.length
              ? presentCast.find((c) => c.id === validTargets[0])
              : undefined;

            // Decision 1: if targeting a player/taken-over role up front, pause immediately and hand control to player.
            if (!wasBlockedBefore && alreadyDone === 0 && firstTargetMember && isHumanControlled(firstTargetMember)) {
              plan = {
                ...plan,
                status: "paused",
                beats: plan.beats.map((b, i) =>
                  i === beatIdx ? { ...b, status: "blocked-player" } : b),
                updatedAt: Math.floor(Date.now() / 1000),
              };
              await persistPlan(startProjectPath, startStoryId, sceneId, plan);
              patchSceneRun(sceneId, (cur) => ({
                ...cur,
                pauseReason: "awaiting-player",
                awaitingTargetName: firstTargetMember.name,
              }));
              break;
            }

            const explicitTargets = alreadyDone > 0 || wasBlockedBefore
              ? validTargets.filter((id) => {
                  const m = presentCast.find((c) => c.id === id);
                  return m ? !isHumanControlled(m) : false;
                })
              : validTargets;

            const aiAvailable = presentCast.some((c) => !isHumanControlled(c));
            const firstHumanPresent = presentCast.find((c) => isHumanControlled(c));

            if (!explicitTargets.length && !aiAvailable) {
              if (firstHumanPresent) {
                plan = {
                  ...plan,
                  status: "paused",
                  beats: plan.beats.map((b, i) =>
                    i === beatIdx ? { ...b, status: "blocked-player" } : b),
                  updatedAt: Math.floor(Date.now() / 1000),
                };
                await persistPlan(startProjectPath, startStoryId, sceneId, plan);
                patchSceneRun(sceneId, (cur) => ({
                  ...cur,
                  pauseReason: "awaiting-player",
                  awaitingTargetName: firstHumanPresent.name,
                }));
                break;
              }
              plan = {
                ...plan,
                beats: plan.beats.map((b, i) => (i === beatIdx ? { ...b, status: "done" } : b)),
                updatedAt: Math.floor(Date.now() / 1000),
              };
              await persistPlan(startProjectPath, startStoryId, sceneId, plan);
            } else {
              const beforeTurnIdx = curTurns.slice(-1)[0]?.index ?? 0;
              const priorBeatActorIds = (beat.producedTurnIndices ?? [])
                .map((idx) => curTurns.find((t) => t.index === idx))
                .filter((t): t is StoryTurn => Boolean(t && t.kind === "dialogue" && t.controlledBy === "agent" && t.actorId))
                .map((t) => t.actorId!);
              const outcome = await runOrchestrationWithController(
                sceneId,
                controller,
                {
                  trigger: "director-beat",
                  ...(explicitTargets.length ? { explicitTargets } : {}),
                  ...(beat.directorCue?.trim() ? { directorNote: beat.directorCue.trim() } : {}),
                  ...(priorBeatActorIds.length ? { priorBeatActorIds } : {}),
                  requestedLimit: remaining,
                  beatContext: {
                    approach: plan.approach,
                    beatTitle: beat.title,
                    beatDetail: beat.detail,
                  },
                },
                startProjectPath,
                startStoryId,
              );
              const turnsAfter = get().sceneRuns[sceneId]?.turns ?? [];
              const newIndices = turnsAfter.filter((t) => t.index > beforeTurnIdx).map((t) => t.index);
              const produced = [...new Set([...(beat.producedTurnIndices ?? []), ...newIndices])];
              const nextExecuted = alreadyDone + (outcome?.burstCompleted ?? 0);

              if (!isCurrentRun() || controller.signal.aborted || outcome?.pauseReason === "aborted") {
                if (isCurrentRun()) {
                  plan = {
                    ...plan,
                    status: "paused",
                    beats: plan.beats.map((b, i) =>
                      i === beatIdx
                        ? { ...b, status: "pending", turnsExecuted: nextExecuted, producedTurnIndices: produced }
                        : b),
                    updatedAt: Math.floor(Date.now() / 1000),
                  };
                  await persistPlan(startProjectPath, startStoryId, sceneId, plan);
                }
                break;
              }

              if (outcome?.failed || get().sceneRuns[sceneId]?.error) {
                plan = {
                  ...plan,
                  status: "paused",
                  beats: plan.beats.map((b, i) =>
                    i === beatIdx
                      ? { ...b, status: "pending", turnsExecuted: nextExecuted, producedTurnIndices: produced }
                      : b),
                  updatedAt: Math.floor(Date.now() / 1000),
                };
                await persistPlan(startProjectPath, startStoryId, sceneId, plan);
                break;
              }

              if (outcome?.pauseReason === "awaiting-player") {
                plan = {
                  ...plan,
                  status: "paused",
                  beats: plan.beats.map((b, i) =>
                    i === beatIdx
                      ? { ...b, status: "blocked-player", turnsExecuted: nextExecuted, producedTurnIndices: produced }
                      : b),
                  updatedAt: Math.floor(Date.now() / 1000),
                };
                await persistPlan(startProjectPath, startStoryId, sceneId, plan);
                break;
              }

              plan = {
                ...plan,
                beats: plan.beats.map((b, i) =>
                  i === beatIdx
                    ? { ...b, status: "done", turnsExecuted: nextExecuted, producedTurnIndices: produced }
                    : b),
                updatedAt: Math.floor(Date.now() / 1000),
              };
              await persistPlan(startProjectPath, startStoryId, sceneId, plan);
              if (isCurrentRun()) {
                patchSceneRun(sceneId, (cur) => ({
                  ...cur,
                  pauseReason: "idle",
                  awaitingTargetName: null,
                  burstCompleted: 0,
                }));
              }
            }
          }
        } else if (beat.kind === "transition") {
          const saved = await streamTurnText("transition", beat, "transitioning", "roleplay:director-narrate");
          if (!isCurrentRun()) break;

          const slotKey = `story-director-trans:${sceneId}:${++slotSeq}`;
          let suggestion: TransitionSuggestion | null = null;
          if (!(await acquireSlot(slotKey, controller.signal))) break;
          let transResolvedModelId: string | null = null;
          try {
            const connRes = await resolveDirectorConn(startProjectPath, "roleplay:director-transition", controller.signal);
            if (!connRes.ok) throw new Error(connRes.error);
            if (!connRes.resolved.modelGroup) transResolvedModelId = connRes.resolved.model.id;
            const liveStory = get().activeStory;
            const liveTimeline = get().activeTimeline;
            const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
            if (liveStory && liveTimeline && liveScene) {
              patchSceneRun(sceneId, (cur) => ({ ...cur, directorBusy: "transitioning", directorStreamingText: "" }));
              const curIdx = liveTimeline.nodes.findIndex((n) => n.id === liveScene.timelineNodeId);
              const nextNodeLabel = curIdx >= 0 && curIdx + 1 < liveTimeline.nodes.length
                ? liveTimeline.nodes[curIdx + 1].label
                : null;
              const context = await buildDirectorContext({
                projectPath: startProjectPath,
                story: liveStory,
                timeline: liveTimeline,
                scene: liveScene,
                turns: get().sceneRuns[sceneId]?.turns ?? [],
                loreIndex: useLoreStore.getState().index,
                loreScope: useLoreStore.getState().scope,
              });
              suggestion = await draftTransitionSuggestion({
                conn: connRes.conn,
                accounting: connRes.accounting,
                context,
                nextNodeLabel,
                hint: beat.detail,
                directorInstruction: liveStory.meta.director?.instruction,
                signal: controller.signal,
              });
              if (transResolvedModelId) recordRunOutcome(transResolvedModelId, null);
            }
          } catch (err) {
            if ((err as Error).name !== "AbortError" && !controller.signal.aborted && transResolvedModelId) {
              recordRunOutcome(transResolvedModelId, err instanceof Error ? err.message : String(err));
            }
            throw err;
          } finally {
            releaseSlot(slotKey);
            if (isCurrentRun()) {
              patchSceneRun(sceneId, (cur) => ({ ...cur, directorBusy: "idle", directorStreamingText: "" }));
            }
          }
          if (!isCurrentRun() || controller.signal.aborted) break;
          const produced = [
            ...(beat.producedTurnIndices ?? []),
            ...(saved ? [saved.index] : []),
          ];
          plan = {
            ...plan,
            transitionSuggestion: suggestion,
            beats: plan.beats.map((b, i) =>
              i === beatIdx ? { ...b, status: "done", producedTurnIndices: produced } : b),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          await persistPlan(startProjectPath, startStoryId, sceneId, plan);
        }

        if (!isCurrentRun()) break;
        const hasPending = plan.beats.some((b) => b.status === "pending" || b.status === "blocked-player");
        if (!hasPending) {
          plan = { ...plan, status: "completed", updatedAt: Math.floor(Date.now() / 1000) };
          await persistPlan(startProjectPath, startStoryId, sceneId, plan);
          break;
        }
        if (opts?.singleStep) {
          plan = { ...plan, status: "paused", updatedAt: Math.floor(Date.now() / 1000) };
          await persistPlan(startProjectPath, startStoryId, sceneId, plan);
          break;
        }
      }
    } catch (e) {
      if ((e as Error).name === "AbortError" || controller.signal.aborted) {
        if (isCurrentRun() && plan.status === "running") {
          const paused: StoryDirectorPlan = {
            ...plan,
            status: "paused",
            beats: plan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          await persistPlan(startProjectPath, startStoryId, sceneId, paused).catch(() => {});
        }
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        if (isCurrentRun()) {
          const paused: StoryDirectorPlan = {
            ...plan,
            status: "paused",
            beats: plan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          await persistPlan(startProjectPath, startStoryId, sceneId, paused).catch(() => {});
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            directorBusy: "idle",
            directorStreamingText: "",
            runningActorId: null,
            streamingText: "",
            error: msg,
          }));
        }
      }
    } finally {
      const wasOwner = isCurrentRun();
      if (sceneAborts.get(sceneId) === controller) {
        sceneAborts.delete(sceneId);
      }
      if (wasOwner) {
        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          runningActorId: null,
          streamingText: "",
          directorBusy: "idle",
          directorStreamingText: "",
        }));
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
          director: defaultDirectorConfig(),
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

    setCastModel: async (castId, modelId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const normalized = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
      await queueStoryWrite(storyId, async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const target = curStory.cast.find((c) => c.id === castId);
        if (!target || target.control !== "agent" || target.modelId === normalized) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: { ...curStory.meta, updatedAt: nowSec },
          cast: curStory.cast.map((c) => (c.id === castId ? { ...c, modelId: normalized, updatedAt: nowSec } : c)),
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    setDirectorModel: async (modelId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const normalized = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
      await queueStoryWrite(storyId, async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const curDirector = curStory.meta.director ?? defaultDirectorConfig();
        if (curDirector.modelId === normalized) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: {
            ...curStory.meta,
            director: { ...curDirector, modelId: normalized },
            updatedAt: nowSec,
          },
          cast: curStory.cast,
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    setDirectorInstruction: async (instruction) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const cleaned = instruction.trim();
      await queueStoryWrite(storyId, async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const curDirector = curStory.meta.director ?? defaultDirectorConfig();
        if (curDirector.instruction === cleaned) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: {
            ...curStory.meta,
            director: { ...curDirector, instruction: cleaned },
            updatedAt: nowSec,
          },
          cast: curStory.cast,
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    resetAllCastModels: async () => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      await queueStoryWrite(storyId, async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const curDirector = curStory.meta.director ?? defaultDirectorConfig();
        const hasDirectorPinned = curDirector.modelId !== null;
        const hasCastPinned = curStory.cast.some((c) => c.control === "agent" && c.modelId !== null);
        if (!hasDirectorPinned && !hasCastPinned) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: {
            ...curStory.meta,
            director: hasDirectorPinned ? { ...curDirector, modelId: null } : curDirector,
            updatedAt: nowSec,
          },
          cast: curStory.cast.map((c) =>
            c.control === "agent" && c.modelId !== null ? { ...c, modelId: null, updatedAt: nowSec } : c),
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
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
      const savedStory = await queueStoryWrite(storyId, async () => {
        if (gen !== loadGeneration || get().projectPath !== projectPath) return null;
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline ?? activeTimeline;
        const curScene = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curStory || curStory.meta.id !== storyId || !curScene) return null;
        const nextStory: StoryFile = {
          ...curStory,
          meta: { ...curStory.meta, activeSceneId: sceneId, cursorNodeId: curScene.timelineNodeId },
        };
        await saveStoryFile(projectPath, nextStory);
        if (gen === loadGeneration && get().projectPath === projectPath && get().activeStory?.meta.id === storyId) {
          set({ activeStory: nextStory });
        }
        return nextStory;
      });
      if (!savedStory || gen !== loadGeneration || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const parsedTurns = await queueTranscriptWrite(
        sceneId,
        async () => (await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, sceneId))).turns,
      );
      if (gen !== loadGeneration || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const latestStory = get().activeStory!;
      const latestTimeline = get().activeTimeline ?? activeTimeline;
      const latestScene = latestTimeline.scenes.find((s) => s.id === sceneId) ?? scene;

      set((st) => {
        const nextUnread = { ...st.unreadByScene };
        delete nextUnread[sceneId];
        const existingRun = st.sceneRuns[sceneId];
        const effectiveTurns =
          existingRun?.loaded && existingRun.turns.length > parsedTurns.length
            ? existingRun.turns
            : parsedTurns;
        return {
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
      await loadSceneAndCastContexts(projectPath, latestStory, latestTimeline, sceneId, gen);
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
        const premiseChanged = patch.premise !== undefined && patch.premise.trim() !== preSaveScene.premise.trim();
        const nextScene: StoryScene = { ...preSaveScene, ...patch, updatedAt: nowSec };
        const mergedTimeline: TimelineFile = {
          ...preSaveTimeline,
          scenes: preSaveTimeline.scenes.map((s) => (s.id === sceneId ? nextScene : s)),
        };
        await saveTimelineFile(projectPath, storyId, mergedTimeline);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        const liveStory = get().activeStory;
        const seededCastIds = premiseChanged && get().activeSceneId === sceneId && liveStory
          ? liveStory.cast
              .filter((m) => m.control === "agent" && actorSignatures.has(`${storyId}:${sceneId}:${m.id}`))
              .map((m) => m.id)
          : [];
        for (const id of seededCastIds) bumpStaticRev(id);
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
          const nextContexts = seededCastIds.length > 0 && st.activeSceneId === sceneId
            ? (() => {
                const copy = { ...st.actorContexts };
                for (const id of seededCastIds) {
                  if (copy[id]) copy[id] = { ...copy[id], contextStale: true };
                }
                return copy;
              })()
            : undefined;
          return {
            activeTimeline: {
              ...st.activeTimeline,
              scenes: st.activeTimeline.scenes.map((s) => (s.id === sceneId ? { ...cur, ...patch, updatedAt: nowSec } : s)),
            },
            ...(nextContexts ? { actorContexts: nextContexts } : {}),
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
      const projectPath = get().projectPath;
      const storyId = get().activeStory?.meta.id;
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        runningActorId: null,
        streamingText: "",
        directorBusy: "idle",
        directorStreamingText: "",
        directorPlan: pauseRunningDirectorPlan(projectPath, storyId, sceneId, cur.directorPlan),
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

      const wasBlockedPlayer = Boolean(
        get().sceneRuns[sceneId]?.directorPlan?.beats.some((b) => b.status === "blocked-player"),
      );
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
      if (wasBlockedPlayer) {
        const curPlan = get().sceneRuns[sceneId]?.directorPlan;
        if (curPlan) {
          const blockedIdx = curPlan.beats.findIndex((b) => b.status === "blocked-player");
          if (blockedIdx >= 0) {
            const nextBeats = curPlan.beats.map((b, i) => {
              if (i !== blockedIdx) return b;
              const nextExec = (b.turnsExecuted ?? 0) + 1;
              const nextProduced = [...new Set([...(b.producedTurnIndices ?? []), turn.index])];
              const targetMax = clampAutoTurnLimit(b.maxTurns ?? 2);
              return {
                ...b,
                turnsExecuted: nextExec,
                producedTurnIndices: nextProduced,
                status: (nextExec >= targetMax ? "done" : "pending") as DirectorBeat["status"],
              };
            });
            const hasMore = nextBeats.some((b) => b.status === "pending" || b.status === "blocked-player");
            const nextPlan: StoryDirectorPlan = {
              ...curPlan,
              status: hasMore ? "paused" : "completed",
              beats: nextBeats,
              updatedAt: Math.floor(Date.now() / 1000),
            };
            await persistPlan(projectPath, storyId, sceneId, nextPlan);
          }
        }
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
        !wasBlockedPlayer
        && (
          resolvedExplicit.length > 0
          || (effectiveVisibility === "public" && latestScene.interaction.fallbackMode !== "pause")
        );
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
          const curScene = curTimeline.scenes.find((s) => s.id === activeSceneId);
          await refreshStoryStaticContext({
            history: session.history,
            meta: session.meta,
            member: curMember,
            personaCard,
            primaryText,
            shared: curStory.meta.sharedKnowledge,
            scenePremise: curScene?.premise ?? "",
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
          const existingPlan = get().sceneRuns[sceneId]?.directorPlan
            ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
          let rolledBackPlan: StoryDirectorPlan | null = existingPlan;
          if (existingPlan) {
            let clearTransition = false;
            const rolledBeats = existingPlan.beats.map((b) => {
              const prevIndices = b.producedTurnIndices ?? [];
              const hadRemovedTurn = prevIndices.some((n) => n >= beforeTurnIndex);
              const keptIndices = prevIndices.filter((n) => n < beforeTurnIndex);
              const touched = hadRemovedTurn || b.status === "active" || b.status === "blocked-player";
              if (!touched) return b;
              if (b.kind === "transition") clearTransition = true;
              const nextStatus: DirectorBeat["status"] =
                b.status === "skipped" ? "skipped" : "pending";
              const keptDialogueCount = b.kind === "interact"
                ? keptIndices.filter((idx) => {
                    const t = keptTurns.find((kt) => kt.index === idx);
                    return t?.kind === "dialogue";
                  }).length
                : undefined;
              return {
                ...b,
                status: nextStatus,
                ...(keptIndices.length ? { producedTurnIndices: keptIndices } : { producedTurnIndices: undefined }),
                ...(keptDialogueCount !== undefined
                  ? { turnsExecuted: keptDialogueCount }
                  : b.turnsExecuted !== undefined
                    ? { turnsExecuted: 0 }
                    : {}),
              };
            });
            const hasPending = rolledBeats.some((b) => b.status === "pending" || b.status === "blocked-player");
            rolledBackPlan = {
              ...existingPlan,
              status: existingPlan.status === "draft"
                ? "draft"
                : hasPending
                  ? "paused"
                  : "completed",
              beats: rolledBeats,
              ...(clearTransition ? { transitionSuggestion: null } : {}),
              updatedAt: Math.floor(Date.now() / 1000),
            };
            await queuePlanWrite(sceneId, () => saveDirectorPlan(projectPath, storyId, sceneId, rolledBackPlan!));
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
            ...(existingPlan ? { directorPlan: rolledBackPlan, directorPlanLoaded: true } : {}),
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

    planDirectorProgression: async (sceneId, idea, revisionNote) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "discarded") return;

      const trimmedIdea = idea !== undefined ? idea.trim() : initialScene.goal;
      if (idea !== undefined && trimmedIdea !== initialScene.goal) {
        await get().updateSceneMeta(sceneId, { goal: trimmedIdea });
      }
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      get().stopSceneRun(sceneId);
      const controller = new AbortController();
      sceneAborts.set(sceneId, controller);
      const isCurrentRun = () =>
        sceneAborts.get(sceneId) === controller
        && get().projectPath === projectPath
        && get().activeStory?.meta.id === storyId;

      const slotKey = `story-director-plan:${sceneId}:${++slotSeq}`;
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        directorBusy: "planning",
        directorStreamingText: "",
        error: null,
      }));

      let resolvedModelId: string | null = null;
      try {
        if (!(await acquireSlot(slotKey, controller.signal))) {
          throw new DOMException("Aborted", "AbortError");
        }
        const connRes = await resolveDirectorConn(projectPath, "roleplay:director-plan", controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) resolvedModelId = connRes.resolved.model.id;

        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
        if (!curStory || !curTimeline || !curScene || curScene.status === "discarded") return;

        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        controller.signal.throwIfAborted();
        if (!isCurrentRun()) return;

        const context = await buildDirectorContext({
          projectPath,
          story: curStory,
          timeline: curTimeline,
          scene: curScene,
          turns,
          loreIndex: useLoreStore.getState().index,
          loreScope: useLoreStore.getState().scope,
        });
        const existingPlan = get().sceneRuns[sceneId]?.directorPlan ?? null;
        const plan = await planSceneProgression({
          conn: connRes.conn,
          accounting: connRes.accounting,
          context,
          authorIdea: trimmedIdea,
          directorInstruction: curStory.meta.director?.instruction,
          revisionFeedback: revisionNote,
          existingPlan,
          signal: controller.signal,
        });
        if (resolvedModelId) recordRunOutcome(resolvedModelId, null);
        if (!isCurrentRun() || controller.signal.aborted) return;

        await persistPlan(projectPath, storyId, sceneId, plan);
      } catch (e) {
        if ((e as Error).name !== "AbortError" && !controller.signal.aborted && isCurrentRun()) {
          const msg = e instanceof Error ? e.message : String(e);
          if (resolvedModelId) recordRunOutcome(resolvedModelId, msg);
          patchSceneRun(sceneId, (cur) => ({ ...cur, error: msg }));
          throw e;
        }
      } finally {
        const wasOwner = isCurrentRun();
        releaseSlot(slotKey);
        if (sceneAborts.get(sceneId) === controller) sceneAborts.delete(sceneId);
        if (wasOwner) {
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            directorBusy: "idle",
            directorStreamingText: "",
          }));
        }
      }
    },

    updateDirectorPlanDraft: async (sceneId, updater) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const curPlan = get().sceneRuns[sceneId]?.directorPlan
        ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
      if (!curPlan) return;
      const updated: StoryDirectorPlan = {
        ...updater(curPlan),
        updatedAt: Math.floor(Date.now() / 1000),
      };
      await persistPlan(projectPath, storyId, sceneId, updated);
    },

    approveAndRunDirectorPlan: async (sceneId, opts) => {
      await executeDirectorPlan(sceneId, opts);
    },

    resumeDirectorPlan: async (sceneId, opts) => {
      await executeDirectorPlan(sceneId, opts);
    },

    pauseDirectorPlan: async (sceneId) => {
      const { projectPath, activeStory } = get();
      get().stopSceneRun(sceneId);
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const curPlan = get().sceneRuns[sceneId]?.directorPlan;
      if (curPlan && curPlan.status !== "draft" && curPlan.status !== "completed") {
        const paused: StoryDirectorPlan = {
          ...curPlan,
          status: "paused",
          beats: curPlan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        await persistPlan(projectPath, storyId, sceneId, paused);
      }
    },

    skipCurrentDirectorBeat: async (sceneId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const curPlan = get().sceneRuns[sceneId]?.directorPlan
        ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
      if (!curPlan || curPlan.status === "running") return;
      const idx = curPlan.beats.findIndex(
        (b) => b.status === "pending" || b.status === "active" || b.status === "blocked-player",
      );
      if (idx < 0) return;
      const nextBeats = curPlan.beats.map((b, i) =>
        i === idx ? { ...b, status: "skipped" as const } : b);
      const hasMore = nextBeats.some((b) => b.status === "pending" || b.status === "blocked-player");
      const nextPlan: StoryDirectorPlan = {
        ...curPlan,
        status: hasMore ? "paused" : "completed",
        beats: nextBeats,
        updatedAt: Math.floor(Date.now() / 1000),
      };
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        pauseReason: "idle",
        awaitingTargetName: null,
      }));
      await persistPlan(projectPath, storyId, sceneId, nextPlan);
    },

    clearDirectorPlan: async (sceneId) => {
      const { projectPath, activeStory } = get();
      get().stopSceneRun(sceneId);
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        directorPlan: null,
        directorPlanLoaded: true,
        pauseReason: "idle",
        awaitingTargetName: null,
      }));
      await queuePlanWrite(sceneId, () => removeDirectorPlanFile(projectPath, storyId, sceneId));
    },

    writeDirectorNarration: async (sceneId, hint) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "discarded") return;

      get().stopSceneRun(sceneId);
      const controller = new AbortController();
      sceneAborts.set(sceneId, controller);
      const isCurrentRun = () =>
        sceneAborts.get(sceneId) === controller
        && get().projectPath === projectPath
        && get().activeStory?.meta.id === storyId;

      const slotKey = `story-director-narrate:${sceneId}:${++slotSeq}`;
      let pending: string | null = null;
      const throttle = createStreamThrottle(() => {
        const next = pending;
        pending = null;
        if (next === null || !isCurrentRun()) return;
        patchSceneRun(sceneId, (cur) => ({ ...cur, directorStreamingText: next }));
      });

      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        directorBusy: "narrating",
        directorStreamingText: "",
        error: null,
      }));

      let resolvedModelId: string | null = null;
      try {
        if (!(await acquireSlot(slotKey, controller.signal))) {
          throw new DOMException("Aborted", "AbortError");
        }
        const connRes = await resolveDirectorConn(projectPath, "roleplay:director-narrate", controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) resolvedModelId = connRes.resolved.model.id;

        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
        if (!curStory || !curTimeline || !curScene || curScene.status === "discarded") return;
        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        controller.signal.throwIfAborted();
        if (!isCurrentRun()) return;

        const context = await buildDirectorContext({
          projectPath,
          story: curStory,
          timeline: curTimeline,
          scene: curScene,
          turns,
          loreIndex: useLoreStore.getState().index,
          loreScope: useLoreStore.getState().scope,
        });
        const text = await streamDirectorNarration({
          conn: connRes.conn,
          accounting: connRes.accounting,
          context,
          mode: "narration",
          hint,
          directorInstruction: curStory.meta.director?.instruction,
          signal: controller.signal,
          onText: (acc) => {
            pending = acc;
            throttle.schedule();
          },
        });
        throttle.flush();
        if (resolvedModelId) recordRunOutcome(resolvedModelId, null);
        if (!isCurrentRun() || controller.signal.aborted) return;

        await appendDirectorTurn(projectPath, storyId, sceneId, text, controller.signal, isCurrentRun);
      } catch (e) {
        throttle.flush();
        if ((e as Error).name !== "AbortError" && !controller.signal.aborted && isCurrentRun()) {
          const msg = e instanceof Error ? e.message : String(e);
          if (resolvedModelId) recordRunOutcome(resolvedModelId, msg);
          patchSceneRun(sceneId, (cur) => ({ ...cur, error: msg }));
          throw e;
        }
      } finally {
        const wasOwner = isCurrentRun();
        throttle.flush();
        releaseSlot(slotKey);
        if (sceneAborts.get(sceneId) === controller) sceneAborts.delete(sceneId);
        if (wasOwner) {
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            directorBusy: "idle",
            directorStreamingText: "",
          }));
        }
      }
    },

    draftSceneTransition: async (sceneId, hint) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || initialScene.status === "discarded") return;

      get().stopSceneRun(sceneId);
      const controller = new AbortController();
      sceneAborts.set(sceneId, controller);
      const isCurrentRun = () =>
        sceneAborts.get(sceneId) === controller
        && get().projectPath === projectPath
        && get().activeStory?.meta.id === storyId;

      const slotKey = `story-director-trans:${sceneId}:${++slotSeq}`;
      let pending: string | null = null;
      const throttle = createStreamThrottle(() => {
        const next = pending;
        pending = null;
        if (next === null || !isCurrentRun()) return;
        patchSceneRun(sceneId, (cur) => ({ ...cur, directorStreamingText: next }));
      });

      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        directorBusy: "transitioning",
        directorStreamingText: "",
        error: null,
      }));

      let activeStepModelId: string | null = null;
      try {
        if (!(await acquireSlot(slotKey, controller.signal))) {
          throw new DOMException("Aborted", "AbortError");
        }
        const connRes = await resolveDirectorConn(projectPath, "roleplay:director-narrate", controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) activeStepModelId = connRes.resolved.model.id;

        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
        if (!curStory || !curTimeline || !curScene || curScene.status === "discarded") return;

        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        controller.signal.throwIfAborted();
        if (!isCurrentRun()) return;

        const context = await buildDirectorContext({
          projectPath,
          story: curStory,
          timeline: curTimeline,
          scene: curScene,
          turns,
          loreIndex: useLoreStore.getState().index,
          loreScope: useLoreStore.getState().scope,
        });
        const bridgeText = await streamDirectorNarration({
          conn: connRes.conn,
          accounting: connRes.accounting,
          context,
          mode: "transition",
          hint,
          directorInstruction: curStory.meta.director?.instruction,
          signal: controller.signal,
          onText: (acc) => {
            pending = acc;
            throttle.schedule();
          },
        });
        throttle.flush();
        if (activeStepModelId) recordRunOutcome(activeStepModelId, null);
        if (!isCurrentRun() || controller.signal.aborted) return;

        const saved = await appendDirectorTurn(
          projectPath,
          storyId,
          sceneId,
          bridgeText,
          controller.signal,
          isCurrentRun,
        );
        if (!isCurrentRun() || controller.signal.aborted) return;

        const liveStory = get().activeStory ?? curStory;
        const liveTimeline = get().activeTimeline ?? curTimeline;
        const liveScene = liveTimeline.scenes.find((s) => s.id === sceneId) ?? curScene;
        const liveRun = get().sceneRuns[sceneId];
        const updatedContext = await buildDirectorContext({
          projectPath,
          story: liveStory,
          timeline: liveTimeline,
          scene: liveScene,
          turns: liveRun?.loaded ? liveRun.turns : turns,
          loreIndex: useLoreStore.getState().index,
          loreScope: useLoreStore.getState().scope,
        });
        const curIdx = liveTimeline.nodes.findIndex((n) => n.id === liveScene.timelineNodeId);
        const nextNodeLabel = curIdx >= 0 && curIdx + 1 < liveTimeline.nodes.length
          ? liveTimeline.nodes[curIdx + 1].label
          : null;
        const transConnRes = await resolveDirectorConn(projectPath, "roleplay:director-transition", controller.signal);
        if (!transConnRes.ok) throw new Error(transConnRes.error);
        activeStepModelId = transConnRes.resolved.modelGroup ? null : transConnRes.resolved.model.id;
        const suggestion = await draftTransitionSuggestion({
          conn: transConnRes.conn,
          accounting: transConnRes.accounting,
          context: updatedContext,
          nextNodeLabel,
          hint,
          directorInstruction: curStory.meta.director?.instruction,
          signal: controller.signal,
        });
        if (activeStepModelId) recordRunOutcome(activeStepModelId, null);
        if (!isCurrentRun() || controller.signal.aborted) return;

        const nowMs = Date.now();
        const nowSec = Math.floor(nowMs / 1000);
        const curPlan = get().sceneRuns[sceneId]?.directorPlan
          ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
        if (!isCurrentRun() || controller.signal.aborted) return;
        const nextPlan: StoryDirectorPlan = curPlan
          ? {
              ...curPlan,
              transitionSuggestion: suggestion,
              updatedAt: nowSec,
            }
          : {
              id: generatePlanId(nowMs, Math.random()),
              sceneId,
              authorIdea: hint?.trim() ?? "",
              approach: hint?.trim() || "衔接转入下一场",
              status: "completed",
              beats: [
                {
                  id: "b1",
                  kind: "transition",
                  title: "转场衔接",
                  detail: hint?.trim() || "撰写收束描写并起草下场信息",
                  status: "done",
                  ...(saved ? { producedTurnIndices: [saved.index] } : {}),
                },
              ],
              transitionSuggestion: suggestion,
              createdAt: nowSec,
              updatedAt: nowSec,
            };
        await persistPlan(projectPath, storyId, sceneId, nextPlan);
      } catch (e) {
        throttle.flush();
        if ((e as Error).name !== "AbortError" && !controller.signal.aborted && isCurrentRun()) {
          const msg = e instanceof Error ? e.message : String(e);
          if (activeStepModelId) recordRunOutcome(activeStepModelId, msg);
          patchSceneRun(sceneId, (cur) => ({ ...cur, error: msg }));
          throw e;
        }
      } finally {
        const wasOwner = isCurrentRun();
        throttle.flush();
        releaseSlot(slotKey);
        if (sceneAborts.get(sceneId) === controller) sceneAborts.delete(sceneId);
        if (wasOwner) {
          patchSceneRun(sceneId, (cur) => ({
            ...cur,
            directorBusy: "idle",
            directorStreamingText: "",
          }));
        }
      }
    },

    applyTransitionSuggestion: async (sceneId, suggestion) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      const storyId = activeStory.meta.id;
      const sourceScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!sourceScene) return null;

      const curIdx = activeTimeline.nodes.findIndex((n) => n.id === sourceScene.timelineNodeId);
      const validCastSet = new Set(activeStory.cast.map((c) => c.id));
      const cleanCastIds = suggestion.suggestedCastIds.filter((id) => validCastSet.has(id));
      const nextTitle = suggestion.nextSceneTitle.trim() || "下一场";
      const nextPremise = suggestion.nextScenePremise.trim();

      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      let nextNodes = [...activeTimeline.nodes];
      let targetNodeId: string;

      if (curIdx >= 0 && curIdx + 1 < nextNodes.length) {
        targetNodeId = nextNodes[curIdx + 1].id;
        nextNodes = nextNodes.map((n, i) => {
          if (i === curIdx) return { ...n, status: "settled" as const };
          if (i === curIdx + 1 && n.status === "planned") return { ...n, status: "active" as const };
          return n;
        });
      } else {
        targetNodeId = generateNodeId(nowMs, Math.random());
        nextNodes = nextNodes.map((n, i) => (i === curIdx ? { ...n, status: "settled" as const } : n));
        nextNodes.push({
          id: targetNodeId,
          label: nextTitle,
          summary: "",
          status: "active",
        });
      }

      // Reuse an untouched empty draft scene on targetNodeId if available, otherwise create a new scene.
      const candidateEmpty = activeTimeline.scenes.find((s) => {
        if (s.timelineNodeId !== targetNodeId || s.status !== "draft" || s.premise.trim()) return false;
        const loadedTurns = get().sceneRuns[s.id]?.turns;
        return !loadedTurns || loadedTurns.length === 0;
      });

      let reusedEmpty = false;
      if (candidateEmpty) {
        const candidateTurns = await ensureSceneTurns(projectPath, storyId, candidateEmpty.id);
        reusedEmpty = candidateTurns.length === 0;
      }

      const liveStoryAfterCheck = get().activeStory;
      const liveTimelineAfterCheck = get().activeTimeline;
      if (
        get().projectPath !== projectPath
        || !liveStoryAfterCheck
        || liveStoryAfterCheck.meta.id !== storyId
        || !liveTimelineAfterCheck
      ) {
        return null;
      }

      let targetScene: StoryScene;
      let nextScenes: StoryScene[];
      if (reusedEmpty && candidateEmpty) {
        targetScene = {
          ...candidateEmpty,
          title: nextTitle,
          premise: nextPremise,
          castIds: cleanCastIds.length ? cleanCastIds : candidateEmpty.castIds,
          updatedAt: nowSec,
        };
        nextScenes = liveTimelineAfterCheck.scenes.map((s) => (s.id === targetScene.id ? targetScene : s));
      } else {
        targetScene = {
          id: generateSceneId(nowMs, Math.random()),
          title: nextTitle,
          timelineNodeId: targetNodeId,
          premise: nextPremise,
          goal: "",
          status: "draft",
          castIds: cleanCastIds,
          interaction: defaultSceneInteraction(),
          createdAt: nowSec,
          updatedAt: nowSec,
        };
        nextScenes = [...liveTimelineAfterCheck.scenes, targetScene];
      }

      const nextTimeline: TimelineFile = { nodes: nextNodes, scenes: nextScenes };
      await saveSceneMeta(projectPath, storyId, targetScene);
      await saveTimelineFile(projectPath, storyId, nextTimeline);

      const savedStory = await queueStoryWrite(storyId, async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return null;
        const updatedStory: StoryFile = {
          ...curStory,
          meta: {
            ...curStory.meta,
            cursorNodeId: targetNodeId,
            activeSceneId: targetScene.id,
            updatedAt: nowSec,
          },
        };
        await saveStoryFile(projectPath, updatedStory);
        if (get().projectPath === projectPath && get().activeStory?.meta.id === storyId) {
          set({ activeStory: updatedStory });
        }
        return updatedStory;
      });
      if (!savedStory) return null;

      const curPlan = get().sceneRuns[sceneId]?.directorPlan
        ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
      if (curPlan?.transitionSuggestion) {
        await persistPlan(projectPath, storyId, sceneId, {
          ...curPlan,
          transitionSuggestion: null,
          updatedAt: nowSec,
        });
      }

      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
      const latestStoryAfter = get().activeStory!;
      const gen = ++loadGeneration;
      set((st) => {
        const nextUnread = { ...st.unreadByScene };
        delete nextUnread[targetScene.id];
        return {
          activeTimeline: nextTimeline,
          activeSceneId: targetScene.id,
          stance: reconcileStance(st.stance, targetScene, st.sceneRuns[targetScene.id]?.turns ?? []),
          unreadByScene: nextUnread,
          ...(!reusedEmpty && !st.sceneRuns[targetScene.id]
            ? {
                sceneRuns: {
                  ...st.sceneRuns,
                  [targetScene.id]: { ...emptySceneRun(), loaded: true, directorPlanLoaded: true },
                },
              }
            : {}),
          storySummaries: { ...st.storySummaries, [storyId]: summaryOf(latestStoryAfter, nextTimeline) },
        };
      });
      await loadSceneAndCastContexts(projectPath, latestStoryAfter, nextTimeline, targetScene.id, gen);
      return targetScene.id;
    },

    dismissTransitionSuggestion: async (sceneId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const curPlan = get().sceneRuns[sceneId]?.directorPlan
        ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
      if (!curPlan || !curPlan.transitionSuggestion) return;
      await persistPlan(projectPath, storyId, sceneId, {
        ...curPlan,
        transitionSuggestion: null,
        updatedAt: Math.floor(Date.now() / 1000),
      });
    },
  };
});
