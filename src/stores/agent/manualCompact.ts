import type { CompactResult } from "./compactResult";
import i18n from "../../i18n";
import { planFold } from "../../lib/agent/compact";
import { compactChatHistory, summarizeForCompaction } from "../../lib/agent/compactRun";
import { requestStateUpdate, updateSkillState } from "../../lib/agent/skillStateRun";
import { isSkillStateEnabled } from "../../lib/agent/stateFlag";
import { STATE_KEEP_TURNS } from "../../lib/agent/skillState";
import { ownerBusy } from "../../lib/agent/scheduler";
import { appendAgentEventTo } from "../../lib/agent/events";
import { chatAgentPreset } from "../../lib/agent/packs";
import { withSessionOverrides } from "../../lib/agent/subagentModel";
import { repairToolCallPairing } from "../../lib/agent/runtime";
import { estimateMessagesTokens } from "../../lib/ai/tokenEstimate";
import { plannedToolTokens, messageCeilingFor } from "../../lib/agent/toolCost";
import { useAiStore } from "../aiStore";
import type { AgentState } from "./types";
import { patchChat, pump, type Set, type Get } from "./chatJob";
import { loadApiKey } from "../../lib/keyStore";
import { canAutoSelectAsChat } from "../../lib/ai/configDb";
import { connOptions, plannedLimits, resolveConn } from "../../lib/ai/conn";
import { loadAppModule } from "./lazyStores";

let compactRequestCounter = 0;
/**
 * The in-flight manual compactions' abort handles (compactChatNow), by chat
 * key. Module-level rather than state: nothing renders from them — stopChat
 * just needs a way to cancel a summarize request that would otherwise hold the
 * compacting slot.
 */
export const compactAborts: Record<string, AbortController> = {};

export function manualCompact(set: Set, get: Get): Pick<AgentState,
  | "compactChatNow"
> {
  return {
    compactChatNow: async (key) => {
      const k = key ?? get().activeChatKey;
      const s0 = get();
      if (ownerBusy(k, s0.runningChats, s0.compactingChats, s0.chatQueue)) {
        return { status: "skipped", reason: "busy" };
      }
      const chat = s0.chats[k];
      if (!chat) return { status: "skipped", reason: "missing" };
      const requestId = ++compactRequestCounter;
      const controller = new AbortController();
      // Reserve BEFORE async module/key loading: duplicate clicks and queued sends
      // must see the reservation during setup as well as during the model request.
      compactAborts[k] = controller;
      set((s) => ({ compactingChats: [...s.compactingChats, k] }));
      patchChat(set, k, { compactFeedback: { requestId, contextVersion: chat.contextVersion } });
      const current = () => !controller.signal.aborted && compactAborts[k] === controller
        && get().chats[k]?.compactFeedback?.requestId === requestId;
      const finish = (result: CompactResult): CompactResult => {
        if (!current()) return { status: "cancelled" };
        patchChat(set, k, (c) => ({
          compactFeedback: { requestId, contextVersion: c.contextVersion, result },
          ...(result.status === "failed" ? { error: result.message } : {}),
        }));
        return result;
      };
      try {
        if (!chat.history || !chat.meta) return finish({ status: "skipped", reason: "nothing" });
        const { useAppStore } = await loadAppModule();
        if (!current()) return { status: "cancelled" };
        const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
        const resolved = resolveConn(models, providers, activeModelId, modelGroups, canAutoSelectAsChat);
        if (!resolved.ok) return finish({ status: "failed", message: resolved.error });
        const { model, provider } = resolved;
        const effectiveSubs = withSessionOverrides(useAiStore.getState().subAgents, chat.disabledSubAgents);
        const routing = { handoff: true, packs: true, mcp: true, googleSlides: true, providers };
        const messageCeiling = messageCeilingFor(
          plannedLimits({ model, provider }).contextSize,
          useAppStore.getState().contextUtilization, chatAgentPreset(), effectiveSubs, models, routing,
        );
        const toolTokens = plannedToolTokens(chatAgentPreset(), effectiveSubs, models, routing);
        // The compaction helpers mutate meta. Work on a snapshot so a late model
        // response after cancellation cannot change a live or newly opened chat.
        const { history, meta } = structuredClone({ history: chat.history, meta: chat.meta });
        repairToolCallPairing(history);
        const stateMode = meta.stateMode && isSkillStateEnabled();
        if (!planFold(history, meta, messageCeiling, {
          force: true, keepTurns: stateMode ? STATE_KEEP_TURNS : undefined,
        })) return finish({ status: "skipped", reason: "nothing" });
        const fromTokens = estimateMessagesTokens(history) + toolTokens;
        patchChat(set, k, { error: null });
        const apiKey = (await loadApiKey(provider.id)) ?? "";
        if (!current()) return { status: "cancelled" };
        const compacted = stateMode
          ? await updateSkillState({
              history, meta, ceilingTokens: messageCeiling,
              update: (input) => requestStateUpdate(
                connOptions({ ...resolved, apiKey }), input, controller.signal,
              ),
            })
          : await compactChatHistory({
              history, meta, ceilingTokens: messageCeiling, force: true,
              summarize: (input) => summarizeForCompaction(
                connOptions({ ...resolved, apiKey }), input, controller.signal,
              ),
            });
        if (!current()) return { status: "cancelled" };
        if (!compacted) return finish({
          status: "failed",
          message: i18n.t(stateMode ? "ai.chat.stateUpdateFailed" : "ai.chat.compactFailed"),
        });
        patchChat(set, k, (c) => {
          const lastAssistant = [...c.turns].reverse().find((tn) => tn.role === "assistant");
          return {
            history: compacted.history, meta, contextVersion: c.contextVersion + 1,
            turns: lastAssistant ? c.turns.map((tn) => tn === lastAssistant
              ? { ...tn, log: appendAgentEventTo(tn.log, compacted.event) } : tn) : c.turns,
          };
        });
        void get().persistChat(k);
        return finish({ status: "success", fromTokens,
          toTokens: estimateMessagesTokens(compacted.history) + toolTokens });
      } catch (e) {
        if (controller.signal.aborted || (e as Error).name === "AbortError") {
          return { status: "cancelled" };
        }
        return finish({ status: "failed", message: String(e) });
      } finally {
        // Only the operation that owns this reservation may clear it or wake jobs.
        if (compactAborts[k] === controller) {
          if (get().chats[k]?.compactFeedback?.requestId === requestId
            && !get().chats[k]?.compactFeedback?.result) {
            patchChat(set, k, (c) => ({ compactFeedback: {
              requestId, contextVersion: c.contextVersion, result: { status: "cancelled" },
            } }));
          }
          delete compactAborts[k];
          set((s) => ({ compactingChats: s.compactingChats.filter((x) => x !== k) }));
          pump(set, get);
        }
      }
    },

  };
}
