import i18n from "../../i18n";
import { backupFile } from "../../lib/agent/backup";
import { createSessionMeta, noteTurnStart } from "../../lib/agent/compact";
import { routeTools } from "../../lib/agent/routing";
import { repairToolCallPairing, runAgent } from "../../lib/agent/runtime";
import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import { createTaskWorkspace } from "../../lib/agent/taskWorkspace";
import { resolveSubAgentConn } from "../../lib/agent/subagentModel";
import type { StreamMessage } from "../../lib/ai/types";
import { canAutoSelectAsChat, canSeeImages } from "../../lib/ai/configDb";
import { connOptions, plannedLimits, resolveConn } from "../../lib/ai/conn";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { messageCeilingFor } from "../../lib/agent/toolCost";
import { loadApiKey } from "../../lib/keyStore";
import { addRecord, loadMemoryDoc, reviseRecord, saveMemoryDoc } from "../../lib/roleplay/memory";
import type { AgentMemoryStore } from "../../lib/roleplay/memoryTools";
import type { SceneTurn } from "../../lib/roleplay/model";
import { presetFor, subAgentsFor } from "../../lib/roleplay/presets";
import { seedStoryNarratorHistory } from "../../lib/roleplay/story/context";
import { storySceneReader } from "../../lib/roleplay/story/readers";
import { storyNarratorMemoryPath } from "../../lib/roleplay/story/store";
import { useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";
import { useAppStore } from "../appStore";
import { useLoreStore } from "../loreStore";
import { toolAppState } from "../toolAppState";
import { type StoryRoleplayState, emptyNarratorRun } from "./types";
import type { StoryRuntime } from "./runtime";

type Actions = Pick<StoryRoleplayState,
  "setNarratorModelId" | "clearNarrator" | "stopNarrator" | "sendNarratorTurn"
>;

export function createNarratorActions(runtime: StoryRuntime): Actions {
  const {
    get, narratorAborts, counters, workspaces, queueMemoryWrite, acquireSlot, releaseSlot,
    patchNarratorRun,
  } = runtime;
  return {
    setNarratorModelId: (modelId) => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      patchNarratorRun(storyId, (cur) => ({ ...cur, modelId }));
    },

    clearNarrator: () => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      const existing = narratorAborts.get(storyId);
      if (existing) {
        useAgentStore.getState().rejectAll("narrator cleared", existing);
        existing.abort();
        narratorAborts.delete(storyId);
      }
      patchNarratorRun(storyId, (cur) => ({
        ...emptyNarratorRun(),
        modelId: cur.modelId,
      }));
    },

    stopNarrator: () => {
      const storyId = get().activeStory?.meta.id;
      if (!storyId) return;
      const existing = narratorAborts.get(storyId);
      if (existing) {
        useAgentStore.getState().rejectAll("aborted by user", existing);
        existing.abort();
        narratorAborts.delete(storyId);
      }
      patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
    },

    sendNarratorTurn: async (text) => {
      const { projectPath, activeStory, activeTimeline } = get();
      const trimmed = text.trim();
      if (!projectPath || !activeStory || !activeTimeline || !trimmed) return false;
      const storyId = activeStory.meta.id;
      const prevRun = get().narratorRuns[storyId] ?? emptyNarratorRun();
      if (prevRun.running) return false;

      const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
      const modelSelection = prevRun.modelId ?? activeModelId;
      const resolved = resolveConn(models, providers, modelSelection, modelGroups, canAutoSelectAsChat);
      if (!resolved.ok) {
        patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "", error: resolved.error }));
        return false;
      }

      const prevCtrl = narratorAborts.get(storyId);
      if (prevCtrl) useAgentStore.getState().rejectAll("superseded", prevCtrl);
      prevCtrl?.abort();
      const controller = new AbortController();
      narratorAborts.set(storyId, controller);
      const isCurrentNarrator = () =>
        narratorAborts.get(storyId) === controller && get().projectPath === projectPath;
      const slotKey = `story-narrator:${storyId}:${++counters.slotSeq}`;

      const authorTurn: SceneTurn = {
        index: prevRun.turns.length + 1,
        speaker: "author",
        speakerName: i18n.t("roleplay.persona.none", { defaultValue: "导演" }),
        at: Math.floor(Date.now() / 1000),
        text: trimmed,
      };
      const nextTurns = [...prevRun.turns, authorTurn];
      const baseHistory = prevRun.history ? [...prevRun.history] : seedStoryNarratorHistory(activeStory, activeTimeline);
      repairToolCallPairing(baseHistory);
      const userMsg: StreamMessage = { role: "user", content: trimmed };
      baseHistory.push(userMsg);
      const narratorMeta = createSessionMeta();

      patchNarratorRun(storyId, (cur) => ({
        ...cur,
        turns: nextTurns,
        history: baseHistory,
        running: true,
        streaming: "",
        error: null,
      }));

      let pendingText: string | null = null;
      let accumulated = "";
      const stream = createStreamThrottle(() => {
        const next = pendingText;
        pendingText = null;
        if (next === null || !isCurrentNarrator()) return;
        patchNarratorRun(storyId, (cur) => ({ ...cur, streaming: next }));
      });

      const narratorMemPath = storyNarratorMemoryPath(projectPath, storyId);

      try {
        if (!(await acquireSlot(slotKey, controller.signal))) {
          if (isCurrentNarrator()) {
            patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
          }
          return true;
        }
        const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
        controller.signal.throwIfAborted();
        if (!isCurrentNarrator()) return true;
        const conn = connOptions({ ...resolved, apiKey });
        const planned = plannedLimits({ model: resolved.model, provider: resolved.provider });
        const preset = presetFor("narrator");
        const effectiveSubs = subAgentsFor("narrator", subAgents);
        const { contextUtilization } = useAppStore.getState();
        const messageCeiling = messageCeilingFor(
          planned.contextSize,
          contextUtilization,
          preset,
          effectiveSubs,
          models,
          { providers, modelGroups },
        );

        let workspace = workspaces.get(`narrator:${storyId}`) ?? null;
        if (!workspace) {
          workspace = createTaskWorkspace(projectPath, resolved.model.id);
          workspaces.set(`narrator:${storyId}`, workspace);
        }
        const routed = routeTools(preset, effectiveSubs, workspace, models, { providers, modelGroups });
        const surface = `story-narrator:${storyId}`;

        noteTurnStart(narratorMeta, userMsg);

        await runAgent({
          accounting: { projectPath, model: resolved.model, task: "roleplay:narrator" },
          ...conn,
          inputCeilingTokens: messageCeiling,
          preset: { ...preset, tools: routed.tools, serverTools: routed.serverTools },
          messages: baseHistory,
          toolContext: {
            projectPath,
            loreIndex: useLoreStore.getState().index,
            loreScope: useLoreStore.getState().scope,
            multimodal: canSeeImages(resolved.model),
            appState: toolAppState,
            visionDelegate: routed.visionDelegate,
            searchReadsPages: routed.searchReadsPages,
            taskWorkspace: workspace,
            signal: controller.signal,
            scenes: storySceneReader(
              projectPath,
              storyId,
              () => (get().activeStory?.meta.id === storyId ? get().activeStory : null),
              () => (get().activeStory?.meta.id === storyId ? get().activeTimeline : null),
            ),
            agentMemory: {
              list: async () => (await loadMemoryDoc(narratorMemPath)).records,
              add: async (rec) => {
                if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                return queueMemoryWrite(narratorMemPath, async () => {
                  if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                  const doc = await loadMemoryDoc(narratorMemPath, true);
                  const res = addRecord(doc, { ...rec, turn: nextTurns.length, scene: 1 }, Math.floor(Date.now() / 1000));
                  await backupFile(projectPath, narratorMemPath).catch(() => {});
                  await saveMemoryDoc(narratorMemPath, `narrator-${storyId}`, res.doc);
                  return res.record;
                });
              },
              revise: async (recId, patch) => {
                if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                return queueMemoryWrite(narratorMemPath, async () => {
                  if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
                  const doc = await loadMemoryDoc(narratorMemPath, true);
                  const res = reviseRecord(doc, recId, patch, Math.floor(Date.now() / 1000));
                  if (!res) return null;
                  await backupFile(projectPath, narratorMemPath).catch(() => {});
                  await saveMemoryDoc(narratorMemPath, `narrator-${storyId}`, res.doc);
                  return res.record;
                });
              },
            } satisfies AgentMemoryStore,
            requestApproval: (proposal, onApplyProgress) =>
              useAgentStore.getState().requestApproval(proposal, controller, {
                signal: controller.signal,
                autoApproveKey: controller,
                onApplyProgress,
                surface,
              }),
            resolveSubAgent: (kind) =>
              resolveSubAgentConn(kind, models, providers, effectiveSubs, loadApiKey, modelGroups),
          },
          signal: controller.signal,
          onRoundLimit: (roundsUsed) =>
            useAgentStore.getState().requestRoundExtension(roundsUsed, preset.maxRounds, controller, false, surface),
          onTruncationLimit: (recoveries) =>
            useAgentStore.getState().requestTruncationDecision(recoveries, controller, surface),
          onEvent: () => {},
          onOutputText: (out) => {
            accumulated = out;
            pendingText = out;
            stream.schedule();
          },
        });
        stream.flush();
        if (!resolved.modelGroup) recordRunOutcome(resolved.model.id, null);

        if (!isCurrentNarrator()) return true;
        const replyText = accumulated.trim();
        patchNarratorRun(storyId, (cur) => {
          const replyTurn: SceneTurn[] = replyText
            ? [
                ...cur.turns,
                {
                  index: cur.turns.length + 1,
                  speaker: "agent",
                  speakerName: i18n.t("roleplay.story.narrator.title", { defaultValue: "故事旁白" }),
                  at: Math.floor(Date.now() / 1000),
                  text: replyText,
                },
              ]
            : cur.turns;
          return {
            ...cur,
            turns: replyTurn,
            history: baseHistory,
            running: false,
            streaming: "",
          };
        });
        return true;
      } catch (e) {
        stream.flush();
        if (!isCurrentNarrator()) return true;
        if ((e as Error).name === "AbortError" || controller.signal.aborted) {
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "" }));
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          if (!resolved.modelGroup) recordRunOutcome(resolved.model.id, msg);
          patchNarratorRun(storyId, (cur) => ({ ...cur, running: false, streaming: "", error: msg }));
        }
        return true;
      } finally {
        useAgentStore.getState().rejectAll("story narrator ended", controller);
        releaseSlot(slotKey);
        if (narratorAborts.get(storyId) === controller) narratorAborts.delete(storyId);
      }
    },
  };
}
