import { canAutoSelectAsChat } from "../../lib/ai/configDb";
import { connOptions, resolveConn } from "../../lib/ai/conn";
import { loadApiKey } from "../../lib/keyStore";
import { defaultSceneInteraction, isSceneEditable } from "../../lib/roleplay/story/model";
import { runSceneOrchestration, type OrchestratorRequest } from "../../lib/roleplay/story/orchestrator";
import { currentPresentCastIds } from "../../lib/roleplay/story/transcript";
import { useAiStore } from "../aiStore";
import type { StoryRuntime } from "./runtime";
import { executeActorTurn } from "./actorTurn";

export const runOrchestrationWithController = async (
  runtime: StoryRuntime,
  sceneId: string,
  controller: AbortController,
  request: OrchestratorRequest,
  startProjectPath: string,
  startStoryId: string,
): Promise<Awaited<ReturnType<typeof runSceneOrchestration>> | null> => {
  const { get, sceneAborts, canAdvanceScene, patchSceneRun } = runtime;
  const isCurrentRun = () =>
    sceneAborts.get(sceneId) === controller
    && get().projectPath === startProjectPath
    && get().activeStory?.meta.id === startStoryId
    && canAdvanceScene(sceneId);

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
      runActorTurn: (cid, o) => executeActorTurn(runtime, sceneId, cid, o, isCurrentRun),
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

export const startOrchestration = async (runtime: StoryRuntime, sceneId: string, request: OrchestratorRequest): Promise<void> => {
  const { get, sceneAborts, canAdvanceScene, patchSceneRun } = runtime;
  const startProjectPath = get().projectPath;
  const startStoryId = get().activeStory?.meta.id;
  if (!startProjectPath || !startStoryId || !canAdvanceScene(sceneId)) return;

  sceneAborts.get(sceneId)?.abort();
  const controller = new AbortController();
  sceneAborts.set(sceneId, controller);

  const isCurrentRun = () =>
    sceneAborts.get(sceneId) === controller
    && get().projectPath === startProjectPath
    && get().activeStory?.meta.id === startStoryId
    && canAdvanceScene(sceneId);

  let outcome: Awaited<ReturnType<typeof runSceneOrchestration>> | null = null;
  try {
    outcome = await runOrchestrationWithController(
      runtime,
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
        && isSceneEditable(liveScene.status)
        && get().projectPath === startProjectPath
        && get().activeStory?.meta.id === startStoryId
        && (get().sceneRuns[sceneId]?.priorityQueue.length ?? 0) > 0
      ) {
        void startOrchestration(runtime, sceneId, { trigger: "director-join" }).catch((err) => {
          patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
        });
      }
    }
  }
};
