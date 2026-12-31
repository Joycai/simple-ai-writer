import i18n from "../../i18n";
import { terminalAvailable } from "../../lib/distribution";
import { isCliEnabled } from "../../lib/cli/flag";
import { pickAutoAllowOptionId } from "../../lib/extagent/format";
import { CodeDevelopmentRevokedError } from "../../lib/cli/codeDevelopment";
import { grantsCodeDevelopment } from "../../lib/agent/codeDevelopmentGrant";
import {
  COMMAND_GRANT_MAX,
  ILLUSTRATE_GRANT_MAX,
  chatAutoApproveKey,
  grants,
  grantsAppend,
  grantsCommand,
  grantsIllustrate,
  grantsMcp,
  isAutoApprovable,
  isChatAutoApproveKey,
} from "../../lib/agent/autoApprove";
import { isWorkspaceInstructionsWrite } from "../../lib/agent/workspaceInit";
import type { PlanDecision } from "../../lib/agent/plan";
import type { RoundLimitDecision, TruncationDecision } from "../../lib/agent/runtime";
import { useAiStore } from "../aiStore";
import type { PendingApproval, AgentState } from "./types";
import { noteCardFor, type Set, type Get } from "./chatJob";
import { applyProposal, type ProposalApplyDeps } from "../../lib/agent/proposalApply";
import { useEditorStore } from "../editorStore";
import { useLoreStore } from "../loreStore";
import type { ApprovalDecision, AskAnswer } from "../../lib/agent/registry";
import { notify } from "../../lib/notify";
import { baseName, isSamePath } from "../../lib/paths";
import { loadProjectModule } from "./lazyStores";

let roundLimitCounter = 0;
let truncationCounter = 0;
let questionCounter = 0;
async function proposalApplyDeps(item: PendingApproval): Promise<ProposalApplyDeps> {
  const { useProjectStore } = await loadProjectModule();
  const session = useProjectStore.getState();
  return {
    inProject: item.inProject ?? (() => {
      const active = useProjectStore.getState();
      return active.projectPath === (item.projectPath ?? session.projectPath)
        && active.projectSession === session.projectSession;
    }),
    projectPath: () => useProjectStore.getState().projectPath,
    activeFilePath: () => useProjectStore.getState().activeFilePath,
    editor: () => useEditorStore.getState(),
    entries: () => useProjectStore.getState(),
    refreshFileTree: () => useProjectStore.getState().refreshFileTree(),
    aiSettings: () => useAiStore.getState(),
    lore: () => useLoreStore.getState(),
  };
}

/**
 * Carry out an approved proposal and unblock the tool call waiting on it.
 *
 * Shared by the card's 批准 button and by the auto-approve path, so that the
 * two cannot drift: an auto-approved edit is applied, backed up and reported
 * exactly like one the author clicked through. The item must already be out of
 * `pending` (or never have entered it) — this function only applies.
 */
