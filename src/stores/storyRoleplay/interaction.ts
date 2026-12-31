import i18n from "../../i18n";
import {
  clampAutoTurnLimit, isSceneEditable, type DirectorBeat, type StoryDirectorPlan,
  type StoryScene, type StoryTurn, type TimelineFile, type TurnVisibility,
} from "../../lib/roleplay/story/model";
import { parseAuthorMentions } from "../../lib/roleplay/story/router";
import { saveSceneMeta, saveTimelineFile, sceneTranscriptPath } from "../../lib/roleplay/story/store";
import { appendStoryTurn, currentPresentCastIds, loadStoryTranscript } from "../../lib/roleplay/story/transcript";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import type { StoryRoleplayState } from "./types";
import type { StoryRuntime } from "./runtime";
import { persistPlan } from "./directorIO";
import { startOrchestration } from "./orchestration";

type Actions = Pick<StoryRoleplayState,
  "setStance" | "stopSceneRun" | "setLiveInteractionConfig" | "requestDirectorChimeIn" |
  "pullCastAndSpeak" | "stepAutoInteract" | "continueBurst" | "sendAuthorTurn"
>;

export function createInteractionActions(runtime: StoryRuntime): Actions {
  const {
    get, set, sceneAborts, pendingInteractions, queueSceneUpdate, canAdvanceScene,
    pauseRunningDirectorPlan, abortSceneEntries, ensureSceneTurns, reconcileStance,
    patchSceneRun,
  } = runtime;
  return {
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
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const initialScene = activeTimeline.scenes.find((s) => s.id === sceneId);
      if (!initialScene || !isSceneEditable(initialScene.status)) return;
      const nowSec = Math.floor(Date.now() / 1000);
      // A burst must see the new limit immediately. An older timeline write
      // already in flight can publish its old snapshot before we get the lock.
      // Reapply only the latest pending config to the now-current scene.
      const key = sceneTranscriptPath(projectPath, storyId, sceneId);
      const interaction = {
        ...(pendingInteractions.get(key) ?? initialScene.interaction),
        ...patch,
      };
      interaction.autoTurnLimit = clampAutoTurnLimit(interaction.autoTurnLimit);
      pendingInteractions.set(key, interaction);
      const publish = (timeline: TimelineFile) => {
        const next = {
          ...timeline,
          scenes: timeline.scenes.map((s) => s.id === sceneId ? { ...s, interaction, updatedAt: nowSec } : s),
        };
        set({ activeTimeline: next });
        return next;
      };
      publish(activeTimeline);
      try {
        await queueSceneUpdate(projectPath, storyId, sceneId, async () => {
          if (pendingInteractions.get(key) !== interaction) return;
          const curTimeline = get().activeTimeline;
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId || !curTimeline) return;
          const scene = curTimeline.scenes.find((s) => s.id === sceneId);
          if (!scene || !isSceneEditable(scene.status)) return;
          const next = scene.interaction === interaction ? curTimeline : publish(curTimeline);
          await saveSceneMeta(projectPath, storyId, { ...scene, interaction, updatedAt: nowSec });
          await saveTimelineFile(projectPath, storyId, next);
        });
      } finally {
        if (pendingInteractions.get(key) === interaction) pendingInteractions.delete(key);
      }
    },

    requestDirectorChimeIn: async (sceneId, castId, directorNote) => {
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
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
        || !isSceneEditable(latestScene.status)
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
      void startOrchestration(runtime, sceneId, { trigger: "director-join" }).catch((err) => {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
      });
    },

    pullCastAndSpeak: async (sceneId, castId, directorNote) => {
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
          || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && isSceneEditable(s.status))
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
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      if (!get().sceneRuns[sceneId]?.loaded) {
        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !latestScene
          || !isSceneEditable(latestScene.status)
        ) {
          return;
        }
        patchSceneRun(sceneId, (cur) => ({ ...cur, turns: cur.loaded ? cur.turns : turns, loaded: true }));
      }
      get().stopSceneRun(sceneId);
      void startOrchestration(runtime, sceneId, { trigger: "auto-step", requestedLimit }).catch((err) => {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
      });
    },

    continueBurst: async (sceneId) => {
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      if (!get().sceneRuns[sceneId]?.loaded) {
        const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
        const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
        if (
          get().projectPath !== projectPath
          || get().activeStory?.meta.id !== storyId
          || !latestScene
          || !isSceneEditable(latestScene.status)
        ) {
          return;
        }
        patchSceneRun(sceneId, (cur) => ({ ...cur, turns: cur.loaded ? cur.turns : turns, loaded: true }));
      }
      get().stopSceneRun(sceneId);
      void startOrchestration(runtime, sceneId, { trigger: "continue" }).catch((err) => {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: String(err) }));
      });
    },

    sendAuthorTurn: async (sceneId, text, opts) => {
      if (!canAdvanceScene(sceneId)) return;
      const { projectPath, activeStory, activeTimeline } = get();
      const trimmed = text.trim();
      if (!projectPath || !activeStory || !activeTimeline || !trimmed) return;
      const storyId = activeStory.meta.id;

      const wasBlockedPlayer = Boolean(
        get().sceneRuns[sceneId]?.directorPlan?.beats.some((b) => b.status === "blocked-player"),
      );
      get().stopSceneRun(sceneId);
      const nowSec = Math.floor(Date.now() / 1000);

      const persisted = await queueStoryFiles([sceneTranscriptPath(projectPath, storyId, sceneId)], async () => {
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
        const tPath = sceneTranscriptPath(projectPath, storyId, sceneId);
        const existingTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
        const curStory = get().activeStory ?? activeStory;
        const curTimeline = get().activeTimeline;
        const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
        if (!curScene || !isSceneEditable(curScene.status)) return null;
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
          || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && isSceneEditable(s.status))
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
            await persistPlan(runtime, projectPath, storyId, sceneId, nextPlan);
          }
        }
      }
      const latestScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
      const latestTurns = get().sceneRuns[sceneId]?.turns ?? [];
      if (
        get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || !latestScene
        || !isSceneEditable(latestScene.status)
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
        void startOrchestration(runtime, sceneId, {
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
  };
}
