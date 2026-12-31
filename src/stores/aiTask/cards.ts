import { useAgentStore } from "../agentStore";
import { createPlanGate } from "../../lib/agent/plan";
import type { TaskWorkspaceHandle } from "../../lib/agent/taskWorkspace";
import type { AgentRuntimeOptions } from "../../lib/agent/runtime";

/** Interactive cards are scoped to the exact task controller, never the active chat. */
export function taskCards(
  controller: AbortController, workspace: TaskWorkspaceHandle, maxRounds: number,
  parallel: boolean, inBatch: boolean, canAsk: boolean, inProject: () => boolean,
) {
  const approvals: Pick<AgentRuntimeOptions["toolContext"],
    "requestApproval" | "requestPlanApproval" | "askAuthor" | "lorePlan"> = {
    // L2 approvals: the AiPanel card resolves these (agent mode only —
    // continue's preset has no propose_edit). Scoped to this run's own
    // controller so an unrelated chat turn ending doesn't drain them.
    // No turnId: the panel has no transcript to attach a picture to.
    // 本次都批准 is keyed to the controller here, not to a conversation:
    // a panel task is one job start to finish, so the grant dies with
    // the run (agentStore.rejectAll clears it on every exit path).
    requestApproval: parallel ? undefined : (p, onApplyProgress) =>
      useAgentStore.getState().requestApproval(p, controller, {
        inProject,
        signal: controller.signal,
        autoApproveKey: controller,
        onApplyProgress,
      }),
    // Lore changes are gated on an approved plan; the gate is per-run,
    // so each task starts with a clean slate.
    requestPlanApproval: parallel ? undefined : (p) =>
      useAgentStore.getState().requestPlanApproval(p, controller, controller),
    askAuthor: canAsk
      ? (q) => useAgentStore.getState().requestQuestion(q, controller)
      : undefined,
    lorePlan: parallel ? undefined : createPlanGate(),
  };
  const limits: Pick<AgentRuntimeOptions, "onTruncationLimit" | "onRoundLimit"> = {
    // Repeated output-cap truncation: same rule as the round cap below —
    // the panel can show the card, a batch run cannot, and a batch that
    // blocked on an invisible card would hang the whole sweep.
    onTruncationLimit: async (recoveries) => {
      if (inBatch || parallel) return { action: "stop" };
      return useAgentStore.getState().requestTruncationDecision(recoveries, controller);
    },
    // At the round cap, block on the AiPanel's 继续/收尾 card instead of
    // force-ending. Skipped during a batch run: the batch modal covers
    // the panel, and a card nobody can see would hang the whole sweep.
    onRoundLimit: async (roundsUsed) => {
      if (inBatch || parallel) return { action: "finish" };
      return useAgentStore
        .getState()
        .requestRoundExtension(
          roundsUsed, maxRounds, controller,
          // Offer 存盘暂停 only once there is something on disk to resume
          // from — pausing discards the wire history and keeps only what
          // the model wrote down.
          !!workspace.taskId,
        );
    },
  };
  return { approvals, limits };
}