async function settleApproval(
  item: PendingApproval,
  set: (fn: (s: AgentState) => Partial<AgentState>) => void,
  auto: boolean,
  authorization?: { check: (projectPath: string | null) => boolean; revoked: () => void },
): Promise<void> {
  try {
    const deps = await proposalApplyDeps(item);
    if (item.inProject && !item.inProject()) throw new Error("The workspace changed before approval.");
    if (item.projectPath && isWorkspaceInstructionsWrite(item.projectPath, item.proposal) && !isSamePath(item.projectPath, deps.projectPath())) {
      throw new Error("The workspace changed before applying AGENTS.md.");
    }
    if (authorization) deps.checkCommandAuthorization = () => {
      if (!authorization.check(deps.projectPath())) throw new CodeDevelopmentRevokedError();
    };
    const { report, imagePath, resultPath, exportSummary } = await applyProposal(
      item.proposal, deps, item.signal, item.onApplyProgress,
    );
    // A picture goes into the transcript as well as onto disk — into the turn
    // the request came from, named at request time. The task panel shares
    // this queue and binds no turn, so its images stay out of the chat.
    if (imagePath && item.turnId && deps.inProject?.()) {
      set((s) => {
        // Whichever open conversation holds the turn — the run may be on a
        // background tab by the time the picture is drawn.
        const key = Object.keys(s.chats).find((k) =>
          s.chats[k].turns.some((tn) => tn.id === item.turnId));
        if (!key) return {};
        const chat = s.chats[key];
        return {
          chats: {
            ...s.chats,
            [key]: {
              ...chat,
              turns: chat.turns.map((tn) =>
                tn.id === item.turnId ? { ...tn, images: [...(tn.images ?? []), imagePath] } : tn),
            },
          },
        };
      });
    }
    // An export lands in the transcript on the same terms a picture does: the
    // turn that asked for it keeps the receipt, and a run that binds no turn
    // (the task panel) keeps none — there the model's own sentence is all there
    // is, and inventing a card with nowhere to live would be worse.
    if (exportSummary && item.turnId && deps.inProject?.()) {
      set((s) => {
        const key = Object.keys(s.chats).find((k) =>
          s.chats[k].turns.some((tn) => tn.id === item.turnId));
        if (!key) return {};
        const chat = s.chats[key];
        return {
          chats: {
            ...s.chats,
            [key]: {
              ...chat,
              turns: chat.turns.map((tn) =>
                tn.id === item.turnId
                  ? { ...tn, exports: [...(tn.exports ?? []), exportSummary] }
                  : tn),
            },
          },
        };
      });
    }
    item.resolve({ approved: true, backupPath: report, resultPath, auto: auto || undefined });
  } catch (e) {
    if (e instanceof CodeDevelopmentRevokedError && authorization) {
      authorization.revoked();
      return;
    }
    // Approval failed to apply — report as a rejection so the model knows
    // the manuscript is untouched.
    item.resolve({ approved: false, reason: `apply failed: ${String(e)}` });
  }
}

/**
 * The OS ping for "the run has stopped and is waiting for you". Every queueing
 * point calls this right after the card lands in state, never before: a card
 * that turned out to be covered by a standing grant is not a wait.
 *
 * `notify` decides whether anything is actually sent (switch off / window
 * focused / another approval already announced seconds ago) — see lib/notify.
 */
function notifyApproval(bodyKey: string, params?: Record<string, string>): void {
  notify("approval", i18n.t("notify.approvalTitle"), i18n.t(bodyKey, params ?? {}));
}

/** Basename, for a notification that must fit on one line. */
function fileLabel(path: string): string {
  return baseName(path) || path;
}
export function approvalActions(set: Set, get: Get): Pick<AgentState,
  | "enableAutoApprove" | "grantAppendPath" | "grantCommands" | "grantIllustrations"
  | "grantMcpServer" | "clearAutoApprove" | "requestApproval" | "approve" | "reject"
  | "requestRoundExtension" | "requestTruncationDecision" | "resolveTruncation"
  | "resolveRoundLimit" | "requestQuestion" | "resolveQuestion" | "answerExternalPermission"
  | "allowAllExternalPermissions" | "rejectAll" | "requestPlanApproval" | "approvePlan"
  | "rejectPlan"
