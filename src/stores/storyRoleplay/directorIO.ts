import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { buildDirectorContext, streamDirectorNarration } from "../../lib/roleplay/story/director";
import { useLoreStore } from "../loreStore";
import i18n from "../../i18n";
import { canAutoSelectAsChat } from "../../lib/ai/configDb";
import { connOptions, resolveConn } from "../../lib/ai/conn";
import { loadApiKey } from "../../lib/keyStore";
import { removeFile } from "../../lib/fs/fileio";
import { isSceneEditable, type DirectorBeat, type StoryDirectorPlan, type StoryTurn } from "../../lib/roleplay/story/model";
import { saveDirectorPlan, sceneDirectorPlanPath, sceneTranscriptPath } from "../../lib/roleplay/story/store";
import { appendStoryTurn } from "../../lib/roleplay/story/transcript";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { useAiStore } from "../aiStore";
import type { StoryRuntime } from "./runtime";

export const resolveDirectorConn = async (
  runtime: StoryRuntime,
  projectPath: string,
  task: string,
  signal: AbortSignal,
  overrideModelId?: string | null,
) => {
  const { get } = runtime;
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

export const persistPlan = async (
  runtime: StoryRuntime,
  projectPath: string,
  storyId: string,
  sceneId: string,
  plan: StoryDirectorPlan,
  action: "advance" | "consume-transition" = "advance",
): Promise<void> => {
  const { get, canAdvanceScene, patchSceneRun } = runtime;
  const canWrite = () => action === "consume-transition"
    ? get().activeTimeline?.scenes.some((s) => s.id === sceneId && s.status !== "discarded")
    : canAdvanceScene(sceneId);
  const canPatch = () =>
    get().projectPath === projectPath
    && get().activeStory?.meta.id === storyId
    && canWrite();
  if (!canPatch()) return;
  const path = sceneDirectorPlanPath(projectPath, storyId, sceneId);
  if (action === "consume-transition" && !plan.beats.length && !plan.transitionSuggestion) {
    // A plan without beats or a suggestion cannot be loaded. Keep the original
    // visible until removal succeeds, and never clear a newer plan.
    const source = get().sceneRuns[sceneId]?.directorPlan;
    const isCurrent = () => canPatch() && get().sceneRuns[sceneId]?.directorPlan === source;
    await queueStoryFiles([path], async () => {
      if (!isCurrent()) return;
      await removeFile(path);
      if (isCurrent()) patchSceneRun(sceneId, cur => ({ ...cur, directorPlan: null, directorPlanLoaded: true }));
    });
    return;
  }
  patchSceneRun(sceneId, (cur) => ({
    ...cur,
    directorPlan: plan,
    directorPlanLoaded: true,
  }));
  await queueStoryFiles([path], async () => {
    if (!canPatch()) return;
    const latestRun = get().sceneRuns[sceneId];
    if (latestRun?.directorPlanLoaded && latestRun.directorPlan === null) return;
    const toWrite = latestRun?.directorPlan ?? plan;
    await saveDirectorPlan(projectPath, storyId, sceneId, toWrite);
  });
};

export const appendDirectorTurn = async (
  runtime: StoryRuntime,
  projectPath: string,
  storyId: string,
  sceneId: string,
  text: string,
  signal: AbortSignal,
  isCurrentRun: () => boolean,
): Promise<StoryTurn | null> => {
  const { get, set, ensureSceneTurns, patchSceneRun } = runtime;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const saved = await queueStoryFiles([sceneTranscriptPath(projectPath, storyId, sceneId)], async () => {
    if (signal.aborted || !isCurrentRun()) return null;
    const curTimeline = get().activeTimeline;
    const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
    if (
      get().projectPath !== projectPath
      || get().activeStory?.meta.id !== storyId
      || !curScene
      || !isSceneEditable(curScene.status)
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
      || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && isSceneEditable(s.status))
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

export function createBeatNarration(runtime: StoryRuntime, run: {
  sceneId: string;
  startProjectPath: string;
  startStoryId: string;
  controller: AbortController;
  isCurrentRun: () => boolean;
}) {
  const { get, counters, patchSceneRun, acquireSlot, releaseSlot } = runtime;
  const { sceneId, startProjectPath, startStoryId, controller, isCurrentRun } = run;
  return async (
    mode: "narration" | "entrance" | "transition",
    beat: DirectorBeat,
    busyKind: "narrating" | "transitioning",
    task: string,
  ): Promise<StoryTurn | null> => {
    const slotKey = `story-director:${sceneId}:${++counters.slotSeq}`;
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
      const connRes = await resolveDirectorConn(runtime, startProjectPath, task, controller.signal);
      if (!connRes.ok) throw new Error(connRes.error);
      if (!connRes.resolved.modelGroup) resolvedModelId = connRes.resolved.model.id;
      const liveStory = get().activeStory;
      const liveTimeline = get().activeTimeline;
      const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
      if (!liveStory || !liveTimeline || !liveScene || !isSceneEditable(liveScene.status)) return null;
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
        runtime,
        startProjectPath,
        startStoryId,
        sceneId,
        text,
        controller.signal,
        isCurrentRun,
      );
      if (!isCurrentRun()) return null;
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
}
