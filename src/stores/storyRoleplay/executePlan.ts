import { recordRunOutcome } from "../../lib/ai/modelHealth";
import {
  clampAutoTurnLimit, isSceneEditable, type StoryCastMember,
  type StoryDirectorPlan, type StoryTurn, type TransitionSuggestion,
} from "../../lib/roleplay/story/model";
import {
  buildDirectorContext, draftTransitionSuggestion,
} from "../../lib/roleplay/story/director";
import { loadDirectorPlan } from "../../lib/roleplay/story/store";
import { currentPresentCastIds } from "../../lib/roleplay/story/transcript";
import { useLoreStore } from "../loreStore";
import type { StoryRuntime } from "./runtime";
import { resolveDirectorConn, persistPlan, createBeatNarration } from "./directorIO";
import { runOrchestrationWithController } from "./orchestration";

export const executeDirectorPlan = async (
  runtime: StoryRuntime,
  sceneId: string,
  opts?: { singleStep?: boolean },
): Promise<void> => {
  const {
    get, sceneAborts, counters, canAdvanceScene, ensureSceneTurns, acquireSlot, releaseSlot,
    patchSceneRun,
  } = runtime;
  const startProjectPath = get().projectPath;
  const startStoryId = get().activeStory?.meta.id;
  if (!startProjectPath || !startStoryId || !canAdvanceScene(sceneId)) return;

  const existingPlan = get().sceneRuns[sceneId]?.directorPlan
    ?? (await loadDirectorPlan(startProjectPath, startStoryId, sceneId));
  if (!existingPlan || !canAdvanceScene(sceneId)) return;
  if (get().projectPath !== startProjectPath || get().activeStory?.meta.id !== startStoryId) return;

  sceneAborts.get(sceneId)?.abort();
  const controller = new AbortController();
  sceneAborts.set(sceneId, controller);

  const isCurrentRun = () =>
    sceneAborts.get(sceneId) === controller
    && get().projectPath === startProjectPath
    && get().activeStory?.meta.id === startStoryId
    && canAdvanceScene(sceneId);

  let plan: StoryDirectorPlan = {
    ...existingPlan,
    status: "running",
    beats: existingPlan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
    updatedAt: Math.floor(Date.now() / 1000),
  };
  const streamTurnText = createBeatNarration(runtime, {
    sceneId, startProjectPath, startStoryId, controller, isCurrentRun,
  });

  try {
    await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
    if (!isCurrentRun()) return;

    const turns = await ensureSceneTurns(startProjectPath, startStoryId, sceneId);
    if (!isCurrentRun()) return;
    patchSceneRun(sceneId, (cur) => ({
      ...cur,
      turns: cur.loaded ? cur.turns : turns,
      loaded: true,
      error: null,
      pauseReason: "idle",
      awaitingTargetName: null,
    }));

    while (isCurrentRun() && !controller.signal.aborted) {
      const beatIdx = plan.beats.findIndex(
        (b) => b.status === "pending" || b.status === "blocked-player",
      );
      if (beatIdx < 0) {
        plan = { ...plan, status: "completed", updatedAt: Math.floor(Date.now() / 1000) };
        await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
        break;
      }

      const beat = plan.beats[beatIdx];
      const wasBlockedBefore = beat.status === "blocked-player";
      plan = {
        ...plan,
        beats: plan.beats.map((b, i) => (i === beatIdx ? { ...b, status: "active" } : b)),
        updatedAt: Math.floor(Date.now() / 1000),
      };
      await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
      if (!isCurrentRun()) break;

      if (beat.kind === "narration") {
        const saved = await streamTurnText("narration", beat, "narrating", "roleplay:director-narrate");
        if (!isCurrentRun()) break;
        const produced = [
          ...(beat.producedTurnIndices ?? []),
          ...(saved ? [saved.index] : []),
        ];
        plan = {
          ...plan,
          beats: plan.beats.map((b, i) =>
            i === beatIdx ? { ...b, status: "done", producedTurnIndices: produced } : b),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
      } else if (beat.kind === "cast-change") {
        const beforeTurnIdx = (get().sceneRuns[sceneId]?.turns ?? []).slice(-1)[0]?.index ?? 0;
        const liveSceneBefore = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
        const turnsBefore = get().sceneRuns[sceneId]?.turns ?? [];
        if (!liveSceneBefore || !isSceneEditable(liveSceneBefore.status)) break;

        let presentNow = new Set(currentPresentCastIds(liveSceneBefore.castIds, turnsBefore));
        for (const id of beat.enterCastIds ?? []) {
          if (!isCurrentRun() || controller.signal.aborted) break;
          if (!presentNow.has(id)) {
            await get().toggleCastInScene(sceneId, id);
            presentNow.add(id);
          }
        }
        for (const id of beat.leaveCastIds ?? []) {
          if (!isCurrentRun() || controller.signal.aborted) break;
          if (presentNow.has(id)) {
            await get().toggleCastInScene(sceneId, id);
            presentNow.delete(id);
          }
        }
        if (!isCurrentRun() || controller.signal.aborted) break;

        if (beat.detail.trim()) {
          await streamTurnText("entrance", beat, "narrating", "roleplay:director-narrate");
          if (!isCurrentRun()) break;
        }
        const turnsAfter = get().sceneRuns[sceneId]?.turns ?? [];
        const newIndices = turnsAfter.filter((t) => t.index > beforeTurnIdx).map((t) => t.index);
        const produced = [...new Set([...(beat.producedTurnIndices ?? []), ...newIndices])];
        plan = {
          ...plan,
          beats: plan.beats.map((b, i) =>
            i === beatIdx ? { ...b, status: "done", producedTurnIndices: produced } : b),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
      } else if (beat.kind === "interact") {
        const targetTurns = clampAutoTurnLimit(beat.maxTurns ?? 2);
        const alreadyDone = beat.turnsExecuted ?? 0;
        const remaining = targetTurns - alreadyDone;
        if (remaining <= 0) {
          plan = {
            ...plan,
            beats: plan.beats.map((b, i) => (i === beatIdx ? { ...b, status: "done" } : b)),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
        } else {
          const liveStory = get().activeStory;
          const liveScene = get().activeTimeline?.scenes.find((s) => s.id === sceneId);
          const curTurns = get().sceneRuns[sceneId]?.turns ?? [];
          if (!liveStory || !liveScene || !isSceneEditable(liveScene.status)) break;

          const presentIds = currentPresentCastIds(liveScene.castIds, curTurns);
          const presentCast = liveStory.cast.filter((c) => presentIds.includes(c.id));
          const stanceNow = get().stance;
          const isHumanControlled = (m: StoryCastMember) =>
            m.control === "player" || (stanceNow.mode === "takeover" && stanceNow.castId === m.id);

          const validTargets = (beat.targetCastIds ?? []).filter((id) => presentIds.includes(id));
          const firstTargetMember = validTargets.length
            ? presentCast.find((c) => c.id === validTargets[0])
            : undefined;

          const explicitTargets = alreadyDone > 0 || wasBlockedBefore
            ? validTargets.filter((id) => {
                const m = presentCast.find((c) => c.id === id);
                return m ? !isHumanControlled(m) : false;
              })
            : validTargets;

          const aiAvailable = presentCast.some((c) => !isHumanControlled(c));
          const firstHumanPresent = presentCast.find((c) => isHumanControlled(c));

          // A new beat can address a human first. On resume, only hand
          // control back when no AI can continue the exchange.
          const human = !wasBlockedBefore && alreadyDone === 0 && firstTargetMember && isHumanControlled(firstTargetMember)
            ? firstTargetMember
            : !explicitTargets.length && !aiAvailable ? firstHumanPresent : undefined;
          if (human) {
            plan = {
              ...plan,
              status: "paused",
              beats: plan.beats.map((b, i) => i === beatIdx ? { ...b, status: "blocked-player" } : b),
              updatedAt: Math.floor(Date.now() / 1000),
            };
            await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
            if (!isCurrentRun()) break;
            patchSceneRun(sceneId, (cur) => ({
              ...cur,
              pauseReason: "awaiting-player",
              awaitingTargetName: human.name,
            }));
            break;
          }
          if (!explicitTargets.length && !aiAvailable) {
            plan = {
              ...plan,
              beats: plan.beats.map((b, i) => (i === beatIdx ? { ...b, status: "done" } : b)),
              updatedAt: Math.floor(Date.now() / 1000),
            };
            await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
          } else {
            const beforeTurnIdx = curTurns.slice(-1)[0]?.index ?? 0;
            const priorBeatActorIds = (beat.producedTurnIndices ?? [])
              .map((idx) => curTurns.find((t) => t.index === idx))
              .filter((t): t is StoryTurn => Boolean(t && t.kind === "dialogue" && t.controlledBy === "agent" && t.actorId))
              .map((t) => t.actorId!);
            const outcome = await runOrchestrationWithController(
              runtime,
              sceneId,
              controller,
              {
                trigger: "director-beat",
                ...(explicitTargets.length ? { explicitTargets } : {}),
                ...(beat.directorCue?.trim() ? { directorNote: beat.directorCue.trim() } : {}),
                ...(priorBeatActorIds.length ? { priorBeatActorIds } : {}),
                requestedLimit: remaining,
                beatContext: {
                  approach: plan.approach,
                  beatTitle: beat.title,
                  beatDetail: beat.detail,
                },
              },
              startProjectPath,
              startStoryId,
            );
            const turnsAfter = get().sceneRuns[sceneId]?.turns ?? [];
            const newIndices = turnsAfter.filter((t) => t.index > beforeTurnIdx).map((t) => t.index);
            const produced = [...new Set([...(beat.producedTurnIndices ?? []), ...newIndices])];
            const nextExecuted = alreadyDone + (outcome?.burstCompleted ?? 0);

            if (!isCurrentRun()) break;
            const interrupted = controller.signal.aborted || outcome?.pauseReason === "aborted"
              || outcome?.failed || get().sceneRuns[sceneId]?.error;
            const status = interrupted ? "pending" : outcome?.pauseReason === "awaiting-player" ? "blocked-player" : "done";
            plan = {
              ...plan,
              status: status === "done" ? plan.status : "paused",
              beats: plan.beats.map((b, i) => i === beatIdx
                ? { ...b, status, turnsExecuted: nextExecuted, producedTurnIndices: produced }
                : b),
              updatedAt: Math.floor(Date.now() / 1000),
            };
            await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
            if (status !== "done") break;
            if (isCurrentRun()) {
              patchSceneRun(sceneId, (cur) => ({
                ...cur,
                pauseReason: "idle",
                awaitingTargetName: null,
                burstCompleted: 0,
              }));
            }
          }
        }
      } else if (beat.kind === "transition") {
        const saved = await streamTurnText("transition", beat, "transitioning", "roleplay:director-narrate");
        if (!isCurrentRun()) break;

        const slotKey = `story-director-trans:${sceneId}:${++counters.slotSeq}`;
        let suggestion: TransitionSuggestion | null = null;
        if (!(await acquireSlot(slotKey, controller.signal))) break;
        let transResolvedModelId: string | null = null;
        try {
          const connRes = await resolveDirectorConn(runtime, startProjectPath, "roleplay:director-transition", controller.signal);
          if (!connRes.ok) throw new Error(connRes.error);
          if (!connRes.resolved.modelGroup) transResolvedModelId = connRes.resolved.model.id;
          const liveStory = get().activeStory;
          const liveTimeline = get().activeTimeline;
          const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
          if (liveStory && liveTimeline && liveScene) {
            patchSceneRun(sceneId, (cur) => ({ ...cur, directorBusy: "transitioning", directorStreamingText: "" }));
            const curIdx = liveTimeline.nodes.findIndex((n) => n.id === liveScene.timelineNodeId);
            const nextNodeLabel = curIdx >= 0 && curIdx + 1 < liveTimeline.nodes.length
              ? liveTimeline.nodes[curIdx + 1].label
              : null;
            const context = await buildDirectorContext({
              projectPath: startProjectPath,
              story: liveStory,
              timeline: liveTimeline,
              scene: liveScene,
              turns: get().sceneRuns[sceneId]?.turns ?? [],
              loreIndex: useLoreStore.getState().index,
              loreScope: useLoreStore.getState().scope,
            });
            if (!isCurrentRun() || controller.signal.aborted) return;
            suggestion = await draftTransitionSuggestion({
              conn: connRes.conn,
              accounting: connRes.accounting,
              context,
              nextNodeLabel,
              hint: beat.detail,
              directorInstruction: liveStory.meta.director?.instruction,
              signal: controller.signal,
            });
            if (transResolvedModelId) recordRunOutcome(transResolvedModelId, null);
          }
        } catch (err) {
          if ((err as Error).name !== "AbortError" && !controller.signal.aborted && transResolvedModelId) {
            recordRunOutcome(transResolvedModelId, err instanceof Error ? err.message : String(err));
          }
          throw err;
        } finally {
          releaseSlot(slotKey);
          if (isCurrentRun()) {
            patchSceneRun(sceneId, (cur) => ({ ...cur, directorBusy: "idle", directorStreamingText: "" }));
          }
        }
        if (!isCurrentRun() || controller.signal.aborted) break;
        const produced = [
          ...(beat.producedTurnIndices ?? []),
          ...(saved ? [saved.index] : []),
        ];
        plan = {
          ...plan,
          transitionSuggestion: suggestion,
          beats: plan.beats.map((b, i) =>
            i === beatIdx ? { ...b, status: "done", producedTurnIndices: produced } : b),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
      }

      if (!isCurrentRun()) break;
      const hasPending = plan.beats.some((b) => b.status === "pending" || b.status === "blocked-player");
      if (!hasPending) {
        plan = { ...plan, status: "completed", updatedAt: Math.floor(Date.now() / 1000) };
        await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
        break;
      }
      if (opts?.singleStep) {
        plan = { ...plan, status: "paused", updatedAt: Math.floor(Date.now() / 1000) };
        await persistPlan(runtime, startProjectPath, startStoryId, sceneId, plan);
        break;
      }
    }
  } catch (e) {
    const aborted = (e as Error).name === "AbortError" || controller.signal.aborted;
    if (isCurrentRun() && (!aborted || plan.status === "running")) {
      const paused: StoryDirectorPlan = {
        ...plan,
        status: "paused",
        beats: plan.beats.map((b) => (b.status === "active" ? { ...b, status: "pending" } : b)),
        updatedAt: Math.floor(Date.now() / 1000),
      };
      await persistPlan(runtime, startProjectPath, startStoryId, sceneId, paused).catch(() => {});
      if (!aborted && isCurrentRun()) {
        const error = e instanceof Error ? e.message : String(e);
        patchSceneRun(sceneId, (cur) => ({ ...cur, error }));
      }
    }
  } finally {
    const wasOwner = isCurrentRun();
    if (sceneAborts.get(sceneId) === controller) {
      sceneAborts.delete(sceneId);
    }
    if (wasOwner) {
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        runningActorId: null,
        streamingText: "",
        directorBusy: "idle",
        directorStreamingText: "",
      }));
    }
  }
};
