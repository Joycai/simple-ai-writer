import { compactTriggerFor } from "../../lib/agent/compact";
import { summarizeForCompaction } from "../../lib/agent/compactRun";
import { routeTools } from "../../lib/agent/routing";
import { runAgent } from "../../lib/agent/runtime";
import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import { createTaskWorkspace } from "../../lib/agent/taskWorkspace";
import { resolveSubAgentConn } from "../../lib/agent/subagentModel";
import { canAutoSelectAsChat, canSeeImages } from "../../lib/ai/configDb";
import { connOptions, plannedLimits, resolveConn } from "../../lib/ai/conn";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { messageCeilingFor } from "../../lib/agent/toolCost";
import { measureCharsPerToken } from "../../lib/context/budget";
import { loadApiKey } from "../../lib/keyStore";
import { isSamePath } from "../../lib/paths";
import { mergeStoryKnowledge } from "../../lib/roleplay/story/knowledge";
import { AREA_BUDGET_TOKENS } from "../../lib/roleplay/model";
import { presetFor, subAgentsFor } from "../../lib/roleplay/presets";
import { indexByDir } from "../../lib/roleplay/trace";
import { isSceneEditable, type StoryTurn } from "../../lib/roleplay/story/model";
import { storyConversationReader } from "../../lib/roleplay/story/readers";
import { parseAddresseeTag, StreamTailGuard } from "../../lib/roleplay/story/router";
import { saveStoryActorSession } from "../../lib/roleplay/story/run";
import { sceneTranscriptPath } from "../../lib/roleplay/story/store";
import { appendStoryTurn, currentPresentCastIds } from "../../lib/roleplay/story/transcript";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { useAiStore } from "../aiStore";
import { useAppStore } from "../appStore";
import { useLoreStore } from "../loreStore";
import { toolAppState } from "../toolAppState";
import { actorMemory } from "./memory";
import { prepareActorHistory } from "./actorHistory";
import type { StoryRuntime } from "./runtime";

