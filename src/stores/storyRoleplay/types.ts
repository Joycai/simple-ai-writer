import type { StreamMessage } from "../../lib/ai/types";
import type { MemoryPatch } from "../../lib/roleplay/memory";
import type {
  MemoryKind, MemoryRecord, RoleKnowledgeConfig, RoleplayAgent, SceneTurn,
} from "../../lib/roleplay/model";
import type { TurnContextTrace } from "../../lib/roleplay/trace";
import type {
  PlayerStance, SceneInteractionConfig, StoriesIndex, StoryDirectorPlan, StoryFile, StoryScene,
  StorySharedKnowledge, StorySummary, StoryTurn, TimelineFile, TimelineNode,
  TransitionSuggestion, TurnVisibility,
} from "../../lib/roleplay/story/model";
import type { OrchestratorPauseReason, PriorityQueueItem } from "../../lib/roleplay/story/orchestrator";
import type { ActorSettlementDraft, StorySettlementPreview } from "../../lib/roleplay/story/settlement";

export interface CastMemberDraft {
  id?: string;
  control: "agent" | "player";
  name: string;
  primaryDirPath: string | null;
  knowledge?: RoleKnowledgeConfig;
  modelId: string | null;
  personaInstruction: string;
}

export interface SceneRunState {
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

export interface ActorContextState {
  memory: MemoryRecord[];
  memoryStale: boolean;
  contextStale: boolean;
  contextTraceByTurn: Record<number, TurnContextTrace>;
  compacting: boolean;
}

export interface StoryNarratorState {
  turns: SceneTurn[];
  history: StreamMessage[] | null;
  running: boolean;
  streaming: string;
  error: string | null;
  modelId: string | null;
}

export const emptyNarratorRun = (): StoryNarratorState => ({
  turns: [],
  history: null,
  running: false,
  streaming: "",
  error: null,
  modelId: null,
});

interface StoryData {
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
}

export interface StoryRoleplayState extends StoryData {
  loadStories: (projectPath: string) => Promise<void>;
  reset: () => void;
  createStory: (title: string, sharedKnowledge?: StorySharedKnowledge) => Promise<string | null>;
  selectStory: (storyId: string) => Promise<void>;
  renameStory: (storyId: string, title: string) => Promise<void>;
  deleteStory: (storyId: string) => Promise<void>;
  updateSharedKnowledge: (shared: StorySharedKnowledge) => Promise<void>;
  applyPrunedBindings: (projectPath: string, storyId: string, removed: ReadonlySet<string>) => void;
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

export const EMPTY_INDEX: StoriesIndex = { activeStoryId: null, order: [] };

export function initialStoryData(): StoryData {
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
  };
}

export const emptySceneRun = (): SceneRunState => ({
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

export const emptyActorContext = (): ActorContextState => ({
  memory: [],
  memoryStale: false,
  contextStale: false,
  contextTraceByTurn: {},
  compacting: false,
});

export function summaryOf(story: StoryFile, timeline: TimelineFile): StorySummary {
  return {
    id: story.meta.id,
    title: story.meta.title,
    updatedAt: story.meta.updatedAt,
    castCount: story.cast.length,
    sceneCount: timeline.scenes.filter((s) => s.status !== "discarded").length,
  };
}

export function pickInitialSceneId(story: StoryFile, timeline: TimelineFile): string | null {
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
