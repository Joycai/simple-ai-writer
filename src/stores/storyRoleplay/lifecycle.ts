import { canAutoSelectAsChat } from "../../lib/ai/configDb";
import { connOptions, resolveConn } from "../../lib/ai/conn";
import { loadApiKey } from "../../lib/keyStore";
import type { TurnContextTrace } from "../../lib/roleplay/trace";
import { isSceneEditable, type StoryScene, type TimelineFile } from "../../lib/roleplay/story/model";
import { rewindSceneAndPlan } from "../../lib/roleplay/story/rewind";
import {
  commitStorySettlement, discardStoryScene, previewStorySettlement, type ActorSettlementDraft,
} from "../../lib/roleplay/story/settlement";
import {
  castMemoryPath, saveSceneMeta, saveTimelineFile, sceneDirectorPlanPath,
} from "../../lib/roleplay/story/store";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { useAiStore } from "../aiStore";
import { useLoreStore } from "../loreStore";
import { type ActorContextState, type StoryRoleplayState, summaryOf } from "./types";
import type { StoryRuntime } from "./runtime";
import { loadSceneAndCastContexts } from "./loadScene";

type Actions = Pick<StoryRoleplayState,
  "previewSettlement" | "commitSettlement" | "discardScene" | "rewindScene" |
  "dismissStaleUpstream"
>;

type SceneChange =
  | { kind: "settle"; drafts: ActorSettlementDraft[]; summaryText: string }
  | { kind: "discard" }
  | { kind: "rewind"; beforeTurnIndex: number };

function pruneTraces(traces: Record<number, TurnContextTrace>, before: number) {
  const kept: Record<number, TurnContextTrace> = {};
  for (const [turn, trace] of Object.entries(traces)) {
    if (Number(turn) < before) kept[Number(turn)] = trace;
  }
  return kept;
}

