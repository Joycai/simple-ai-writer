import {
  defaultSceneInteraction, generateSceneId, isSceneEditable, type StoryFile, type StoryScene,
  type StoryTurn, type TimelineFile,
} from "../../lib/roleplay/story/model";
import {
  saveSceneMeta, saveStoryFile, saveTimelineFile, sceneTranscriptPath, storyFilePath,
} from "../../lib/roleplay/story/store";
import { appendStoryTurn, currentPresentCastIds, loadStoryTranscript } from "../../lib/roleplay/story/transcript";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { type StoryRoleplayState, emptySceneRun, summaryOf } from "./types";
import type { StoryRuntime } from "./runtime";
import { loadSceneAndCastContexts } from "./loadScene";

type Actions = Pick<StoryRoleplayState,
  "createScene" | "selectScene" | "updateSceneMeta" | "toggleCastInScene"
>;

export function createSceneActions(runtime: StoryRuntime): Actions {
  const {
    get, set, counters, bumpStaticRev, actorSignatures, metadataAction, queueSceneUpdate,
    canAdvanceScene, abortSceneEntries, ensureSceneTurns, reconcileStance, patchSceneRun,
  } = runtime;
  return {
    createScene: metadataAction("both", null, async (timelineNodeId, title, premise = "", goal = "", initialCastIds) => {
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
      const gen = ++counters.loadGeneration;
      set((st) => ({
        activeTimeline: nextTimeline,
        activeStory: nextStory,
        activeSceneId: sceneId,
        stance: reconcileStance(st.stance, scene, []),
        sceneRuns: { ...st.sceneRuns, [sceneId]: { ...emptySceneRun(), loaded: true } },
        storySummaries: { ...st.storySummaries, [storyId]: summaryOf(nextStory, nextTimeline) },
      }));
      await loadSceneAndCastContexts(runtime, projectPath, nextStory, nextTimeline, sceneId, gen);
      return sceneId;
    }),

    selectScene: async (sceneId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      const gen = ++counters.loadGeneration;
      const savedStory = await queueStoryFiles([storyFilePath(projectPath, storyId)], async () => {
        if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return null;
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline ?? activeTimeline;
        const curScene = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curStory || curStory.meta.id !== storyId || !curScene) return null;
        const nextStory: StoryFile = {
          ...curStory,
          meta: { ...curStory.meta, activeSceneId: sceneId, cursorNodeId: curScene.timelineNodeId },
        };
        await saveStoryFile(projectPath, nextStory);
        if (gen === counters.loadGeneration && get().projectPath === projectPath && get().activeStory?.meta.id === storyId) {
          set({ activeStory: nextStory });
        }
        return nextStory;
      });
      if (!savedStory || gen !== counters.loadGeneration || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const parsedTurns = await queueStoryFiles(
        [sceneTranscriptPath(projectPath, storyId, sceneId)],
        async () => (await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, sceneId))).turns,
      );
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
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
      await loadSceneAndCastContexts(runtime, projectPath, latestStory, latestTimeline, sceneId, gen);
    },

    updateSceneMeta: async (sceneId, patch) => {
      if (!canAdvanceScene(sceneId) || (patch.status && !isSceneEditable(patch.status))) return;
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      await queueSceneUpdate(projectPath, storyId, sceneId, async () => {
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !curTimeline) return;
        const curTarget = curTimeline.scenes.find((s) => s.id === sceneId);
        if (!curTarget || !isSceneEditable(curTarget.status)) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const mergedUpdated: StoryScene = { ...curTarget, ...patch, updatedAt: nowSec };
        await saveSceneMeta(projectPath, storyId, mergedUpdated);
        const preSaveTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !preSaveTimeline) return;
        const preSaveScene = preSaveTimeline.scenes.find((s) => s.id === sceneId);
        if (!preSaveScene || !isSceneEditable(preSaveScene.status)) return;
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
          if (!cur || !isSceneEditable(cur.status)) return {};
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
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;

      await queueSceneUpdate(projectPath, storyId, sceneId, async () => {
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) return;
        const scene = curTimeline.scenes.find((s) => s.id === sceneId);
        const member = curStory.cast.find((c) => c.id === castId);
        if (!scene || !member || !isSceneEditable(scene.status)) return;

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
          || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && isSceneEditable(s.status))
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
  };
}
