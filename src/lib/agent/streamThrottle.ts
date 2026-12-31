import type { AgentEvent } from "./events";

/**
 * Coalesce high-frequency, latest-wins streaming updates into at most one
 * store write per interval.
 *
 * A run emits a store write per network chunk — an output token, a reasoning
 * fragment — which is far above reading speed: every write re-renders the
 * whole transcript (new turns array, new turn object), so a thinking model
 * drove the chat surfaces at dozens of renders per second. The updates are
 * latest-wins (`onOutputText` hands over the whole text each time, and a
 * round's reasoning event *replaces* its earlier emission — see
 * appendAgentEventTo), so buffering the newest value and writing it on a
 * timer drops no information, only intermediate frames.
 *
 * `flush()` is the ordering barrier: call it before any write that must land
 * *after* what is buffered (a tool-step event, the run's final usage), so the
 * store never shows a later event ahead of the text that preceded it.
 */
interface StreamThrottle {
  /** Ask for a flush soon. Applies immediately when the last one is old. */
  schedule(): void;
  /** Apply whatever is pending right now; no-op when nothing is. */
  flush(): void;
}

const STREAM_FLUSH_MS = 80;

type Reasoning = AgentEvent & { kind: "reasoning" };

/** Chat and task runs buffer whole text and reasoning snapshots. Never let
 * another round or nested step replace a pending fragment from its parent.
 * The caller still owns controller checks and how each update is stored. */
export function createAgentOutputBuffer(
  apply: (text: string | null, reasoning: Reasoning | null) => void,
) {
  let text: string | null = null;
  let reasoning: Reasoning | null = null;
  const stream = createStreamThrottle(() => {
    const latestText = text;
    const latestReasoning = reasoning;
    text = null;
    reasoning = null;
    apply(latestText, latestReasoning);
  });
  return {
    ...stream,
    output(full: string) {
      text = full;
      stream.schedule();
    },
    event(event: AgentEvent, onModel: (id: string) => void, publish: (event: AgentEvent) => void) {
      if (event.kind === "reasoning") {
        if (reasoning && (reasoning.parentStep !== event.parentStep || reasoning.round !== event.round)) {
          stream.flush();
        }
        reasoning = event;
        stream.schedule();
        return;
      }
      if (event.kind === "model-group-attempt" && !event.parentStep && event.attempt.state === "trying" && event.attempt.modelId) {
        onModel(event.attempt.modelId);
      }
      stream.flush();
      publish(event);
    },
  };
}

export function createStreamThrottle(
  apply: () => void,
  intervalMs: number = STREAM_FLUSH_MS,
): StreamThrottle {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = 0;
  const run = () => {
    timer = null;
    last = Date.now();
    apply();
  };
  return {
    schedule() {
      if (timer !== null) return;
      // Leading edge when idle: the first token of a reply shows up at once
      // rather than an interval late.
      timer = setTimeout(run, Math.max(0, intervalMs - (Date.now() - last)));
    },
    flush() {
      if (timer === null) return;
      clearTimeout(timer);
      run();
    },
  };
}
