/**
 * Zustand store for Theater Story Mode (`.ai-writer/roleplay/stories/`).
 *
 * Keeps story state strictly isolated per story and does not touch 1:1 Theater's
 * `roleplayStore`. Cross-store concurrency limits are enforced via `scheduler.ts`.
 */

import { create } from "zustand";
import { backupFile } from "../lib/agent/backup";
import { compactTriggerFor, createSessionMeta, noteTurnStart } from "../lib/agent/compact";
import { summarizeForCompaction } from "../lib/agent/compactRun";
import { routeTools } from "../lib/agent/routing";
import { runAgent } from "../lib/agent/runtime";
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
import { loadApiKey } from "../lib/keyStore";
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
import type { TurnContextTrace } from "../lib/roleplay/trace";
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
} from "../lib/roleplay/story/store";
import { advanceCursor as advanceTimelineCursor, insertNodeAt, removeNode } from "../lib/roleplay/story/timeline";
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
  previewSettlement: (sceneId: string, brief?: string) => Promise<StorySettlementPreview | null>;
  commitSettlement: (
    sceneId: string,
    drafts: ActorSettlementDraft[],
    summaryText: string,
  ) => Promise<void>;
  discardScene: (sceneId: string) => Promise<void>;
  rewindScene: (sceneId: string, beforeTurnIndex: number) => Promise<void>;
  dismissStaleUpstream: (sceneId: string) => Promise<void>;
  sendNarratorTurn: (text: string) => Promise<void>;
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

