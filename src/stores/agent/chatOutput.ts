import { trackOutput, recoveryRequest } from "../outputRecoveryStore";
import { appendAgentEventTo, type AgentEvent } from "../../lib/agent/events";
import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import type { ChatTurn, ModelChatJob } from "./types";
import type { AgentRuntimeOptions } from "../../lib/agent/runtime";
import { type Set, type Get, patchChat } from "./sessionState";

/** The assistant turn, stream barriers and recoverable text share one identity. */
export function chatOutput(
  job: ModelChatJob, set: Set, get: Get, controller: AbortController,
  current: () => boolean, inProject: () => boolean,
) {
  const { key, projectPath, model, assistantTurnId } = job;
  const patchAssistant = (patch: (turn: ChatTurn) => ChatTurn) =>
    patchChat(set, key, (c) => ({
      turns: c.turns.map((tn) => (tn.id === assistantTurnId ? patch(tn) : tn)),
    }));

  patchAssistant((tn) => ({
    ...tn,
    log: appendAgentEventTo(tn.log, {
      kind: "run-start",
      task: "chat",
      modelName: model.name || model.modelId,
      agentic: true,
      at: Date.now(),
    }),
  }));

  // Streaming arrives per network chunk — far above reading speed — and each
  // store write re-renders the transcript. Output text and the live round's
  // reasoning are both latest-wins, so they buffer here and land at most
  // once per interval (see streamThrottle). Everything else (tool steps,
  // run-done) still writes immediately, behind a flush() ordering barrier.
  const recovery = trackOutput(projectPath, {
    source: "chat", modelId: model.id,
    request: get().chats[key]?.turns.filter((t) => t.role === "user")
      .map((t) => [t.quote, t.text].filter(Boolean).join("\n")).join("\n\n") ?? "",
  });
  let recoveryStatus: "complete" | "interrupted" | "truncated" = "interrupted";
  let recoveryContext: string | undefined;
  let pendingText: string | null = null;
  let pendingReasoning: (AgentEvent & { kind: "reasoning" }) | null = null;
  const stream = createStreamThrottle(() => {
    const text = pendingText;
    const reasoning = pendingReasoning;
    pendingText = null;
    pendingReasoning = null;
    if (text === null && reasoning === null) return;
    if (text !== null) recovery.update(text, recoveryContext);
    patchAssistant((tn) => ({
      ...tn,
      ...(reasoning ? { log: appendAgentEventTo(tn.log, reasoning) } : {}),
      ...(text !== null ? { text } : {}),
    }));
  });

  /** Tell the context bar the history changed under it (see chatContextVersion). */
  const bumpContext = () =>
    patchChat(set, key, (c) => ({ contextVersion: c.contextVersion + 1 }));

  const flushOnStop = () => {
    stream.flush();
    if (recoveryContext === undefined || !inProject()) return;
    // The runtime owns the live history array while it runs. Detach it before
    // a replacement turn can inherit that array and race the aborted runtime.
    patchChat(set, key, ({ history, meta }) => structuredClone({ history, meta }));
    void get().persistChat(key, projectPath);
  };
  controller.signal.addEventListener("abort", flushOnStop, { once: true });

  const callbacks: Pick<AgentRuntimeOptions, "onEvent" | "onOutputText"> = {
    // Every runtime event marks a point where the history just grew (a
    // round's messages, a tool reply) or shrank (trimHistory) — which is
    // exactly the cadence the context bar wants to redraw at. Except
    // reasoning: it is re-emitted per streamed *fragment*, and the history
    // only takes the round's messages when the round ends — bumping here
    // made the context bar re-walk the entire wire history (a CJK regex
    // over every message) dozens of times per second while a model thought.
    onEvent: (event) => {
      if (!current()) return;
      if (event.kind === "model-group-attempt" && !event.parentStep && event.attempt.state === "trying" && event.attempt.modelId) {
        recovery.setModel(event.attempt.modelId);
      }
      if (event.kind === "reasoning") {
        // Latest-wins per (parentStep, round) — a fragment for a *new*
        // stream must not overwrite a buffered one from the previous, so
        // flush across the boundary (in practice a round-start or
        // tool-step always sits between, but this doesn't rely on it).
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
      // Ordering barrier: buffered text/reasoning land before this event.
      stream.flush();
      patchAssistant((tn) => ({ ...tn, log: appendAgentEventTo(tn.log, event) }));
      bumpContext();
    },
    // Assign, not append — the runtime hands over the whole output each
    // time so it can retract a tool round's narration.
    onOutputText: (text) => {
      if (!current()) return;
      pendingText = text;
      stream.schedule();
    },
  };

  return {
    patchAssistant, bumpContext, callbacks,
    setContext(history: Parameters<typeof recoveryRequest>[0]) { recoveryContext = recoveryRequest(history); },
    completed(outcome: "truncated" | "paused" | "completed") {
      recoveryStatus = outcome === "truncated" ? "truncated"
        : outcome === "paused" || controller.signal.aborted ? "interrupted" : "complete";
      // The turn is over; whatever the throttle still holds is the final text.
      stream.flush();
    },
    finish() {
      controller.signal.removeEventListener("abort", flushOnStop);
      stream.flush();
      void recovery.finish(recoveryStatus);
    },
  };
}
