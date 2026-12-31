import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { isSceneEditable, type StoryDirectorPlan } from "../../lib/roleplay/story/model";
import {
  buildDirectorContext, planSceneProgression, streamDirectorNarration,
} from "../../lib/roleplay/story/director";
import {
  clearDirectorPlan as removeDirectorPlanFile, loadDirectorPlan, sceneDirectorPlanPath,
} from "../../lib/roleplay/story/store";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { useLoreStore } from "../loreStore";
import type { StoryRoleplayState } from "./types";
import type { StoryRuntime } from "./runtime";
import { resolveDirectorConn, persistPlan, appendDirectorTurn } from "./directorIO";
import { executeDirectorPlan } from "./executePlan";

type Actions = Pick<StoryRoleplayState,
  "planDirectorProgression" | "updateDirectorPlanDraft" | "approveAndRunDirectorPlan" |
  "resumeDirectorPlan" | "pauseDirectorPlan" | "skipCurrentDirectorBeat" | "clearDirectorPlan"
  | "writeDirectorNarration"
>;

export function createDirectorActions(runtime: StoryRuntime): Actions {
  const {
    get, sceneAborts, counters, canAdvanceScene, ensureSceneTurns, acquireSlot, releaseSlot,
    patchSceneRun,
  } = runtime;
  return {
    planDirectorProgression: async (sceneId, idea, revisionNote) => {
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || !isSceneEditable(initialScene.status)) return;

      const trimmedIdea = idea !== undefined ? idea.trim() : initialScene.goal;
      if (idea !== undefined && trimmedIdea !== initialScene.goal) {
        await get().updateSceneMeta(sceneId, { goal: trimmedIdea });
      }
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !canAdvanceScene(sceneId)) return;

      get().stopSceneRun(sceneId);
      const controller = new AbortController();
      sceneAborts.set(sceneId, controller);
      const isCurrentRun = () =>
        sceneAborts.get(sceneId) === controller
        && get().projectPath === projectPath
        && get().activeStory?.meta.id === storyId
        && canAdvanceScene(sceneId);

      const slotKey = `story-director-plan:${sceneId}:${++counters.slotSeq}`;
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
        const connRes = await resolveDirectorConn(runtime, projectPath, "roleplay:director-plan", controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) resolvedModelId = connRes.resolved.model.id;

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
        const existingPlan = get().sceneRuns[sceneId]?.directorPlan ?? null;
        if (!isCurrentRun() || controller.signal.aborted) return;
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

        await persistPlan(runtime, projectPath, storyId, sceneId, plan);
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
      if (!canAdvanceScene(sceneId)) return;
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
      await persistPlan(runtime, projectPath, storyId, sceneId, updated);
    },

    approveAndRunDirectorPlan: async (sceneId, opts) => {
      await executeDirectorPlan(runtime, sceneId, opts);
    },

    resumeDirectorPlan: async (sceneId, opts) => {
      await executeDirectorPlan(runtime, sceneId, opts);
    },

    pauseDirectorPlan: async (sceneId) => {
      if (!canAdvanceScene(sceneId)) return;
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
        await persistPlan(runtime, projectPath, storyId, sceneId, paused);
      }
    },

    skipCurrentDirectorBeat: async (sceneId) => {
      if (!canAdvanceScene(sceneId)) return;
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
      await persistPlan(runtime, projectPath, storyId, sceneId, nextPlan);
    },

    clearDirectorPlan: async (sceneId) => {
      if (!canAdvanceScene(sceneId)) return;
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
      await queueStoryFiles([sceneDirectorPlanPath(projectPath, storyId, sceneId)], () => removeDirectorPlanFile(projectPath, storyId, sceneId));
    },

    writeDirectorNarration: async (sceneId, hint) => {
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

      const slotKey = `story-director-narrate:${sceneId}:${++counters.slotSeq}`;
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
        const connRes = await resolveDirectorConn(runtime, projectPath, "roleplay:director-narrate", controller.signal);
        if (!connRes.ok) throw new Error(connRes.error);
        if (!connRes.resolved.modelGroup) resolvedModelId = connRes.resolved.model.id;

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

        await appendDirectorTurn(runtime, projectPath, storyId, sceneId, text, controller.signal, isCurrentRun);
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
  };
}
