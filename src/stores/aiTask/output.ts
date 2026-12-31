import { trackOutput, recoveryRequest } from "../outputRecoveryStore";
import type { StoreApi } from "zustand/vanilla";
import { streamCompletion } from "../../lib/ai";
import type { StreamMessage } from "../../lib/ai/types";
import { totalUsage, type Draft } from "../../lib/ai/drafts";
import { costFor, type Model } from "../../lib/ai/configDb";
import { connOptions } from "../../lib/ai/conn";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { createServerToolLog, type AgentEvent } from "../../lib/agent/events";
import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import type { AgentRuntimeOptions } from "../../lib/agent/runtime";
import type { TaskKind, AiTaskState } from "../aiTaskStore";

/** Zustand's setter, narrowed to what the draft helpers below need. */
type SetState = (fn: (state: AiTaskState) => Partial<AiTaskState>) => void;

/**
 * Apply a patch to one draft by id.
 *
 * By id rather than index because N streams land out of order and a run can be
 * replaced mid-flight: an index into a `drafts` array that has since been
 * swapped for the next run's would write into the wrong draft. An id that is no
 * longer present is a no-op, which is exactly right for a stale stream.
 */
export function patchDraft(set: SetState, id: string, patch: Partial<Draft>): void {
  set((s) => ({
    drafts: s.drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)),
  }));
}

