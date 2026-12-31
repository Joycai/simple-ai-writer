import { loadMemoryDoc } from "../../lib/roleplay/memory";
import type { StoryDirectorPlan, StoryFile, StoryTurn, TimelineFile } from "../../lib/roleplay/story/model";
import { inspectStoryActor, loadStoryActorSession } from "../../lib/roleplay/story/run";
import { castMemoryPath, loadDirectorPlan, sceneTranscriptPath } from "../../lib/roleplay/story/store";
import { loadStoryTranscript } from "../../lib/roleplay/story/transcript";
import { useLoreStore } from "../loreStore";
import { type ActorContextState, emptyActorContext, emptySceneRun } from "./types";
import type { StoryRuntime } from "./runtime";

export const loadSceneAndCastContexts = async (
  runtime: StoryRuntime,
  projectPath: string,
  story: StoryFile,
  timeline: TimelineFile,
  sceneId: string | null,
  gen: number,
) => {
  const {
    get, set, counters, memoryRevByCast, staticRevByCast, actorSignatures, tracesByScene,
    reconcileStance,
  } = runtime;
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
    gen !== counters.loadGeneration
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
