import { chatAutoApproveKey } from "../../lib/agent/autoApprove";
import { createPlanGate } from "../../lib/agent/plan";
import type { TaskWorkspaceHandle } from "../../lib/agent/taskWorkspace";
import { isWorkspaceInstructionsWrite } from "../../lib/agent/workspaceInit";
import type { routeTools } from "../../lib/agent/routing";
import type { LoreOrganizer } from "../../lib/agent/registry";
import { resolveSubAgentConn } from "../../lib/agent/subagentModel";
import { useAiStore } from "../aiStore";
import { toolAppState } from "../toolAppState";
import { runLoreRefresh, useLoreStore } from "../loreStore";
import { loadApiKey } from "../../lib/keyStore";
import { canSeeImages } from "../../lib/ai/configDb";
import type { ModelChatJob } from "./types";
import { loadMemoryModule } from "./lazyStores";
import { type Get, chatSurface } from "./sessionState";
import type { AgentRuntimeOptions } from "../../lib/agent/runtime";

interface ChatBindingOptions {
  job: ModelChatJob;
  get: Get;
  controller: AbortController;
  current: () => boolean;
  inProject: () => boolean;
  requireCurrent: () => void;
  workspaceInit: boolean;
  loreOrganizer: () => LoreOrganizer;
  routed: Pick<ReturnType<typeof routeTools>, "visionDelegate" | "searchReadsPages">;
  tw: TaskWorkspaceHandle | undefined;
  apiKey: string;
  contextUtilization: number;
  maxRounds: number;
}

/** All approval, delegation and extension callbacks belong to this job's
 * conversation and controller, even when the active tab has changed. */
export function chatBindings({
  job, get, controller, current, inProject, requireCurrent, workspaceInit, loreOrganizer,
  routed, tw, apiKey, contextUtilization, maxRounds,
}: ChatBindingOptions): Pick<AgentRuntimeOptions,
  "toolContext" | "signal" | "onTruncationLimit" | "onRoundLimit"
> {
  const { key, projectPath, assistantTurnId, effectiveSubs, model, provider, modelGroup } = job;
  return {
    toolContext: {
      projectPath,
      // Live index — a lore write in turn N is visible to turn N+1 because
      // onLoreChanged below *awaits* its rescan. runAgent clones this for
      // the run, so the tools' in-place patches never reach store state.
      loreIndex: useLoreStore.getState().index,
      loreScope: workspaceInit ? undefined : useLoreStore.getState().scope,
      organize: loreOrganizer(),
      multimodal: canSeeImages(model),
      appState: toolAppState,
      // 谁来读图，由 routeTools 一处判定（它同时也是摘掉 read_lore_image
      // 的那一处）。图集清单据此说出真正走得通的那条路。
      visionDelegate: routed.visionDelegate,
      searchReadsPages: routed.searchReadsPages,
      onLoreChanged: runLoreRefresh(projectPath, current),
      onMemoryChanged: () => {
        void loadMemoryModule().then((m) => {
          if (current()) return m.useMemoryStore.getState().loadForActiveFile();
        });
      },
      requestApproval: (p, onApplyProgress) => {
        requireCurrent();
        if (workspaceInit && !isWorkspaceInstructionsWrite(projectPath, p)) {
          return Promise.resolve({ approved: false, reason: "/init can only create or edit the root AGENTS.md." });
        }
        return get().requestApproval(p, controller, {
          projectPath,
          inProject,
          turnId: assistantTurnId,
          signal: controller.signal,
          onApplyProgress,
          // Not the controller: 本次对话都批准 has to outlive the turn it
          // was pressed in, which is the whole point of the button. Per
          // conversation, so two open ones cannot cover each other.
          autoApproveKey: workspaceInit ? undefined : chatAutoApproveKey(key),
          // The card renders in THIS conversation's tab and no other —
          // lib/agent/approvalRouting, and the plan's §4.4.
          surface: chatSurface(key),
        });
      },
      requestPlanApproval: (p) => {
        requireCurrent();
        return get().requestPlanApproval(p, controller, chatAutoApproveKey(key), chatSurface(key));
      },
      askAuthor: (q) => {
        requireCurrent();
        return get().requestQuestion(q, controller, chatSurface(key));
      },
      // One gate per turn: a plan the author approved for *this* request
      // does not silently authorise the next one.
      lorePlan: createPlanGate(),
      // ...unlike the workspace, which is per SESSION — see chatTaskWorkspace.
      taskWorkspace: tw,
      resolveSubAgent: (k) => {
        requireCurrent();
        const { models: allModels, providers: allProviders, modelGroups } = useAiStore.getState();
        return resolveSubAgentConn(k, allModels, allProviders, effectiveSubs, loadApiKey, modelGroups);
      },
      // The run's own conn + the author's utilization setting, for
      // run_pack's nested run (packs run the parent's model — D1).
      selfConn: { provider, model, apiKey, modelGroup },
      contextUtilization,
    },
    signal: controller.signal,
    // At the round cap, block on the author's 继续/收尾/存盘暂停 card instead of
    // force-ending. Each 继续 grants the preset's own cap again.
    // The card can render here (the approvals area is right above the
    // composer), so repeated truncation becomes a question instead of a
    // silent stop.
    onTruncationLimit: (recoveries) => {
      requireCurrent();
      return get().requestTruncationDecision(recoveries, controller, chatSurface(key));
    },
    onRoundLimit: (roundsUsed) => {
      requireCurrent();
      return get().requestRoundExtension(
        roundsUsed, maxRounds, controller,
        // Evaluated here, at the cap — not at run start. A workspace the
        // model created three rounds ago counts; pausing with nothing on
        // disk would throw the turn away, since pause keeps only what was
        // written down.
        !!tw?.taskId,
        chatSurface(key),
      );
    },
  };
}