/** All output channels share one throttle, one controller and one recovery settlement. */
export function taskOutput(
  set: StoreApi<AiTaskState>["setState"], get: () => AiTaskState, controller: AbortController,
  drafts: Draft[], projectPath: string, model: Model, instruction: string, parallel: boolean,
) {
  const recoveries = new Map(drafts.map((d) => [d.id, trackOutput(projectPath, {
    source: "task", modelId: model.id, request: instruction,
  })]));
  const recoveryTexts = new Map(drafts.map((d) => [d.id, ""]));
  const recoveryDone = new Map<string, boolean>();
  let recoveryContext: string | undefined;
  const recoveryTruncated = new Set<string>();
  const usageSettlements: Promise<void>[] = [];
  const collectUsageSettlement = parallel ? (pending: Promise<void>) => {
    usageSettlements.push(pending.catch((error) => console.error("Writing usage settlement failed", error)));
  } : undefined;
  // Same rationale as agentStore.sendChat (lib/agent/streamThrottle): all
  // three streaming channels buffer and land at most once per interval
  // instead of one store write per network chunk — the agent path's whole
  // output (latest-wins), the live reasoning fragment (replaced in place),
  // and the simple path's per-draft text deltas (accumulated). This also
  // covers batch runs, where AiPanel kept re-rendering per token behind the
  // batch modal for output nobody could see.
  let pendingOutputText: string | null = null;
  let pendingReasoning: (AgentEvent & { kind: "reasoning" }) | null = null;
  const pendingAppends = new Map<string, string>();
  const stream = createStreamThrottle(() => {
    const output = pendingOutputText;
    const reasoning = pendingReasoning;
    pendingOutputText = null;
    pendingReasoning = null;
    if (reasoning && get().abortController === controller) get().appendAgentEvent(reasoning);
    if (output !== null) {
      patchDraft(set, drafts[0].id, { text: output });
      recoveryTexts.set(drafts[0].id, output);
    }
    if (pendingAppends.size > 0) {
      const appends = new Map(pendingAppends);
      pendingAppends.clear();
      for (const [id, add] of appends) recoveryTexts.set(id, (recoveryTexts.get(id) ?? "") + add);
      set((s) => ({
        drafts: s.drafts.map((d) => {
          const add = appends.get(d.id);
          return add ? { ...d, text: d.text + add } : d;
        }),
      }));
    }
    for (const [id, text] of recoveryTexts) recoveries.get(id)?.update(text, recoveryContext);
  });
  if (parallel) controller.signal.addEventListener("abort", stream.flush, { once: true });


  const callbacks: Pick<AgentRuntimeOptions, "onEvent" | "onOutputText"> = {
    // Guarded: abort() resets isRunning/abortController synchronously,
    // without waiting for this run's in-flight promise to actually
    // unwind, so the author can already be a round or two into a new
    // run by the time an aborted run's tool loop notices the signal.
    // Unguarded, this event stream would keep appending the old run's
    // rounds/tool-steps into the new run's fresh agentLog.
    onEvent: (event) => {
      if (get().abortController !== controller) return;
      if (event.kind === "model-group-attempt" && !event.parentStep && event.attempt.state === "trying" && event.attempt.modelId) {
        recoveries.get(drafts[0].id)?.setModel(event.attempt.modelId);
      }
      if (event.kind === "reasoning") {
        // Latest-wins per (parentStep, round); a fragment for a new
        // stream flushes the buffered one first (see agentStore).
        if (
          pendingReasoning &&
          (pendingReasoning.parentStep !== event.parentStep ||
            pendingReasoning.round !== event.round)
        ) {
          stream.flush();
        }
        pendingReasoning = event;
        stream.schedule();
        return;
      }
      // Ordering barrier: buffered reasoning/text land before this event.
      stream.flush();
      get().appendAgentEvent(event);
    },
    // Always the single draft — draftCountFor pins tool-using tasks to 1.
    // Assigned rather than appended: the runtime sends the whole output
    // each time so it can drop a tool round's narration. patchDraft is
    // id-keyed and already a no-op once this run's draft id is gone, so
    // it needs no separate guard.
    onOutputText: (text) => {
      pendingOutputText = text;
      stream.schedule();
    },
  };

  async function runDrafts(
    kind: TaskKind, conn: ReturnType<typeof connOptions>, wireMessages: StreamMessage[], grouped: boolean,
  ) {
    // One request per draft, all sharing this run's AbortController so a
    // single abort() stops every stream. The context above was assembled
    // once: the drafts differ only by the model's own sampling, which is the
    // point — N takes on the *same* brief.
    const results = await Promise.allSettled(
      drafts.map((draft) => {
        // One per draft: each request is its own stream, and the searches
        // it triggers are its own. Round 1 for all of them — a single-shot
        // task has no rounds, and the log's round chip reads as "the one
        // request this was".
        const logServerTool = createServerToolLog(1);
        let groupCost = 0;
        return streamCompletion({
          onModelGroupCost: grouped ? (amount) => { groupCost += amount; } : undefined,
          onModelGroupAttempt: (attempt) => {
            if (get().abortController !== controller) return;
            if (attempt.state === "trying" && attempt.modelId) recoveries.get(draft.id)?.setModel(attempt.modelId);
            get().appendAgentEvent({ kind: "model-group-attempt", attempt, at: Date.now() });
          },
          accounting: { projectPath, model, task: kind },
          collectUsageSettlement,
          ...conn,
          messages: wireMessages,
          signal: controller.signal,
          onChunk: (chunk) => {
            if ("turnResumed" in chunk) {
              if (get().abortController === controller) {
                get().appendAgentEvent({
                  kind: "turn-resumed",
                  round: 1,
                  leg: chunk.turnResumed.leg,
                  final: chunk.turnResumed.final,
                  at: Date.now(),
                });
              }
            } else if ("serverTool" in chunk) {
              // A search the endpoint ran inside this response. Nothing to
              // execute — it is already done; the log is the whole point.
              if (get().abortController === controller) {
                get().appendAgentEvent(logServerTool(chunk.serverTool));
              }
            } else if ("done" in chunk) {
              // Barrier: this draft's buffered text must land before its
              // usage/done patch, or the pane briefly shows a finished
              // draft missing its tail.
              stream.flush();
              recoveryDone.set(draft.id, true);
              if (chunk.truncated) recoveryTruncated.add(draft.id);
              const { inputTokens, outputTokens, truncated, cachedTokens, reportedCost } = chunk;
              const cost = grouped ? groupCost : costFor(model, inputTokens, outputTokens, cachedTokens ?? 0, reportedCost);
              patchDraft(set, draft.id, {
                usage: { inputTokens, outputTokens, cost },
                done: !parallel,
                truncated: truncated ?? false,
              });
            } else if ("text" in chunk) {
              pendingAppends.set(draft.id, (pendingAppends.get(draft.id) ?? "") + chunk.text);
              stream.schedule();
            }
          },
        }).finally(() => {
          if (grouped) {
            const usage = get().drafts.find(({ id }) => id === draft.id)?.usage;
            if (usage) patchDraft(set, draft.id, { usage: { ...usage, cost: groupCost } });
          }
        });
      }),
    );

    // A stream that ended without its `done` chunk (abort, mid-stream
    // error) still delivered text worth showing.
    stream.flush();

    // allSettled, not all: one draft being refused or filtered must not
    // discard the text the others already produced. Each failure is recorded
    // on its own draft; the run only counts as failed if every draft did,
    // which is re-raised below so the existing error handling applies.
    const failures: string[] = [];
    results.forEach((result, i) => {
      const id = drafts[i].id;
      if (result.status === "fulfilled") {
        if (parallel && !controller.signal.aborted && recoveryDone.has(id)) patchDraft(set, id, { done: true });
        return;
      }
      const reason = result.reason as Error;
      if (parallel) {
        recoveryDone.delete(id);
        recoveryTruncated.delete(id);
      }
      if (reason?.name === "AbortError") return;
      failures.push(String(reason));
      patchDraft(set, id, { error: String(reason), done: true });
    });
    // Surface the run total once, for the execution log's closing line.
    // Guarded: a superseded run's allSettled can resolve after a new run
    // has already replaced `drafts` and started its own agentLog.
    if (get().abortController === controller) {
      const total = totalUsage(get().drafts);
      if (total) {
        get().appendAgentEvent({
          kind: "run-done",
          inputTokens: total.inputTokens,
          outputTokens: total.outputTokens,
          at: Date.now(),
        });
      }
    }
    if (failures.length === drafts.length && failures.length > 0) {
      throw new Error(failures[0]);
    }
    // Land on a draft that actually has something to show. Guarded for
    // the same reason as above — get().drafts could already belong to a
    // newer run by the time this resolves.
    if (get().abortController === controller) {
      const firstUsable = get().drafts.find((d) => !d.error);
      if (firstUsable) set({ activeDraftId: firstUsable.id });
    }
  }

  async function settle() {
    if (parallel) controller.signal.removeEventListener("abort", stream.flush);
    stream.flush();
    if (parallel && !controller.signal.aborted && !get().error && recoveryDone.get(drafts[0].id)) {
      recordRunOutcome(model.id, null);
    }
    await Promise.all([
      ...usageSettlements,
      ...[...recoveries].map(([id, recovery]) => recovery.finish(
        recoveryTruncated.has(id) ? "truncated" : recoveryDone.get(id) ? "complete" : "interrupted",
      )),
    ]);
  }

  return {
    callbacks, collectUsageSettlement, runDrafts, settle, flush: stream.flush,
    setContext(messages: StreamMessage[]) { recoveryContext = recoveryRequest(messages); },
    markAgentDone(done: boolean, truncated: boolean) {
      recoveryDone.set(drafts[0].id, done);
      if (truncated) recoveryTruncated.add(drafts[0].id);
    },
  };
}