> {
  return {
    enableAutoApprove: (key, what) =>
      set((s) => {
        const held = s.autoApprove?.key === key ? s.autoApprove : null;
        return {
          autoApprove: {
            key,
            proposals: what === "proposals" || !!held?.proposals,
            plans: what === "plans" || !!held?.plans,
            appendPaths: held?.appendPaths ?? [],
            illustrateLeft: held?.illustrateLeft ?? 0,
            illustrateRun: held?.illustrateRun,
            commandLeft: held?.commandLeft ?? 0,
            commandRun: held?.commandRun,
            mcpServers: held?.mcpServers,
            externalPermissions: held?.externalPermissions,
          },
        };
      }),

    grantAppendPath: (key, path) =>
      set((s) => {
        // Same displacement rule as enableAutoApprove: a grant from another
        // surface is replaced, not merged, so only one surface ever holds one.
        const held = s.autoApprove?.key === key ? s.autoApprove : null;
        return {
          autoApprove: {
            key,
            proposals: !!held?.proposals,
            plans: !!held?.plans,
            appendPaths: held?.appendPaths.includes(path)
              ? held.appendPaths
              : [...(held?.appendPaths ?? []), path],
            illustrateLeft: held?.illustrateLeft ?? 0,
            illustrateRun: held?.illustrateRun,
            commandLeft: held?.commandLeft ?? 0,
            commandRun: held?.commandRun,
            mcpServers: held?.mcpServers,
            externalPermissions: held?.externalPermissions,
          },
        };
      }),

    grantCommands: (key, runId, count) =>
      set((s) => {
        const held = s.autoApprove?.key === key ? s.autoApprove : null;
        return {
          autoApprove: {
            key,
            proposals: !!held?.proposals,
            plans: !!held?.plans,
            appendPaths: held?.appendPaths ?? [],
            illustrateLeft: held?.illustrateLeft ?? 0,
            illustrateRun: held?.illustrateRun,
            // Replaces rather than adds, exactly like the image batch: the
            // number picked on this card is the whole remaining authorisation.
            commandLeft: Math.max(1, Math.min(COMMAND_GRANT_MAX, Math.floor(count))),
            commandRun: runId,
            mcpServers: held?.mcpServers,
            externalPermissions: held?.externalPermissions,
          },
        };
      }),

    grantIllustrations: (key, runId, count) =>
      set((s) => {
        const held = s.autoApprove?.key === key ? s.autoApprove : null;
        return {
          autoApprove: {
            key,
            proposals: !!held?.proposals,
            plans: !!held?.plans,
            appendPaths: held?.appendPaths ?? [],
            // Replaces rather than adds: the author picked a number off the
            // card just now, and that number is the whole authorisation.
            illustrateLeft: Math.max(1, Math.min(ILLUSTRATE_GRANT_MAX, Math.floor(count))),
            illustrateRun: runId,
            commandLeft: held?.commandLeft ?? 0,
            commandRun: held?.commandRun,
            mcpServers: held?.mcpServers,
            externalPermissions: held?.externalPermissions,
          },
        };
      }),

    grantMcpServer: (key, proposal) => set((s) => {
      if (key === undefined || !proposal.serverTools) return {};
      const held = s.autoApprove?.key === key ? s.autoApprove : null;
      return { autoApprove: {
        key, proposals: !!held?.proposals, plans: !!held?.plans,
        appendPaths: held?.appendPaths ?? [], illustrateLeft: held?.illustrateLeft ?? 0,
        illustrateRun: held?.illustrateRun, commandLeft: held?.commandLeft ?? 0,
        commandRun: held?.commandRun,
        mcpServers: [...(held?.mcpServers ?? []).filter((g) => g.serverId !== proposal.serverId), {
          serverId: proposal.serverId, serverName: proposal.serverName, serverUrl: proposal.serverUrl,
          revision: proposal.revision, tools: { ...proposal.serverTools },
        }],
        externalPermissions: held?.externalPermissions,
      } };
    }),

    clearAutoApprove: () => set({ autoApprove: null }),

    requestApproval: (proposal, runId, binding) =>
      new Promise<ApprovalDecision>((resolve) => {
        if (binding?.signal?.aborted || (binding?.inProject && !binding.inProject())) {
          resolve({ approved: false, reason: "Stopped before approval" });
          return;
        }
        if (proposal.kind === "command" && !terminalAvailable()) {
          resolve({ approved: false, reason: i18n.t("ai.approval.commandUnavailable") });
          return;
        }
        const item: PendingApproval = { proposal, resolve, runId, at: Date.now(), ...binding };
        const codeAuthorized = (projectPath: string | null | undefined) => {
          if (proposal.kind !== "command" || !isCliEnabled() || !isChatAutoApproveKey(item.autoApproveKey)) return false;
          const key = item.autoApproveKey.slice("chat:".length);
          const state = get();
          const controller = state.chatAborts[key];
          return !!controller && controller === runId && item.signal === controller.signal
            && !controller.signal.aborted && item.surface === item.autoApproveKey
            && isSamePath(item.projectPath, projectPath)
            && grantsCodeDevelopment(state.chats[key]?.codeDevelopment, projectPath, proposal);
        };
        if (proposal.kind === "command" && codeAuthorized(item.projectPath)) {
          // Does not consume the unrelated 1–5 command batch. Re-read the live
          // grant after async imports, so revocation cannot leave an armed apply.
          void settleApproval(item, set, true, {
            check: codeAuthorized,
            revoked: () => {
              // A revoked grant must not enter another automatic path (or retry
              // against the captured old project forever after a project change).
              void get().requestApproval({ ...proposal, requiresIndividualApproval: true }, runId, binding).then(resolve);
            },
          });
          return;
        }
        // Covered by a standing grant: apply now and never queue. Queuing first
        // and approving synchronously would flash the card for a frame.
        const covered =
          (grants(get().autoApprove, item.autoApproveKey, "proposals")
            && isAutoApprovable(proposal.kind))
          // The narrow grant: this one file, appends only.
          || (proposal.kind === "append"
            && grantsAppend(get().autoApprove, item.autoApproveKey, proposal.path))
          // Counted command batch. Read commands never enter this queue;
          // dangerous-looking writes are re-judged and always get a card.
          || (proposal.kind === "command"
            && grantsCommand(get().autoApprove, item.autoApproveKey, runId, proposal))
          || (proposal.kind === "mcp" && grantsMcp(get().autoApprove, item.autoApproveKey, proposal));
        if (covered) {
          if (proposal.kind === "command") {
            // Spend before starting: two proposals can arrive close together.
            set((s) => s.autoApprove
              ? { autoApprove: { ...s.autoApprove, commandLeft: s.autoApprove.commandLeft - 1 } }
              : {});
          }
          void settleApproval(item, set, true);
          return;
        }
        // The counted illustrate budget — spent *before* the apply starts, so a
        // second proposal arriving while the first still renders cannot ride
        // the same remaining count twice.
        if (proposal.kind === "illustrate"
          && grantsIllustrate(get().autoApprove, item.autoApproveKey)) {
          set((s) => s.autoApprove
            ? { autoApprove: { ...s.autoApprove, illustrateLeft: s.autoApprove.illustrateLeft - 1 } }
            : {});
          void settleApproval(item, set, true);
          return;
        }
        set((s) => ({ pending: [...s.pending, item] }));
        noteCardFor(set, get, item.surface);
        // Deliberately kind-neutral: a notification is a summons, and the card
        // itself is where "改动 / 删除 / 导出" is spelled out.
        notifyApproval("notify.approvalWork", { file: fileLabel(proposal.path) });
      }),

    approve: async (id) => {
      const item = get().pending.find((p) => p.proposal.id === id);
      if (!item) return;
      set((s) => ({ pending: s.pending.filter((p) => p.proposal.id !== id) }));
      await settleApproval(item, set, false);
    },

    reject: (id, reason) => {
      const item = get().pending.find((p) => p.proposal.id === id);
      if (!item) return;
      set((s) => ({ pending: s.pending.filter((p) => p.proposal.id !== id) }));
      item.resolve({ approved: false, reason });
    },

    requestRoundExtension: (roundsUsed, extension, runId, canPause, surface) =>
      new Promise<RoundLimitDecision>((resolve) => {
        const id = `round-limit-${++roundLimitCounter}`;
        set((s) => ({
          pendingRoundLimits: [
            ...s.pendingRoundLimits,
            { id, roundsUsed, extension, canPause, resolve, runId, surface, at: Date.now() },
          ],
        }));
        noteCardFor(set, get, surface);
        notifyApproval("notify.approvalRound");
      }),
    requestTruncationDecision: (recoveries, runId, surface) =>
      new Promise<TruncationDecision>((resolve) => {
        const id = `truncation-${++truncationCounter}`;
        set((s) => ({
          pendingTruncations: [
            ...s.pendingTruncations, { id, recoveries, resolve, runId, surface, at: Date.now() },
          ],
        }));
        noteCardFor(set, get, surface);
        notifyApproval("notify.approvalTruncation");
      }),
    resolveTruncation: (runId, decision) => {
      const item = get().pendingTruncations.find((p) => p.runId === runId);
      if (!item) return;
      set((s) => ({ pendingTruncations: s.pendingTruncations.filter((p) => p !== item) }));
      item.resolve(decision);
    },

    resolveRoundLimit: (runId, decision) => {
      const item = get().pendingRoundLimits.find((p) => p.runId === runId);
      if (!item) return;
      set((s) => ({ pendingRoundLimits: s.pendingRoundLimits.filter((p) => p.runId !== runId) }));
      item.resolve(decision);
    },

    requestQuestion: (q, runId, surface) =>
      new Promise<AskAnswer>((resolve) => {
        const id = `question-${++questionCounter}`;
        set((s) => ({
          pendingQuestions: [
            ...s.pendingQuestions,
            { id, question: q.question, options: q.options, resolve, runId, surface, at: Date.now() },
          ],
        }));
        noteCardFor(set, get, surface);
        notifyApproval("notify.approvalQuestion");
      }),
    resolveQuestion: (id, answer) => {
      const item = get().pendingQuestions.find((p) => p.id === id);
      if (!item) return;
      set((s) => ({ pendingQuestions: s.pendingQuestions.filter((p) => p.id !== id) }));
      item.resolve(answer);
    },

    answerExternalPermission: (id, optionId) => {
      const item = get().externalPermissions.find((p) => p.id === id);
      if (!item) return;
      set((s) => ({
        externalPermissions: s.externalPermissions.filter((p) => p.id !== id),
      }));
      item.resolve(optionId);
    },

    allowAllExternalPermissions: (chatKey) => {
      const key = chatAutoApproveKey(chatKey);
      const toResolve: Array<{ item: (ReturnType<typeof get>["externalPermissions"])[number]; optionId: string }> = [];
      for (const item of get().externalPermissions) {
        if (item.chatKey !== chatKey) continue;
        const optionId = pickAutoAllowOptionId(item.options);
        if (optionId !== null) toResolve.push({ item, optionId });
      }
      const resolvedIds = new Set(toResolve.map((entry) => entry.item.id));
      set((s) => {
        const held = s.autoApprove?.key === key ? s.autoApprove : null;
        return {
          autoApprove: {
            key,
            proposals: !!held?.proposals,
            plans: !!held?.plans,
            appendPaths: held?.appendPaths ?? [],
            illustrateLeft: held?.illustrateLeft ?? 0,
            illustrateRun: held?.illustrateRun,
            commandLeft: held?.commandLeft ?? 0,
            commandRun: held?.commandRun,
            mcpServers: held?.mcpServers,
            externalPermissions: true,
          },
          externalPermissions: resolvedIds.size > 0
            ? s.externalPermissions.filter((p) => !resolvedIds.has(p.id))
            : s.externalPermissions,
        };
      });
      for (const entry of toResolve) entry.item.resolve(entry.optionId);
    },

    rejectAll: (reason, runId) => {
      // A panel task's grant is scoped to its run, and this is the one place
      // every finish/abort path already goes through. A chat conversation's
      // grant is keyed `chat:<key>`, never a controller, so it is untouched here
      // — closing or resetting that conversation is what ends it (endGrantFor).
      if (get().autoApprove?.key === runId) set({ autoApprove: null });
      // Counted image/command budgets die with the run that granted them, even
      // in chat where boolean grants live on. A remainder must not sit armed
      // across turns the author has not read yet.
      else if (get().autoApprove?.illustrateRun === runId
        || get().autoApprove?.commandRun === runId) {
        set((s) => s.autoApprove
          ? {
              autoApprove: {
                ...s.autoApprove,
                illustrateLeft: s.autoApprove.illustrateRun === runId ? 0 : s.autoApprove.illustrateLeft,
                illustrateRun: s.autoApprove.illustrateRun === runId ? undefined : s.autoApprove.illustrateRun,
                commandLeft: s.autoApprove.commandRun === runId ? 0 : s.autoApprove.commandLeft,
                commandRun: s.autoApprove.commandRun === runId ? undefined : s.autoApprove.commandRun,
              },
            }
          : {});
      }

      const {
        pending, pendingPlans, pendingRoundLimits, pendingTruncations, pendingQuestions,
      } = get();
      const drainP = pending.filter((p) => p.runId === runId);
      const drainL = pendingPlans.filter((p) => p.runId === runId);
      const drainR = pendingRoundLimits.filter((p) => p.runId === runId);
      const drainT = pendingTruncations.filter((p) => p.runId === runId);
      const drainQ = pendingQuestions.filter((p) => p.runId === runId);
      if (
        drainP.length === 0 && drainL.length === 0
        && drainR.length === 0 && drainT.length === 0 && drainQ.length === 0
      ) return;
      set({
        pending: pending.filter((p) => p.runId !== runId),
        pendingPlans: pendingPlans.filter((p) => p.runId !== runId),
        pendingRoundLimits: pendingRoundLimits.filter((p) => p.runId !== runId),
        pendingTruncations: pendingTruncations.filter((p) => p.runId !== runId),
        pendingQuestions: pendingQuestions.filter((p) => p.runId !== runId),
      });
      for (const item of drainP) item.resolve({ approved: false, reason });
      for (const item of drainL) item.resolve({ approved: false, reason });
      // Finish = wrap up; the aborted signal is re-checked right after.
      for (const item of drainR) item.resolve({ action: "finish" });
      // Stop, for the same reason: the run is over, and answering 继续 into a
      // dead run would leave the loop trying to recover from nothing.
      for (const item of drainT) item.resolve({ action: "stop" });
      // Dismissed, not answered: a dangling Promise here would leave the tool
      // call awaiting forever behind a card that no longer exists.
      for (const item of drainQ) item.resolve({ kind: "dismissed" });
    },

    requestPlanApproval: (plan, runId, autoApproveKey, surface) =>
      new Promise<PlanDecision>((resolve) => {
        // A standing grant skips the card, not the gate: the model still had to
        // declare its steps, and every lore write is still checked against them
        // (plan.ts → checkPlan). What the author gave up is reading each pass.
        if (grants(get().autoApprove, autoApproveKey, "plans")) {
          resolve({ approved: true });
          return;
        }
        set((s) => ({
          pendingPlans: [...s.pendingPlans, { plan, resolve, runId, autoApproveKey, surface, at: Date.now() }],
        }));
        noteCardFor(set, get, surface);
        notifyApproval("notify.approvalPlan");
      }),

    approvePlan: (id) => {
      const item = get().pendingPlans.find((p) => p.plan.id === id);
      if (!item) return;
      set((s) => ({ pendingPlans: s.pendingPlans.filter((p) => p.plan.id !== id) }));
      item.resolve({ approved: true });
    },

    rejectPlan: (id, reason) => {
      const item = get().pendingPlans.find((p) => p.plan.id === id);
      if (!item) return;
      set((s) => ({ pendingPlans: s.pendingPlans.filter((p) => p.plan.id !== id) }));
      item.resolve({ approved: false, reason });
    },

  };
}