export const executeActorTurn = async (
  runtime: StoryRuntime,
  sceneId: string,
  castId: string,
  opts: { directorNote?: string; signal: AbortSignal },
  isCurrentRun: () => boolean,
): Promise<{ explicitPause?: boolean; failed?: boolean }> => {
  const {
    get, set, counters, workspaces, tracesByScene, ensureSceneTurns, acquireSlot, releaseSlot,
    patchSceneRun, patchActorContext,
  } = runtime;
  const { projectPath, activeStory, activeTimeline } = get();
  if (!projectPath || !activeStory || !activeTimeline) return { failed: true };
  const storyId = activeStory.meta.id;
  const scene = activeTimeline.scenes.find((s) => s.id === sceneId);
  const member = activeStory.cast.find((c) => c.id === castId && c.control === "agent");
  if (!scene || !member || !isSceneEditable(scene.status)) return { failed: true };

  const slotKey = `story:${sceneId}:${castId}:${++counters.slotSeq}`;
  if (!(await acquireSlot(slotKey, opts.signal))) return { failed: true };

  const curStance = get().stance;
  const latestStory = get().activeStory;
  const latestTimeline = get().activeTimeline;
  const latestScene = latestTimeline?.scenes.find((s) => s.id === sceneId);
  const latestMember = latestStory?.cast.find((c) => c.id === castId && c.control === "agent");
  if (
    !isCurrentRun()
    || !latestStory
    || latestStory.meta.id !== storyId
    || !latestTimeline
    || !latestScene
    || !isSceneEditable(latestScene.status)
    || !latestMember
    || (curStance.mode === "takeover" && curStance.castId === castId)
  ) {
    releaseSlot(slotKey);
    return { failed: true };
  }

  let workspace = workspaces.get(`${storyId}:${sceneId}:${castId}`) ?? null;
  const tailGuard = new StreamTailGuard();
  let lastRawOutput = "";
  let pendingText: string | null = null;
  const stream = createStreamThrottle(() => {
    const next = pendingText;
    pendingText = null;
    if (next === null || !isCurrentRun()) return;
    patchSceneRun(sceneId, (cur) => ({ ...cur, streamingText: next }));
  });

  try {
    const turns = await ensureSceneTurns(projectPath, storyId, sceneId);
    opts.signal.throwIfAborted();
    const postTurnsStory = get().activeStory;
    const postTurnsTimeline = get().activeTimeline;
    const postTurnsScene = postTurnsTimeline?.scenes.find((s) => s.id === sceneId);
    const postTurnsStance = get().stance;
    if (
      !isCurrentRun()
      || !postTurnsStory
      || postTurnsStory.meta.id !== storyId
      || !postTurnsTimeline
      || !postTurnsScene
      || !isSceneEditable(postTurnsScene.status)
      || !currentPresentCastIds(postTurnsScene.castIds, turns).includes(castId)
      || (postTurnsStance.mode === "takeover" && postTurnsStance.castId === castId)
    ) {
      return { failed: true };
    }
    patchSceneRun(sceneId, (cur) => ({
      ...cur,
      turns: cur.loaded ? cur.turns : turns,
      loaded: true,
      runningActorId: castId,
      streamingText: "",
      error: null,
    }));

    const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
    const resolved = resolveConn(models, providers, latestMember.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
    if (!resolved.ok) {
      if (isCurrentRun()) {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: resolved.error }));
      }
      return { failed: true };
    }

    const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
    opts.signal.throwIfAborted();
    if (!isCurrentRun()) return { failed: true };
    const conn = connOptions({ ...resolved, apiKey });
    const planned = plannedLimits({ model: resolved.model, provider: resolved.provider });
    const preset = presetFor("character");
    const effectiveSubs = subAgentsFor("character", subAgents);
    const {
      contextUtilization,
      loreBudgetTokens,
      autoCompact,
      compactTriggerTokens,
      compactTriggerRatio,
    } = useAppStore.getState();
    const messageCeiling = messageCeilingFor(
      planned.contextSize,
      contextUtilization,
      preset,
      effectiveSubs,
      models,
      { providers, modelGroups },
    );

    const loreIndex = useLoreStore.getState().index;
    const loreScope = useLoreStore.getState().scope;
    const castMap = new Map(latestStory.cast.map((c) => [c.id, c] as const));

    const recentSample = turns.slice(-4).map((t) => t.text).join("\n") || latestMember.name;
    const charsPerToken = measureCharsPerToken(recentSample);

    const prepared = await prepareActorHistory(runtime, {
      projectPath,
      storyId,
      scene: latestScene,
      timeline: latestTimeline,
      shared: latestStory.meta.sharedKnowledge,
      member: latestMember,
      castMap,
      turns,
      loreIndex,
      loreScope,
      loreBudgetChars: loreBudgetTokens * charsPerToken,
      areaBudgetChars: AREA_BUDGET_TOKENS * charsPerToken,
      directorNote: opts.directorNote,
    }, {
      ceilingTokens: messageCeiling,
      autoCompact,
      triggerTokens: compactTriggerFor({
        contextSize: planned.contextSize,
        messageCeiling,
        triggerTokens: compactTriggerTokens,
        triggerRatio: compactTriggerRatio,
      }).tokens,
      summarize: (input) => summarizeForCompaction(conn, input, opts.signal),
    }, charsPerToken, opts.signal, isCurrentRun);
    if (!prepared || !isCurrentRun() || opts.signal.aborted) return { failed: true };
    const { history, meta, contextTrace, maxTurnIndex } = prepared;

    if (!workspace) {
      workspace = createTaskWorkspace(projectPath, resolved.model.id);
      workspaces.set(`${storyId}:${sceneId}:${castId}`, workspace);
    }

    const routed = routeTools(preset, effectiveSubs, workspace, models, { providers, modelGroups });
    const merged = mergeStoryKnowledge(latestMember, latestStory.meta.sharedKnowledge, loreIndex, loreScope);
    const resolveTimeline = () =>
      get().activeStory?.meta.id === storyId && get().activeTimeline
        ? get().activeTimeline!
        : latestTimeline;

    if (!isCurrentRun() || opts.signal.aborted) return { failed: true };
    const conversation = storyConversationReader(projectPath, storyId, sceneId, castId, resolveTimeline, castMap);
    const memory = actorMemory(runtime, {
      projectPath, storyId, sceneId, castId, resolveTimeline, conversation,
      signal: opts.signal, turnCount: turns.length,
    });
    await runAgent({
      accounting: { projectPath, model: resolved.model, task: "roleplay:character" },
      ...conn,
      inputCeilingTokens: messageCeiling,
      preset: { ...preset, tools: routed.tools, serverTools: routed.serverTools },
      messages: history,
      toolContext: {
        projectPath,
        loreIndex: merged.resolved.effectiveIndex,
        loreScope: merged.resolved.effectiveScope,
        hiddenFacetAccess: merged.resolved.hiddenAccess,
        multimodal: canSeeImages(resolved.model),
        appState: toolAppState,
        visionDelegate: routed.visionDelegate,
        searchReadsPages: routed.searchReadsPages,
        taskWorkspace: workspace,
        signal: opts.signal,
        scenes: undefined,
        conversation,
        agentMemory: memory.store,
        resolveSubAgent: (kind) =>
          resolveSubAgentConn(kind, models, providers, effectiveSubs, loadApiKey, modelGroups),
      },
      signal: opts.signal,
      onEvent: () => {},
      onOutputText: (text) => {
        lastRawOutput = text;
        pendingText = tailGuard.feed(text);
        stream.schedule();
      },
    });
    stream.flush();
    if (!resolved.modelGroup) recordRunOutcome(resolved.model.id, null);

    if (opts.signal.aborted || !isCurrentRun()) return { failed: true };

    const curStory = get().activeStory;
    const curTimeline = get().activeTimeline;
    const curScene = curTimeline?.scenes.find((s) => s.id === sceneId);
    const curMember = curStory?.cast.find((c) => c.id === castId && c.control === "agent");
    const postRunStance = get().stance;
    if (
      get().projectPath !== projectPath
      || !curStory
      || curStory.meta.id !== storyId
      || !curTimeline
      || !curScene
      || !isSceneEditable(curScene.status)
      || !curMember
      || (postRunStance.mode === "takeover" && postRunStance.castId === castId)
    ) {
      return { failed: true };
    }

    const finalRaw = tailGuard.flush(lastRawOutput);
    const latestLoreIndex = useLoreStore.getState().index;
    const loreByDir = [...indexByDir(latestLoreIndex).values()];
    const currentTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
    const presentIds = currentPresentCastIds(curScene.castIds, currentTurns);
    if (opts.signal.aborted || !isCurrentRun() || !presentIds.includes(castId)) return { failed: true };
    const presentCandidates = curStory.cast
      .filter((m) => presentIds.includes(m.id))
      .map((m) => {
        const loreEnt = m.primaryDirPath
          ? loreByDir.find((e) => isSamePath(e.dirPath, m.primaryDirPath!))
          : undefined;
        return { id: m.id, name: m.name, aliases: loreEnt?.aliases };
      });
    const parsed = parseAddresseeTag(finalRaw, presentCandidates, castId);

    // A silent reply only advances the session cache. Both paths must pass
    // identical live ownership and presence checks under the transcript lock.
    const savedTurn = await queueStoryFiles([sceneTranscriptPath(projectPath, storyId, sceneId)], async () => {
      if (opts.signal.aborted || !isCurrentRun()) return null;
      const liveStory = get().activeStory;
      const liveTimeline = get().activeTimeline;
      const liveScene = liveTimeline?.scenes.find((s) => s.id === sceneId);
      const liveMember = liveStory?.cast.find((c) => c.id === castId && c.control === "agent");
      const liveStance = get().stance;
      if (
        get().projectPath !== projectPath
        || !liveStory
        || liveStory.meta.id !== storyId
        || !liveTimeline
        || !liveScene
        || !isSceneEditable(liveScene.status)
        || !liveMember
        || (liveStance.mode === "takeover" && liveStance.castId === castId)
      ) {
        return null;
      }
      const tPath = sceneTranscriptPath(projectPath, storyId, sceneId);
      const curTurns = await ensureSceneTurns(projectPath, storyId, sceneId);
      if (
        opts.signal.aborted
        || !isCurrentRun()
        || !currentPresentCastIds(liveScene.castIds, curTurns).includes(castId)
      ) {
        return null;
      }
      if (!parsed.cleanText) {
        if (curTurns.length === maxTurnIndex) {
          if (maxTurnIndex > 0) meta.lastSyncedTurnIndex = maxTurnIndex;
          await saveStoryActorSession(projectPath, storyId, sceneId, castId, { history, meta });
        }
        if (!opts.signal.aborted && isCurrentRun()) {
          patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
        }
        return null;
      }
      const nextTurn: StoryTurn = {
        index: curTurns.length + 1,
        kind: "dialogue",
        actorId: castId,
        actorName: liveMember.name,
        controlledBy: "agent",
        visibility: "public",
        ...(parsed.targetActorIds.length ? { targetActorIds: parsed.targetActorIds } : {}),
        at: Math.floor(Date.now() / 1000),
        text: parsed.cleanText,
      };
      await appendStoryTurn(tPath, storyId, sceneId, nextTurn);
      if (
        get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || !get().activeTimeline?.scenes.some((s) => s.id === sceneId && isSceneEditable(s.status))
      ) {
        return null;
      }
      const stillCurrent = !opts.signal.aborted && isCurrentRun();
      patchSceneRun(sceneId, (cur) => ({
        ...cur,
        turns: [...curTurns, nextTurn],
        ...(stillCurrent ? { runningActorId: null, streamingText: "" } : {}),
        loaded: true,
      }));
      await memory.confirmTurn(nextTurn.index);
      if (!stillCurrent || opts.signal.aborted || !isCurrentRun()) return null;
      if (nextTurn.index === maxTurnIndex + 1) {
        meta.lastSyncedTurnIndex = nextTurn.index;
        await saveStoryActorSession(projectPath, storyId, sceneId, castId, { history, meta });
      }
      return nextTurn;
    });
    if (opts.signal.aborted || !isCurrentRun() || (parsed.cleanText && !savedTurn)) return { failed: true };
    if (savedTurn) {
      const traceKey = `${storyId}:${sceneId}`;
      const prevSceneTraces = tracesByScene.get(traceKey) ?? {};
      tracesByScene.set(traceKey, {
        ...prevSceneTraces,
        [castId]: { ...(prevSceneTraces[castId] ?? {}), [savedTurn.index]: contextTrace },
      });
      if (get().activeSceneId === sceneId && get().activeStory?.meta.id === storyId) {
        patchActorContext(castId, (c) => ({
          ...c,
          contextTraceByTurn: { ...c.contextTraceByTurn, [savedTurn.index]: contextTrace },
        }));
      }
      if (get().activeSceneId !== sceneId && get().activeStory?.meta.id === storyId) {
        set((st) => ({ unreadByScene: { ...st.unreadByScene, [sceneId]: true } }));
      }
    }
    return { explicitPause: parsed.explicitPause };
  } catch (e) {
    stream.flush();
    if ((e as Error).name === "AbortError" || opts.signal.aborted) {
      if (isCurrentRun()) {
        patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "" }));
      }
      return { failed: true };
    }
    const msg = e instanceof Error ? e.message : String(e);
    const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
    const resolved = resolveConn(models, providers, latestMember.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
    if (resolved.ok && !resolved.modelGroup) recordRunOutcome(resolved.model.id, msg);
    if (isCurrentRun()) {
      patchSceneRun(sceneId, (cur) => ({ ...cur, runningActorId: null, streamingText: "", error: msg }));
    }
    return { failed: true };
  } finally {
    releaseSlot(slotKey);
  }
};
