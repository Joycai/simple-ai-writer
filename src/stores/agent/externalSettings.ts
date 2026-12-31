import i18n from "../../i18n";
import { patchControlSetValue } from "../../lib/extagent/format";
import { getExternalAgent } from "../../lib/extagent/registry";
import { ownerBusy } from "../../lib/agent/scheduler";
import type { AgentState } from "./types";
import { patchChat, type Set, type Get } from "./chatJob";
import { loadProjectPath } from "./lazyStores";

export function externalSettings(set: Set, get: Get): Pick<AgentState,
  | "setExternalAgent" | "refreshExternalConfig" | "setExternalConfig" | "syncExternalAgentDefaults"
> {
  return {
    setExternalAgent: (agentId, key) => {
      const s = get();
      const k = key ?? s.activeChatKey;
      const chat = s.chats[k];
      if (!chat) return;
      if (chat.turns.length > 0 || ownerBusy(k, s.runningChats, s.compactingChats, s.chatQueue)) return;
      if (agentId && !getExternalAgent(agentId).isReady()) return;
      if (agentId) {
        const switched = chat.externalAgent !== agentId;
        const driver = getExternalAgent(agentId);
        const cached = switched ? driver.getCachedControls() : (chat.externalConfig ?? driver.getCachedControls());
        patchChat(set, k, {
          externalAgent: agentId,
          externalConfig: cached,
          externalConfigError: null,
          ...(switched
            ? {
                externalUsage: null,
                externalModelId: null,
                externalThoughtLevel: null,
                externalModeId: null,
                externalWarmSessionId: null,
                externalWarmGeneration: null,
                externalConfigLoading: false,
              }
            : {}),
        });
        if (!cached) {
          void get().refreshExternalConfig(k);
        }
      } else {
        patchChat(set, k, {
          externalAgent: null,
          externalConfig: null,
          externalUsage: null,
          externalModelId: null,
          externalThoughtLevel: null,
          externalModeId: null,
          externalWarmSessionId: null,
          externalWarmGeneration: null,
          externalConfigLoading: false,
          externalConfigError: null,
        });
      }
    },
    refreshExternalConfig: async (key) => {
      const s = get();
      const k = key ?? s.activeChatKey;
      const chat = s.chats[k];
      if (!chat || !chat.externalAgent) return;
      const agentId = chat.externalAgent;
      const driver = getExternalAgent(agentId);
      if (!driver.isReady()) return;
      if (chat.externalConfigLoading) return;
      if (ownerBusy(k, s.runningChats, s.compactingChats, s.chatQueue)) return;

      patchChat(set, k, { externalConfigLoading: true, externalConfigError: null });
      const projectPath = await loadProjectPath();
      if (!projectPath) {
        patchChat(set, k, { externalConfigLoading: false });
        return;
      }

      try {
        const warmed = await driver.warmSession(projectPath);
        const latest = get().chats[k];
        if (!latest || latest.externalAgent !== agentId) return;
        const hasBoundSession = Boolean(
          latest.meta?.externalAgent?.sessionId ?? latest.meta?.externalAgent?.acpSessionId,
        );
        const canAdoptWarm =
          latest.turns.length === 0 && !hasBoundSession && Boolean(warmed.sessionId);
        patchChat(set, k, {
          externalConfig: warmed.controls ?? latest.externalConfig,
          externalConfigLoading: false,
          externalConfigError: null,
          ...(canAdoptWarm
            ? {
                externalWarmSessionId: warmed.sessionId,
                externalWarmGeneration: warmed.generation,
              }
            : {}),
        });
      } catch (err) {
        const latest = get().chats[k];
        if (!latest || latest.externalAgent !== agentId) return;
        const msg = driver.isAuthError(err)
          ? i18n.t("acp.authRequired", { command: driver.meta.loginCommand })
          : err instanceof Error
            ? err.message
            : String(err);
        patchChat(set, k, {
          externalConfigLoading: false,
          externalConfigError: msg,
        });
      }
    },
    setExternalConfig: async (configId, value, key) => {
      const s = get();
      const k = key ?? s.activeChatKey;
      const chat = s.chats[k];
      if (!chat || !chat.externalAgent) return;
      if (ownerBusy(k, s.runningChats, s.compactingChats, s.chatQueue)) return;

      const agentId = chat.externalAgent;
      const driver = getExternalAgent(agentId);
      const prevConfig = chat.externalConfig;
      const prevModelId = chat.externalModelId;
      const prevThoughtLevel = chat.externalThoughtLevel;
      const prevModeId = chat.externalModeId;
      const prevMetaExt = chat.meta?.externalAgent ? { ...chat.meta.externalAgent } : undefined;
      const nextConfig = prevConfig ? patchControlSetValue(prevConfig, configId, value) : null;

      patchChat(set, k, (c) => {
        // Execution mode is memory-only so elevated modes never persist across sessions.
        const nextMeta = configId !== "mode" && c.meta?.externalAgent
          ? {
              ...c.meta,
              externalAgent: {
                ...c.meta.externalAgent,
                ...(configId === "model" ? { modelId: value } : { thoughtLevel: value }),
              },
            }
          : c.meta;
        return {
          externalConfig: nextConfig,
          ...(configId === "model"
            ? { externalModelId: value }
            : configId === "thought_level"
              ? { externalThoughtLevel: value }
              : { externalModeId: value }),
          meta: nextMeta,
        };
      });

      const warmSessionId =
        chat.externalWarmSessionId &&
        chat.externalWarmGeneration != null &&
        driver.isGenerationCurrent(chat.externalWarmGeneration)
          ? chat.externalWarmSessionId
          : null;
      const existingSessionId =
        chat.meta?.externalAgent?.sessionId ?? chat.meta?.externalAgent?.acpSessionId ?? null;
      const sessionId = existingSessionId ?? warmSessionId;

      const stillSameAgent = () => {
        const cur = get().chats[k];
        return Boolean(cur && cur.externalAgent === agentId);
      };

      const rollback = () => {
        if (!stillSameAgent()) return;
        patchChat(set, k, (c) => ({
          externalConfig: prevConfig,
          externalModelId: prevModelId,
          externalThoughtLevel: prevThoughtLevel,
          externalModeId: prevModeId,
          meta: c.meta && prevMetaExt ? { ...c.meta, externalAgent: prevMetaExt } : c.meta,
        }));
      };

      const projectPath = await loadProjectPath();
      if (!projectPath) {
        rollback();
        return;
      }

      try {
        const updated = await driver.setConfigOption(projectPath, sessionId, configId, value);
        if (!stillSameAgent()) return;
        if (updated) {
          patchChat(set, k, (c) => ({
            externalConfig: updated,
            externalModelId: updated.currentModel ?? c.externalModelId,
            externalThoughtLevel: updated.currentThoughtLevel ?? c.externalThoughtLevel,
            externalModeId: updated.currentMode ?? c.externalModeId,
            meta: configId !== "mode" && c.meta?.externalAgent
              ? {
                  ...c.meta,
                  externalAgent: {
                    ...c.meta.externalAgent,
                    ...(updated.currentModel ? { modelId: updated.currentModel } : {}),
                    ...(updated.currentThoughtLevel ? { thoughtLevel: updated.currentThoughtLevel } : {}),
                  },
                }
              : c.meta,
          }));
        }
        if (configId !== "mode" && existingSessionId) {
          void get().persistChat(k, projectPath);
        }
      } catch (err) {
        console.warn(`[${agentId}] failed to set ${configId}:`, err);
        rollback();
      }
    },
    syncExternalAgentDefaults: (agentId) => {
      const driver = getExternalAgent(agentId);
      const nextMode = driver.getDefaultMode();
      const sandboxOn = driver.isSandbox();
      set((s) => {
        let changed = false;
        const nextChats = { ...s.chats };
        for (const [k, chat] of Object.entries(s.chats)) {
          if (chat.externalAgent !== agentId) continue;
          const needsWarmClear =
            chat.externalWarmSessionId !== null || chat.externalWarmGeneration !== null;
          const clampElevated =
            !sandboxOn &&
            chat.externalModeId !== null &&
            driver.meta.isElevatedMode(chat.externalModeId);
          const effectiveModeId = clampElevated ? null : chat.externalModeId;
          const needsModeSync =
            effectiveModeId === null &&
            chat.externalConfig !== null &&
            chat.externalConfig.currentMode !== nextMode;
          if (!needsWarmClear && !clampElevated && !needsModeSync) continue;
          changed = true;
          nextChats[k] = {
            ...chat,
            ...(needsWarmClear ? { externalWarmSessionId: null, externalWarmGeneration: null } : {}),
            ...(clampElevated ? { externalModeId: null } : {}),
            ...(needsModeSync && chat.externalConfig
              ? { externalConfig: patchControlSetValue(chat.externalConfig, "mode", nextMode) }
              : {}),
          };
        }
        return changed ? { chats: nextChats } : {};
      });
    },
  };
}