export const useStoryRoleplayStore = create<StoryRoleplayState>((set, get) => {
  let loadGeneration = 0;
  let slotSeq = 0;
  const activeSlotKeys = new Set<string>();
  const sceneAborts = new Map<string, AbortController>();
  const narratorAborts = new Map<string, AbortController>();
  const workspaces = new Map<string, TaskWorkspaceHandle>();
  const actorSignatures = new Map<string, string>();
  const memoryQueues = new Map<string, Promise<unknown>>();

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

  const abortAllScenes = () => {
    for (const c of sceneAborts.values()) c.abort();
    sceneAborts.clear();
    for (const c of narratorAborts.values()) c.abort();
    narratorAborts.clear();
    for (const key of [...activeSlotKeys]) {
      activeSlotKeys.delete(key);
      releaseRoleplaySlot(key);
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
    const loreIndex = useLoreStore.getState().index;
    const contexts: Record<string, ActorContextState> = {};

    await Promise.all(
      story.cast
        .filter((m) => m.control === "agent")
        .map(async (member) => {
          const doc = await loadMemoryDoc(castMemoryPath(projectPath, story.meta.id, member.id));
          let contextStale = false;
          if (sceneId) {
            const baseline = actorSignatures.get(`${story.meta.id}:${sceneId}:${member.id}`);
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
              if (info && info.signature !== baseline) contextStale = true;
            }
          }
          contexts[member.id] = {
            memory: doc.records,
            memoryStale: false,
            contextStale,
            contextTraceByTurn: get().actorContexts[member.id]?.contextTraceByTurn ?? {},
            compacting: false,
          };
        }),
    );

    let turns: StoryTurn[] = [];
    if (sceneId) {
      const parsed = await loadStoryTranscript(sceneTranscriptPath(projectPath, story.meta.id, sceneId));
      turns = parsed.turns;
    }

    if (gen !== loadGeneration) return;
    set((st) => ({
      actorContexts: contexts,
      ...(sceneId
        ? {
            sceneRuns: {
              ...st.sceneRuns,
              [sceneId]: {
                ...(st.sceneRuns[sceneId] ?? emptySceneRun()),
                turns,
                loaded: true,
              },
            },
          }
        : {}),
    }));
  };

  const mutateCastMemory = async (
    castId: string,
    change: (doc: Awaited<ReturnType<typeof loadMemoryDoc>>) =>
      | { doc: Awaited<ReturnType<typeof loadMemoryDoc>>; record: MemoryRecord }
      | null,
  ): Promise<MemoryRecord | null> => {
    const { projectPath, activeStory } = get();
    if (!projectPath || !activeStory) return null;
    const storyId = activeStory.meta.id;
    const path = castMemoryPath(projectPath, storyId, castId);
    return queueMemoryWrite(path, async () => {
      const doc = await loadMemoryDoc(path, true);
      const res = change(doc);
      if (!res) return null;
      await backupFile(projectPath, path);
      await saveMemoryDoc(path, castId, res.doc);
      if (get().activeStory?.meta.id === storyId) {
        patchActorContext(castId, (c) => ({ ...c, memory: res.doc.records, memoryStale: true }));
      }
      return res.record;
    });
  };

  const executeActorTurn = async (
    sceneId: string,
    castId: string,
    opts: { directorNote?: string; signal: AbortSignal },
  ): Promise<{ explicitPause?: boolean; failed?: boolean }> => {
    const { projectPath, activeStory, activeTimeline } = get();
    if (!projectPath || !activeStory || !activeTimeline) return { failed: true };
    const storyId = activeStory.meta.id;
    const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
    const member = activeStory.cast.find((c) => c.id === castId && c.control === "agent");
    if (!scene || !member) return { failed: true };

    const slotKey = `story:${sceneId}:${castId}:${++slotSeq}`;
    if (!(await acquireSlot(slotKey, opts.signal))) return { failed: true };

    let workspace = workspaces.get(`${storyId}:${sceneId}:${castId}`) ?? null;
    const tailGuard = new StreamTailGuard();
    let lastRawOutput = "";
    let pendingText: string | null = null;
    const stream = createStreamThrottle(() => {
      const next = pendingText;
      pendingText = null;
      if (next === null || opts.signal.aborted) return;
      patchSceneRun(sceneId, (cur) => ({ ...cur, streamingText: next }));
    });

    patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: castId, streamingText: "", error: null }));

    try {
      const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
      const resolved = resolveConn(models, providers, member.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
      if (!resolved.ok) {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: resolved.error }));
        return { failed: true };
      }

      const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
      opts.signal.throwIfAborted();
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
      const castMap = new Map(activeStory.cast.map((c) => [c.id, c] as const));
      const turns = get().sceneRuns[sceneId]?.turns
        ?? (await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, sceneId))).turns;
      const recentSample = turns.slice(-4).map((t) => t.text).join("\n") || member.name;
      const charsPerToken = measureCharsPerToken(recentSample);

      const existingSession = await loadStoryActorSession(projectPath, storyId, sceneId, castId);
      let history: Awaited<ReturnType<typeof prepareStorySeededHistory>>["history"];
      let meta: Awaited<ReturnType<typeof prepareStorySeededHistory>>["meta"];
      let contextTrace: TurnContextTrace;

      if (!existingSession) {
        const seeded = await prepareStorySeededHistory({
          projectPath,
          storyId,
          scene,
          timeline: activeTimeline,
          shared: activeStory.meta.sharedKnowledge,
          member,
          castMap,
          turns,
          loreIndex,
          loreScope,
          loreBudgetChars: loreBudgetTokens * charsPerToken,
          areaBudgetChars: AREA_BUDGET_TOKENS * charsPerToken,
          directorNote: opts.directorNote,
        });
        history = seeded.history;
        meta = seeded.meta;
        actorSignatures.set(`${storyId}:${sceneId}:${castId}`, seeded.contextHash);
        patchActorContext(castId, (c) => ({
          ...c,
          memory: seeded.memoryRecords,
          memoryStale: false,
          contextStale: false,
        }));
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
          scene,
          timeline: activeTimeline,
          shared: activeStory.meta.sharedKnowledge,
          member,
          castMap,
          turns,
          history: existingSession.history,
          meta: existingSession.meta,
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
        history = cont.history;
        meta = existingSession.meta;
        if (cont.memoryRecords) {
          patchActorContext(castId, (c) => ({ ...c, memory: cont.memoryRecords!, memoryStale: false }));
        }
        const prevTraces = get().actorContexts[castId]?.contextTraceByTurn ?? {};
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
      const merged = mergeStoryKnowledge(member, activeStory.meta.sharedKnowledge, loreIndex, loreScope);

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
            activeTimeline,
            castMap,
          ),
          agentMemory: {
            list: async () => (await loadMemoryDoc(castMemoryPath(projectPath, storyId, castId))).records,
            add: async (rec) => {
              const nextTurnNo = (get().sceneRuns[sceneId]?.turns.length ?? turns.length) + 1;
              const record = await mutateCastMemory(castId, (doc) =>
                addRecord(
                  doc,
                  { ...rec, turn: nextTurnNo, scene: 1, storySceneId: sceneId },
                  Math.floor(Date.now() / 1000),
                ),
              );
              if (!record) throw new Error("memory unavailable");
              return record;
            },
            revise: async (recId, patch) => {
              const nextPatch: MemoryPatch =
                patch.status === "done" || patch.status === "void"
                  ? { ...patch, resolvedInSceneId: sceneId }
                  : patch.status === "open"
                    ? { ...patch, resolvedInSceneId: null }
                    : patch;
              return mutateCastMemory(castId, (doc) =>
                reviseRecord(doc, recId, nextPatch, Math.floor(Date.now() / 1000)),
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
      recordRunOutcome(resolved.model.id, null);

      const finalRaw = tailGuard.flush(lastRawOutput);
      const presentIds = currentPresentCastIds(scene.castIds, turns);
      const presentCandidates = activeStory.cast
        .filter((m) => presentIds.includes(m.id))
        .map((m) => ({ id: m.id, name: m.name }));
      const parsed = parseAddresseeTag(finalRaw, presentCandidates, castId);

      if (parsed.cleanText) {
        const latestTurns = get().sceneRuns[sceneId]?.turns ?? turns;
        const nextTurn: StoryTurn = {
          index: latestTurns.length + 1,
          kind: "dialogue",
          actorId: castId,
          actorName: member.name,
          controlledBy: "agent",
          visibility: "public",
          ...(parsed.targetActorIds.length ? { targetActorIds: parsed.targetActorIds } : {}),
          at: Math.floor(Date.now() / 1000),
          text: parsed.cleanText,
        };
        await appendStoryTurn(
          sceneTranscriptPath(projectPath, storyId, sceneId),
          storyId,
          sceneId,
          nextTurn,
        );
        meta.lastSyncedTurnIndex = nextTurn.index;
        await saveStoryActorSession(projectPath, storyId, sceneId, castId, { history, meta });
        patchActorContext(castId, (c) => ({
          ...c,
          contextTraceByTurn: { ...c.contextTraceByTurn, [nextTurn.index]: contextTrace },
        }));
        patchSceneRun(sceneId, (cur) => ({
          ...cur,
          turns: [...latestTurns, nextTurn],
          runningActorId: null,
          streamingText: "",
          loaded: true,
        }));
        if (get().activeSceneId !== sceneId) {
          set((st) => ({ unreadByScene: { ...st.unreadByScene, [sceneId]: true } }));
        }
      } else {
        await saveStoryActorSession(projectPath, storyId, sceneId, castId, { history, meta });
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
      }
      return { explicitPause: parsed.explicitPause };
    } catch (e) {
      stream.flush();
      if ((e as Error).name === "AbortError" || opts.signal.aborted) {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
        return { failed: true };
      }
      const msg = e instanceof Error ? e.message : String(e);
      const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
      const resolved = resolveConn(models, providers, member.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
      if (resolved.ok) recordRunOutcome(resolved.model.id, msg);
      patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: msg }));
      return { failed: true };
    } finally {
      releaseSlot(slotKey);
    }
  };

  const startOrchestration = async (sceneId: string, request: OrchestratorRequest): Promise<void> => {
    sceneAborts.get(sceneId)?.abort();
    const controller = new AbortController();
    sceneAborts.set(sceneId, controller);

    const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
    const scene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
    let cachedRouterConn: ReturnType<typeof connOptions> | undefined;
    if (scene?.interaction.fallbackMode === "director") {
      const resolved = resolveConn(
        models,
        providers,
        scene.interaction.routerModelId ?? activeModelId,
        modelGroups,
        canAutoSelectAsChat,
      );
      if (resolved.ok) {
        const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
        cachedRouterConn = connOptions({ ...resolved, apiKey });
      }
    }

    try {
      await runSceneOrchestration(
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
            patchSceneRun(sceneId, (cur) => ({ ...cur, priorityQueue: rest }));
            return head;
          },
          getRouterConn: () => cachedRouterConn,
          runActorTurn: (cid, o) => executeActorTurn(sceneId, cid, o),
          onProgress: (progress) => {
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
      if (sceneAborts.get(sceneId) === controller) {
        sceneAborts.delete(sceneId);
      }
      patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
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

    reset: () => {
      loadGeneration++;
      abortAllScenes();
      workspaces.clear();
      actorSignatures.clear();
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
      });
    },

    loadStories: async (projectPath) => {
      if (!distributionAllows("roleplay")) return;
      if (get().projectPath === projectPath && get().loaded) return;
      if (get().projectPath !== projectPath) {
        abortAllScenes();
        workspaces.clear();
        actorSignatures.clear();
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
      const { projectPath, storiesIndex, storySummaries } = get();
      if (!projectPath || !distributionAllows("roleplay")) return null;
      abortAllScenes();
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
      const nextIndex: StoriesIndex = {
        activeStoryId: storyId,
        order: [storyId, ...storiesIndex.order],
      };

      await saveStoryFile(projectPath, story);
      await saveTimelineFile(projectPath, storyId, timeline);
      await saveSceneMeta(projectPath, storyId, scene);
      await saveStoriesIndex(projectPath, nextIndex);

      const gen = ++loadGeneration;
      set({
        storiesIndex: nextIndex,
        storySummaries: { ...storySummaries, [storyId]: summaryOf(story, timeline) },
        activeStory: story,
        activeTimeline: timeline,
        activeSceneId: sceneId,
        stance: { mode: "director", targetCastId: null },
        sceneRuns: { [sceneId]: { ...emptySceneRun(), loaded: true } },
        actorContexts: {},
      });
      await loadSceneAndCastContexts(projectPath, story, timeline, sceneId, gen);
      return storyId;
    },

    selectStory: async (storyId) => {
      const { projectPath, storiesIndex } = get();
      if (!projectPath || !storiesIndex.order.includes(storyId)) return;
      abortAllScenes();
      const gen = ++loadGeneration;
      const [story, timeline] = await Promise.all([
        loadStoryFile(projectPath, storyId),
        loadTimelineFile(projectPath, storyId),
      ]);
      if (!story || gen !== loadGeneration) return;
      const nextIndex: StoriesIndex = { ...storiesIndex, activeStoryId: storyId };
      await saveStoriesIndex(projectPath, nextIndex);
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
      if (!target) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const nextStory: StoryFile = {
        ...target,
        meta: { ...target.meta, title: trimmed, updatedAt: nowSec },
      };
      await saveStoryFile(projectPath, nextStory);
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
      const { projectPath, storiesIndex, storySummaries } = get();
      if (!projectPath) return;
      abortAllScenes();
      await deleteStoryDir(projectPath, storyId, Date.now());
      const nextOrder = storiesIndex.order.filter((id) => id !== storyId);
      const nextActiveId =
        storiesIndex.activeStoryId === storyId ? (nextOrder[0] ?? null) : storiesIndex.activeStoryId;
      const nextIndex: StoriesIndex = { activeStoryId: nextActiveId, order: nextOrder };
      await saveStoriesIndex(projectPath, nextIndex);

      const nextSummaries = { ...storySummaries };
      delete nextSummaries[storyId];

      let nextStory: StoryFile | null = null;
      let nextTimeline: TimelineFile | null = null;
      let nextSceneId: string | null = null;
      const gen = ++loadGeneration;
      if (nextActiveId) {
        const [story, timeline] = await Promise.all([
          loadStoryFile(projectPath, nextActiveId),
          loadTimelineFile(projectPath, nextActiveId),
        ]);
        if (gen !== loadGeneration) return;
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
      const nowSec = Math.floor(Date.now() / 1000);
      const nextStory: StoryFile = {
        ...activeStory,
        meta: { ...activeStory.meta, sharedKnowledge: shared, updatedAt: nowSec },
      };
      await saveStoryFile(projectPath, nextStory);
      set((st) => {
        const nextContexts = { ...st.actorContexts };
        for (const id of Object.keys(nextContexts)) {
          nextContexts[id] = { ...nextContexts[id], contextStale: true };
        }
        return {
          activeStory: nextStory,
          actorContexts: nextContexts,
          storySummaries: activeTimeline
            ? { ...st.storySummaries, [nextStory.meta.id]: summaryOf(nextStory, activeTimeline) }
            : st.storySummaries,
        };
      });
    },

    upsertCastMember: async (draft) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return null;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const existing = draft.id ? activeStory.cast.find((c) => c.id === draft.id) : undefined;
      const castId = existing?.id ?? generateCastId(nowMs, Math.random());
      const name = draft.name.trim() || castId;

      let areaId = draft.control === "agent" ? (existing?.areaId ?? null) : null;
      if (draft.control === "agent" && !areaId) {
        const rootDir = storyAreasRoot(projectPath, activeStory.meta.id);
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

      const nextCast = existing
        ? activeStory.cast.map((c) => (c.id === castId ? member : c))
        : [...activeStory.cast, member];
      const nextStory: StoryFile = {
        meta: { ...activeStory.meta, updatedAt: nowSec },
        cast: nextCast,
      };

      await saveCastPersonaCard(projectPath, activeStory.meta.id, member, draft.personaInstruction);
      await saveStoryFile(projectPath, nextStory);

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
            ? { ...st.storySummaries, [nextStory.meta.id]: summaryOf(nextStory, activeTimeline) }
            : st.storySummaries,
        };
      });
      return castId;
    },

    importCastFromSoloAgent: async (agent, instruction) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || agent.kind !== "character") return null;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const castId = generateCastId(nowMs, Math.random());
      const rootDir = storyAreasRoot(projectPath, activeStory.meta.id);
      const areaMeta = await createArea(projectPath, `${agent.name}的旧事`, nowMs, Math.random(), rootDir);
      areaMeta.boundTo = castId;
      await saveAreaMeta(projectPath, areaMeta, rootDir);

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
        meta: { ...activeStory.meta, updatedAt: nowSec },
        cast: [...activeStory.cast, member],
      };

      await saveCastPersonaCard(projectPath, activeStory.meta.id, member, instruction);
      await saveStoryFile(projectPath, nextStory);

      set((st) => ({
        activeStory: nextStory,
        actorContexts: { ...st.actorContexts, [castId]: emptyActorContext() },
        storySummaries: activeTimeline
          ? { ...st.storySummaries, [nextStory.meta.id]: summaryOf(nextStory, activeTimeline) }
          : st.storySummaries,
      }));
      return castId;
    },

    removeCastMember: async (castId) => {
      const { projectPath, activeStory, activeTimeline, stance } = get();
      if (!projectPath || !activeStory) return;
      const target = activeStory.cast.find((c) => c.id === castId);
      if (!target) return;

      // Abort if currently generating for this cast member.
      for (const [scId, run] of Object.entries(get().sceneRuns)) {
        if (run.runningActorId === castId) sceneAborts.get(scId)?.abort();
      }

      const nowSec = Math.floor(Date.now() / 1000);
      if (target.areaId) {
        const rootDir = storyAreasRoot(projectPath, activeStory.meta.id);
        const areaMeta = await loadAreaMeta(projectPath, target.areaId, false, rootDir).catch(() => null);
        if (areaMeta) {
          await saveAreaMeta(
            projectPath,
            { ...areaMeta, boundTo: null, formerName: target.name },
            rootDir,
          ).catch(() => {});
        }
      }

      const nextStory: StoryFile = {
        meta: { ...activeStory.meta, updatedAt: nowSec },
        cast: activeStory.cast.filter((c) => c.id !== castId),
      };
      await saveStoryFile(projectPath, nextStory);

      let nextTimeline = activeTimeline;
      if (activeTimeline) {
        const nextScenes = activeTimeline.scenes.map((scene) => {
          if (!scene.castIds.includes(castId)) return scene;
          return { ...scene, castIds: scene.castIds.filter((id) => id !== castId), updatedAt: nowSec };
        });
        nextTimeline = { ...activeTimeline, scenes: nextScenes };
        await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
        await Promise.all(
          nextScenes
            .filter((s, i) => s !== activeTimeline.scenes[i])
            .map((s) => saveSceneMeta(projectPath, activeStory.meta.id, s)),
        );
      }

      const nextStance: PlayerStance =
        (stance.mode === "player-role" && stance.playerCastId === castId)
        || (stance.mode === "takeover" && stance.castId === castId)
          ? { mode: "director", targetCastId: null }
          : stance;

      set((st) => {
        const nextContexts = { ...st.actorContexts };
        delete nextContexts[castId];
        return {
          activeStory: nextStory,
          activeTimeline: nextTimeline,
          actorContexts: nextContexts,
          stance: nextStance,
          storySummaries: nextTimeline
            ? { ...st.storySummaries, [nextStory.meta.id]: summaryOf(nextStory, nextTimeline) }
            : st.storySummaries,
        };
      });
    },

    insertTimelineNode: async (index, label, summary = "") => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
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
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
      await saveStoryFile(projectPath, nextStory);
      set({ activeTimeline: nextTimeline, activeStory: nextStory });
      return nodeId;
    },

    updateTimelineNode: async (nodeId, patch) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const nodes = activeTimeline.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n));
      const nextTimeline: TimelineFile = { ...activeTimeline, nodes };
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
      set({ activeTimeline: nextTimeline });
    },

    deleteTimelineNode: async (nodeId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      if (activeTimeline.nodes.length <= 1) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const nextTimeline = removeNode(activeTimeline, nodeId);
      const nextCursor =
        activeStory.meta.cursorNodeId === nodeId
          ? (nextTimeline.nodes[0]?.id ?? null)
          : activeStory.meta.cursorNodeId;
      const nextSceneId =
        activeSceneId && nextTimeline.scenes.some((s) => s.id === activeSceneId)
          ? activeSceneId
          : (nextTimeline.scenes[0]?.id ?? null);
      const nextStory: StoryFile = {
        ...activeStory,
        meta: {
          ...activeStory.meta,
          cursorNodeId: nextCursor,
          activeSceneId: nextSceneId,
          updatedAt: nowSec,
        },
      };
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
      await saveStoryFile(projectPath, nextStory);
      const gen = ++loadGeneration;
      set((st) => ({
        activeTimeline: nextTimeline,
        activeStory: nextStory,
        activeSceneId: nextSceneId,
        storySummaries: { ...st.storySummaries, [nextStory.meta.id]: summaryOf(nextStory, nextTimeline) },
      }));
      await loadSceneAndCastContexts(projectPath, nextStory, nextTimeline, nextSceneId, gen);
    },

    advanceCursor: async () => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const advanced = advanceTimelineCursor(activeStory.meta, activeTimeline, nowSec);
      const nextStory: StoryFile = { ...activeStory, meta: advanced.meta };
      await saveTimelineFile(projectPath, activeStory.meta.id, advanced.timeline);
      await saveStoryFile(projectPath, nextStory);
      const gen = ++loadGeneration;
      set({
        activeStory: nextStory,
        activeTimeline: advanced.timeline,
        activeSceneId: advanced.meta.activeSceneId,
      });
      await loadSceneAndCastContexts(projectPath, nextStory, advanced.timeline, advanced.meta.activeSceneId, gen);
    },

    createScene: async (timelineNodeId, title, premise = "", goal = "", initialCastIds) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      if (!activeTimeline.nodes.some((n) => n.id === timelineNodeId)) return null;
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
      await saveSceneMeta(projectPath, activeStory.meta.id, scene);
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
      await saveStoryFile(projectPath, nextStory);
      const gen = ++loadGeneration;
      set((st) => ({
        activeTimeline: nextTimeline,
        activeStory: nextStory,
        activeSceneId: sceneId,
        sceneRuns: { ...st.sceneRuns, [sceneId]: { ...emptySceneRun(), loaded: true } },
        storySummaries: { ...st.storySummaries, [nextStory.meta.id]: summaryOf(nextStory, nextTimeline) },
      }));
      await loadSceneAndCastContexts(projectPath, nextStory, nextTimeline, sceneId, gen);
      return sceneId;
    },

    selectScene: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      const nextStory: StoryFile = {
        ...activeStory,
        meta: { ...activeStory.meta, activeSceneId: sceneId, cursorNodeId: scene.timelineNodeId },
      };
      await saveStoryFile(projectPath, nextStory);
      const gen = ++loadGeneration;
      set((st) => {
        const nextUnread = { ...st.unreadByScene };
        delete nextUnread[sceneId];
        return { activeStory: nextStory, activeSceneId: sceneId, unreadByScene: nextUnread };
      });
      await loadSceneAndCastContexts(projectPath, nextStory, activeTimeline, sceneId, gen);
    },

    updateSceneMeta: async (sceneId, patch) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const nowSec = Math.floor(Date.now() / 1000);
      let updated: StoryScene | null = null;
      const nextScenes = activeTimeline.scenes.map((s) => {
        if (s.id !== sceneId) return s;
        updated = { ...s, ...patch, updatedAt: nowSec };
        return updated;
      });
      if (!updated) return;
      const nextTimeline: TimelineFile = { ...activeTimeline, scenes: nextScenes };
      await saveSceneMeta(projectPath, activeStory.meta.id, updated);
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
      set({ activeTimeline: nextTimeline });
    },

    toggleCastInScene: async (sceneId, castId) => {
      const { projectPath, activeStory, activeTimeline, sceneRuns } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      const member = activeStory.cast.find((c) => c.id === castId);
      if (!scene || !member) return;

      const existingTurns = sceneRuns[sceneId]?.turns
        ?? (await loadStoryTranscript(sceneTranscriptPath(projectPath, activeStory.meta.id, sceneId))).turns;

      const nowSec = Math.floor(Date.now() / 1000);
      const presentNow = currentPresentCastIds(scene.castIds, existingTurns);
      const isPresent = presentNow.includes(castId);

      // Before any turns exist, initial cast list toggles directly.
      // Once dialogue has begun, append system enter/leave events so historical presence spans stay exact.
      if (existingTurns.length === 0) {
        const nextCastIds = isPresent
          ? scene.castIds.filter((id) => id !== castId)
          : [...scene.castIds, castId];
        const updated: StoryScene = { ...scene, castIds: nextCastIds, updatedAt: nowSec };
        const nextTimeline: TimelineFile = {
          ...activeTimeline,
          scenes: activeTimeline.scenes.map((s) => (s.id === sceneId ? updated : s)),
        };
        await saveSceneMeta(projectPath, activeStory.meta.id, updated);
        await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
        set({ activeTimeline: nextTimeline });
        return;
      }

      if (isPresent && get().sceneRuns[sceneId]?.runningActorId === castId) {
        sceneAborts.get(sceneId)?.abort();
      }

      const turn: StoryTurn = {
        index: existingTurns.length + 1,
        kind: "system",
        actorId: castId,
        actorName: member.name,
        controlledBy: "author",
        visibility: "public",
        systemEvent: { type: isPresent ? "leave" : "enter", actorId: castId },
        at: nowSec,
        text: isPresent ? `${member.name}离开了场景。` : `${member.name}来到了场景中。`,
      };
      await appendStoryTurn(
        sceneTranscriptPath(projectPath, activeStory.meta.id, sceneId),
        activeStory.meta.id,
        sceneId,
        turn,
      );
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: [...existingTurns, turn],
        loaded: true,
      }));
    },

    // Stance changes NEVER mutate history[0]; zero prompt-cache invalidation.
    setStance: (stance) => {
      if (stance.mode === "takeover") {
        for (const [scId, run] of Object.entries(get().sceneRuns)) {
          if (run.runningActorId === stance.castId) sceneAborts.get(scId)?.abort();
        }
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
      const nowSec = Math.floor(Date.now() / 1000);
      let updated: StoryScene | null = null;
      const nextScenes = activeTimeline.scenes.map((s) => {
        if (s.id !== sceneId) return s;
        const nextInteraction: SceneInteractionConfig = {
          ...s.interaction,
          ...patch,
          autoTurnLimit: clampAutoTurnLimit(
            patch.autoTurnLimit !== undefined ? patch.autoTurnLimit : s.interaction.autoTurnLimit,
          ),
        };
        updated = { ...s, interaction: nextInteraction, updatedAt: nowSec };
        return updated;
      });
      if (!updated) return;
      const nextTimeline: TimelineFile = { ...activeTimeline, scenes: nextScenes };
      // Persist & update WITHOUT aborting any running burst so orchestrator picks up the new limit live!
      set({ activeTimeline: nextTimeline });
      await saveSceneMeta(projectPath, activeStory.meta.id, updated);
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
    },

    requestDirectorChimeIn: async (sceneId, castId, directorNote) => {
      const { activeTimeline } = get();
      const scene = activeTimeline?.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      const turns = get().sceneRuns[sceneId]?.turns ?? [];
      if (!currentPresentCastIds(scene.castIds, turns).includes(castId)) return;

      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        priorityQueue: [...cur.priorityQueue, { actorId: castId, directorNote }],
      }));
      // If an orchestration burst is already active, it will pop `priorityQueue` at the next boundary.
      if (sceneAborts.has(sceneId)) return;
      await startOrchestration(sceneId, { trigger: "director-join" });
    },

    pullCastAndSpeak: async (sceneId, castId, directorNote) => {
      const { activeTimeline } = get();
      const scene = activeTimeline?.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      const turns = get().sceneRuns[sceneId]?.turns ?? [];
      if (!currentPresentCastIds(scene.castIds, turns).includes(castId)) {
        await get().toggleCastInScene(sceneId, castId);
      }
      await get().requestDirectorChimeIn(sceneId, castId, directorNote);
    },

    stepAutoInteract: async (sceneId, requestedLimit) => {
      get().stopSceneRun(sceneId);
      await startOrchestration(sceneId, { trigger: "auto-step", requestedLimit });
    },

    continueBurst: async (sceneId) => {
      get().stopSceneRun(sceneId);
      await startOrchestration(sceneId, { trigger: "continue" });
    },

    sendAuthorTurn: async (sceneId, text, opts) => {
      const { projectPath, activeStory, activeTimeline, stance } = get();
      const trimmed = text.trim();
      if (!projectPath || !activeStory || !activeTimeline || !trimmed) return;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;

      get().stopSceneRun(sceneId);
      const existingTurns = get().sceneRuns[sceneId]?.turns
        ?? (await loadStoryTranscript(sceneTranscriptPath(projectPath, activeStory.meta.id, sceneId))).turns;
      const nowSec = Math.floor(Date.now() / 1000);
      const presentIds = currentPresentCastIds(scene.castIds, existingTurns);
      const presentCast = activeStory.cast.filter((c) => presentIds.includes(c.id));
      const mentionedTargets = parseAuthorMentions(trimmed, presentCast);
      const explicitTargets = [...new Set([...(opts.targetActorIds ?? []), ...mentionedTargets])];

      let turn: StoryTurn;
      if (stance.mode === "player-role") {
        const pc = activeStory.cast.find((c) => c.id === stance.playerCastId);
        turn = {
          index: existingTurns.length + 1,
          kind: "dialogue",
          actorId: pc?.id ?? stance.playerCastId,
          actorName: pc?.name ?? "玩家",
          controlledBy: "author",
          visibility: opts.visibility,
          ...(explicitTargets.length ? { targetActorIds: explicitTargets } : {}),
          at: nowSec,
          text: trimmed,
        };
      } else if (stance.mode === "takeover") {
        const target = activeStory.cast.find((c) => c.id === stance.castId);
        turn = {
          index: existingTurns.length + 1,
          kind: "dialogue",
          actorId: target?.id ?? stance.castId,
          actorName: target?.name ?? "角色",
          controlledBy: "author",
          visibility: opts.visibility,
          ...(explicitTargets.length ? { targetActorIds: explicitTargets } : {}),
          at: nowSec,
          text: trimmed,
        };
      } else {
        turn = {
          index: existingTurns.length + 1,
          kind: "director",
          actorId: null,
          actorName: "导演",
          controlledBy: "author",
          visibility: opts.visibility,
          ...(explicitTargets.length ? { targetActorIds: explicitTargets } : {}),
          at: nowSec,
          text: trimmed,
        };
      }

      await appendStoryTurn(
        sceneTranscriptPath(projectPath, activeStory.meta.id, sceneId),
        activeStory.meta.id,
        sceneId,
        turn,
      );
      const nextTurns = [...existingTurns, turn];
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: nextTurns,
        loaded: true,
        error: null,
        pauseReason: "idle",
        awaitingTargetName: null,
        burstCompleted: 0,
      }));
      if (scene.status === "draft") {
        await get().updateSceneMeta(sceneId, { status: "active" });
      }

      const nextPresentIds = currentPresentCastIds(scene.castIds, nextTurns);
      const presentAi = activeStory.cast.filter(
        (m) => m.control === "agent" && nextPresentIds.includes(m.id),
      );
      const resolvedExplicit = explicitTargets.length
        ? explicitTargets
        : (stance.mode !== "takeover" && presentAi.length === 1 ? [presentAi[0].id] : []);
      if (resolvedExplicit.length) {
        await startOrchestration(sceneId, {
          trigger: "author-turn",
          explicitTargets: resolvedExplicit,
        });
      }
    },

    addCastMemory: async (castId, draft) => {
      const sceneId = get().activeSceneId;
      await mutateCastMemory(castId, (doc) =>
        addRecord(doc, { ...draft, turn: 0, scene: 1, ...(sceneId ? { storySceneId: sceneId } : {}) }, Math.floor(Date.now() / 1000)),
      );
    },

    reviseCastMemory: async (castId, recId, patch) => {
      const sceneId = get().activeSceneId;
      await mutateCastMemory(castId, (doc) => {
        const nextPatch: MemoryPatch =
          (patch.status === "done" || patch.status === "void") && sceneId
            ? { ...patch, resolvedInSceneId: sceneId }
            : patch.status === "open"
              ? { ...patch, resolvedInSceneId: null }
              : patch;
        return reviseRecord(doc, recId, nextPatch, Math.floor(Date.now() / 1000));
      });
    },

    refreshCastMemory: async (castId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId) return;
      const storyId = activeStory.meta.id;
      const doc = await loadMemoryDoc(castMemoryPath(projectPath, storyId, castId));
      const session = await loadStoryActorSession(projectPath, storyId, activeSceneId, castId);
      if (session) {
        refreshStoryMemoryBlock(session.meta, doc.records, activeSceneId, activeTimeline);
        await saveStoryActorSession(projectPath, storyId, activeSceneId, castId, session);
      }
      patchActorContext(castId, (cur) => ({ ...cur, memory: doc.records, memoryStale: false }));
    },

    refreshActorContext: async (castId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId) return;
      const member = activeStory.cast.find((c) => c.id === castId && c.control === "agent");
      if (!member) return;
      const storyId = activeStory.meta.id;
      const loreIndex = useLoreStore.getState().index;
      const session = await loadStoryActorSession(projectPath, storyId, activeSceneId, castId);
      const { primaryText, personaCard } = await loadStoryActorStatic(projectPath, storyId, member);
      if (session) {
        await refreshStoryStaticContext({
          history: session.history,
          meta: session.meta,
          member,
          personaCard,
          primaryText,
          shared: activeStory.meta.sharedKnowledge,
          loreIndex,
        });
        await saveStoryActorSession(projectPath, storyId, activeSceneId, castId, session);
      }
      const { signature } = await inspectStoryActor({
        projectPath,
        storyId,
        sceneId: activeSceneId,
        timeline: activeTimeline,
        shared: activeStory.meta.sharedKnowledge,
        member,
        loreIndex,
      });
      actorSignatures.set(`${storyId}:${activeSceneId}:${castId}`, signature);
      patchActorContext(castId, (cur) => ({ ...cur, contextStale: false }));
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
          return connOptions({ ...resolved, apiKey });
        },
      });
    },

    commitSettlement: async (sceneId, drafts, summaryText) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      get().stopSceneRun(sceneId);
      const { story: nextStory, timeline: nextTimeline } = await commitStorySettlement({
        projectPath,
        story: activeStory,
        timeline: activeTimeline,
        scene,
        drafts,
        summaryText,
      });
      const gen = ++loadGeneration;
      set((st) => ({
        activeStory: nextStory,
        activeTimeline: nextTimeline,
        storySummaries: {
          ...st.storySummaries,
          [nextStory.meta.id]: summaryOf(nextStory, nextTimeline),
        },
      }));
      await loadSceneAndCastContexts(projectPath, nextStory, nextTimeline, get().activeSceneId, gen);
    },

    discardScene: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      get().stopSceneRun(sceneId);
      const nextTimeline = await discardStoryScene({
        projectPath,
        story: activeStory,
        timeline: activeTimeline,
        scene,
      });
      const gen = ++loadGeneration;
      set((st) => ({
        activeTimeline: nextTimeline,
        storySummaries: {
          ...st.storySummaries,
          [activeStory.meta.id]: summaryOf(activeStory, nextTimeline),
        },
      }));
      await loadSceneAndCastContexts(projectPath, activeStory, nextTimeline, get().activeSceneId, gen);
    },

    rewindScene: async (sceneId, beforeTurnIndex) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      get().stopSceneRun(sceneId);
      const keptTurns = await rewindStoryScene({
        projectPath,
        story: activeStory,
        scene,
        beforeTurnIndex,
      });
      const gen = ++loadGeneration;
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: keptTurns,
        burstCompleted: 0,
        pauseReason: "idle",
        awaitingTargetName: null,
        error: null,
      }));
      await loadSceneAndCastContexts(projectPath, activeStory, activeTimeline, get().activeSceneId, gen);
    },

    dismissStaleUpstream: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      let updated: StoryScene | null = null;
      const nextScenes = activeTimeline.scenes.map((s) => {
        if (s.id !== sceneId) return s;
        updated = { ...s, staleUpstream: false };
        return updated;
      });
      if (!updated) return;
      const nextTimeline: TimelineFile = { ...activeTimeline, scenes: nextScenes };
      await saveSceneMeta(projectPath, activeStory.meta.id, updated);
      await saveTimelineFile(projectPath, activeStory.meta.id, nextTimeline);
      set({ activeTimeline: nextTimeline });
    },

    setNarratorModelId: (modelId) => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      patchNarratorRun(storyId, (cur) => ({ ...cur, modelId }));
    },

    clearNarrator: () => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      narratorAborts.get(storyId)?.abort();
      narratorAborts.delete(storyId);
      patchNarratorRun(storyId, (cur) => ({
        ...emptyNarratorRun(),
        modelId: cur.modelId,
      }));
    },

    stopNarrator: () => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      narratorAborts.get(storyId)?.abort();
      narratorAborts.delete(storyId);
      patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
    },

    sendNarratorTurn: async (text) => {
      const { projectPath, activeStory, activeTimeline } = get();
      const trimmed = text.trim();
      if (!projectPath || !activeStory || !activeTimeline || !trimmed) return;
      const storyId = activeStory.meta.id;
      const prevRun = get().narratorRuns[storyId] ?? emptyNarratorRun();
      if (prevRun.running) return;

      narratorAborts.get(storyId)?.abort();
      const controller = new AbortController();
      narratorAborts.set(storyId, controller);
      const slotKey = `story-narrator:${storyId}:${++slotSeq}`;

      const authorTurn: SceneTurn = {
        index: prevRun.turns.length + 1,
        speaker: "author",
        speakerName: "导演",
        at: Math.floor(Date.now() / 1000),
        text: trimmed,
      };
      const nextTurns = [...prevRun.turns, authorTurn];
      const baseHistory = prevRun.history ? [...prevRun.history] : seedStoryNarratorHistory(activeStory, activeTimeline);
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
        if (next === null || controller.signal.aborted) return;
        patchNarratorRun(storyId, (cur) => ({ ...cur, streaming: next }));
      });

      try {
        if (!(await acquireSlot(slotKey, controller.signal))) {
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
          return;
        }
        const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
        const modelSelection = prevRun.modelId ?? activeModelId;
        const resolved = resolveConn(models, providers, modelSelection, modelGroups, canAutoSelectAsChat);
        if (!resolved.ok) {
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "", error: resolved.error }));
          return;
        }

        const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
        controller.signal.throwIfAborted();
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
        recordRunOutcome(resolved.model.id, null);

        const replyText = accumulated.trim();
        patchNarratorRun(storyId, (cur) => {
          const replyTurn: SceneTurn[] = replyText
            ? [
                ...cur.turns,
                {
                  index: cur.turns.length + 1,
                  speaker: "agent",
                  speakerName: "故事旁白",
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
      } catch (e) {
        stream.flush();
        if ((e as Error).name === "AbortError" || controller.signal.aborted) {
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "", error: msg }));
        }
      } finally {
        releaseSlot(slotKey);
        if (narratorAborts.get(storyId) === controller) narratorAborts.delete(storyId);
      }
    },
  };
});