export function createLifecycleActions(runtime: StoryRuntime): Actions {
  const {
    get, set, counters, bumpMemoryRev, tracesByScene, withMemoryLocks, queueSceneUpdate,
    withTranscriptLocks, canAdvanceScene, withClosingScene, downstreamSceneIdsFor,
    abortSceneEntries, reconcileStance, patchSceneRun,
  } = runtime;

  const publishRewind = (
    storyId: string,
    scene: StoryScene,
    before: number,
    { turns, directorPlan }: Awaited<ReturnType<typeof rewindSceneAndPlan>>,
  ) => {
    const sceneId = scene.id;
    const key = `${storyId}:${sceneId}`;
    const traces = tracesByScene.get(key);
    if (traces) {
      tracesByScene.set(key, Object.fromEntries(
        Object.entries(traces).map(([id, byTurn]) => [id, pruneTraces(byTurn, before)]),
      ));
    }
    set((st) => {
      const actorContexts: Record<string, ActorContextState> = { ...st.actorContexts };
      if (st.activeSceneId === sceneId) {
        for (const [id, ctx] of Object.entries(actorContexts)) {
          actorContexts[id] = { ...ctx, contextTraceByTurn: pruneTraces(ctx.contextTraceByTurn, before) };
        }
      }
      return {
        actorContexts,
        stance: st.activeSceneId === sceneId ? reconcileStance(st.stance, scene, turns) : st.stance,
        areaRevision: st.areaRevision + 1,
      };
    });
    patchSceneRun(sceneId, (cur) => ({
      ...cur,
      turns,
      loaded: true,
      directorPlan,
      directorPlanLoaded: true,
      burstCompleted: 0,
      pauseReason: "idle",
      awaitingTargetName: null,
      error: null,
    }));
  };

  // Stop dependent runs before waiting, then check again using the newest
  // timeline inside the queue. Publish while locked, reload contexts afterwards.
  const changeScene = async (sceneId: string, change: SceneChange) => {
    const { projectPath, activeStory, activeTimeline } = get();
    if (!projectPath || !activeStory || !activeTimeline || !canAdvanceScene(sceneId)) return;
    const storyId = activeStory.meta.id;
    const epoch = counters.projectEpoch;
    const isCurrent = () => counters.projectEpoch === epoch && get().projectPath === projectPath
      && get().activeStory?.meta.id === storyId;
    const affected = [sceneId, ...downstreamSceneIdsFor(activeTimeline, sceneId)];
    abortSceneEntries(affected);

    const run = async () => {
      const { activeStory: story, activeTimeline: timeline } = get();
      const scene = timeline?.scenes.find((s) => s.id === sceneId);
      if (!isCurrent() || !story || !timeline || !scene || !isSceneEditable(scene.status)) return null;
      abortSceneEntries([sceneId, ...downstreamSceneIdsFor(timeline, sceneId)]);
      const agents = story.cast.filter((c) => c.control === "agent");
      const paths = agents.map((c) => castMemoryPath(projectPath, storyId, c.id));
      const input = { projectPath, story, timeline, scene };

      const apply = async () => {
        if (!isCurrent()) return null;
        const startingPlan = get().sceneRuns[sceneId]?.directorPlan;
        const result = change.kind === "rewind"
          ? await rewindSceneAndPlan({
              ...input,
              beforeTurnIndex: change.beforeTurnIndex,
              isCurrent: () => isCurrent() && get().sceneRuns[sceneId]?.directorPlan === startingPlan,
            })
          : change.kind === "discard"
            ? { story, timeline: await discardStoryScene(input) }
            : await commitStorySettlement({ ...input, drafts: change.drafts, summaryText: change.summaryText });
        if (!isCurrent()) return null;
        for (const member of agents) bumpMemoryRev(member.id);
        const gen = ++counters.loadGeneration;
        if ("turns" in result) {
          if (change.kind === "rewind") publishRewind(storyId, scene, change.beforeTurnIndex, result);
          return { story, timeline, gen };
        }
        set((st) => ({
          activeStory: result.story,
          activeTimeline: result.timeline,
          areaRevision: st.areaRevision + 1,
          storySummaries: {
            ...st.storySummaries,
            [storyId]: summaryOf(result.story, result.timeline),
          },
        }));
        return { story: result.story, timeline: result.timeline, gen };
      };
      return withMemoryLocks(paths, () => change.kind === "rewind"
        ? queueStoryFiles([sceneDirectorPlanPath(projectPath, storyId, sceneId)], apply)
        : apply());
    };

    // Rewinding keeps the scene open. A concurrent director edit invalidates
    // its snapshot instead of being suppressed as it would be during closure.
    const applied = change.kind === "rewind"
      ? await withTranscriptLocks(projectPath, storyId, affected, run)
      : await withClosingScene(projectPath, storyId, sceneId, affected, run);
    if (!applied || !isCurrent()) return;
    await loadSceneAndCastContexts(runtime, projectPath, applied.story, applied.timeline, get().activeSceneId, applied.gen);
  };

  return {
    previewSettlement: async (sceneId, brief) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene || !canAdvanceScene(sceneId)) return null;
      const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
      return previewStorySettlement({
        projectPath,
        story: activeStory,
        timeline: activeTimeline,
        scene,
        loreIndex: useLoreStore.getState().index,
        brief,
        isCurrent: () => get().projectPath === projectPath && get().activeStory?.meta.id === activeStory.meta.id
          && canAdvanceScene(sceneId),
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

    commitSettlement: (sceneId, drafts, summaryText) =>
      changeScene(sceneId, { kind: "settle", drafts, summaryText }),
    discardScene: (sceneId) => changeScene(sceneId, { kind: "discard" }),
    rewindScene: (sceneId, beforeTurnIndex) => changeScene(sceneId, { kind: "rewind", beforeTurnIndex }),

    dismissStaleUpstream: async (sceneId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      await queueSceneUpdate(projectPath, storyId, sceneId, async () => {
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
  };
}
