import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import {
  defaultSceneInteraction, generateNodeId, generatePlanId, generateSceneId, isSceneEditable,
  type StoryDirectorPlan, type StoryFile, type StoryScene, type TimelineFile,
} from "../../lib/roleplay/story/model";
import {
  buildDirectorContext, draftTransitionSuggestion, streamDirectorNarration,
} from "../../lib/roleplay/story/director";
import { loadDirectorPlan, saveSceneMeta, saveStoryFile, saveTimelineFile } from "../../lib/roleplay/story/store";
import { useLoreStore } from "../loreStore";
import { type StoryRoleplayState, emptySceneRun, summaryOf } from "./types";
import type { StoryRuntime } from "./runtime";
import { loadSceneAndCastContexts } from "./loadScene";
import { resolveDirectorConn, persistPlan, appendDirectorTurn } from "./directorIO";

type Actions = Pick<StoryRoleplayState,
  "draftSceneTransition" | "applyTransitionSuggestion" | "dismissTransitionSuggestion"
>;

export function createTransitionActions(runtime: StoryRuntime): Actions {
  const {
    get, set, sceneAborts, counters, metadataAction, canAdvanceScene, ensureSceneTurns,
    reconcileStance, acquireSlot, releaseSlot, patchSceneRun,
  } = runtime;
  return {
    draftSceneTransition: async (sceneId, hint) => {
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;

      get().stopSceneRun(sceneId);
      const controller = new AbortController();
      sceneAborts.set(sceneId, controller);
      const isCurrentRun = () =>
        sceneAborts.get(sceneId) === controller
        && get().projectPath === projectPath
        && get().activeStory?.meta.id === storyId
        && canAdvanceScene(sceneId);

      const slotKey = `story-director-trans:${sceneId}:${++counters.slotSeq}`;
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
        const connRes = await resolveDirectorConn(runtime, projectPath, "roleplay:director-narrate", controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) activeStepModelId = connRes.resolved.model.id;

        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
        if (!curStory || !curTimeline || !curScene || !isSceneEditable(curScene.status)) return;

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
        if (!isCurrentRun() || controller.signal.aborted) return;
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
          runtime,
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
        const transConnRes = await resolveDirectorConn(runtime, projectPath, "roleplay:director-transition", controller.signal);
        if (!transConnRes.ok) throw new Error(transConnRes.error);
        activeStepModelId = transConnRes.resolved.modelGroup ? null : transConnRes.resolved.model.id;
        if (!isCurrentRun() || controller.signal.aborted) return;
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
        await persistPlan(runtime, projectPath, storyId, sceneId, nextPlan);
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

    applyTransitionSuggestion: metadataAction("both", null, async (sceneId, suggestion) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      const storyId = activeStory.meta.id;
      const sourceScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!sourceScene || sourceScene.status === "discarded") return null;
      // A rewind ahead of us in the metadata queue invalidates the source.
      // The submitted fields may differ because the author can edit them.
      const sourceSuggestion = get().sceneRuns[sceneId]?.directorPlan?.transitionSuggestion;
      if (!sourceSuggestion) return null;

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
        || get().sceneRuns[sceneId]?.directorPlan?.transitionSuggestion !== sourceSuggestion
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

      const updatedStory: StoryFile = {
        ...liveStoryAfterCheck,
        meta: {
          ...liveStoryAfterCheck.meta,
          cursorNodeId: targetNodeId,
          activeSceneId: targetScene.id,
          updatedAt: nowSec,
        },
      };
      await saveStoryFile(projectPath, updatedStory);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
      set({ activeStory: updatedStory, activeTimeline: nextTimeline });

      const curPlan = get().sceneRuns[sceneId]?.directorPlan;
      if (curPlan?.transitionSuggestion === sourceSuggestion) {
        await persistPlan(runtime, projectPath, storyId, sceneId, {
          ...curPlan,
          transitionSuggestion: null,
          updatedAt: nowSec,
        }, "consume-transition");
      }

      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
      const latestStoryAfter = get().activeStory!;
      const gen = ++counters.loadGeneration;
      set((st) => {
        const nextUnread = { ...st.unreadByScene };
        delete nextUnread[targetScene.id];
        return {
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
      await loadSceneAndCastContexts(runtime, projectPath, latestStoryAfter, nextTimeline, targetScene.id, gen);
      return targetScene.id;
    }),

    dismissTransitionSuggestion: metadataAction("both", undefined, async (sceneId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const curPlan = get().sceneRuns[sceneId]?.directorPlan
        ?? (await loadDirectorPlan(projectPath, storyId, sceneId));
      if (!curPlan || !curPlan.transitionSuggestion) return;
      await persistPlan(runtime, projectPath, storyId, sceneId, {
        ...curPlan,
        transitionSuggestion: null,
        updatedAt: Math.floor(Date.now() / 1000),
      }, "consume-transition");
    }),
  };
}
