/**
 * The execution log's shape — the event stream folded into the four things a
 * reader actually asks of it.
 *
 * The stream is flat and chronological, which is what it must be on the wire and
 * exactly wrong to read: a twelve-round run with a delegation in it arrives as
 * sixty peer rows, where "what is it doing now", "what did round 3 do" and "how
 * did the search subagent get on" are all the same undifferentiated list. This
 * module answers those separately:
 *
 *   summary + current  — one line: the run's state and its live activity
 *   rounds             — the loop's iterations, each with the events it produced
 *   subagents          — delegations, with the nested log each one carried back
 *
 * Pure and synchronous so it can be tested without a renderer; every display
 * decision (how many rounds to show, what is collapsed) stays in the component.
 * The task plan is deliberately NOT here — it lives on disk, not in the stream
 * (see docs/feature/agent/subagent-lld.md §3.3).
 */

import type { AgentEvent, ToolStep, ToolStepStatus } from "./events";

/**
 * How a sub-run was dispatched — decides how its card is *labelled*, nothing
 * more. Whether a step gets a card at all is decided structurally: by whether
 * anything was forwarded under its id (see `buildLogModel`).
 *
 * `"tool"` is the honest answer for a dispatcher this file has never heard of:
 * it gets a card labelled with its own tool name. That is the whole point of
 * the split — the previous rule was "the tool is called `delegate`", and under
 * it `run_pack` forwarded its entire sub-run into a filter that dropped every
 * event (`log.filter(e => !e.parentStep)`), so with the 助手工具包模式 Beta on,
 * every write happened inside a run the log did not show. `translate` lost its
 * progress line to the same rule. Three times is enough: a new dispatcher now
 * appears the day it is written, and the worst it can suffer is a plain label.
 */
type SubRunVia = "delegate" | "pack" | "tool";

/** `delegate`'s kind argument — see `delegateKind` for why this is a regex. */
const DELEGATE_KIND_RE = /"kind"\s*:\s*"([A-Za-z_-]+)"/;
/** `run_pack`'s pack argument, read the same tolerant way. */
const PACK_ID_RE = /"pack"\s*:\s*"([A-Za-z_-]+)"/;

/** The two dispatchers this file can name. Labelling only — never gating. */
const DISPATCHERS: Record<string, { via: SubRunVia; arg: RegExp }> = {
  delegate: { via: "delegate", arg: DELEGATE_KIND_RE },
  run_pack: { via: "pack", arg: PACK_ID_RE },
};

/** What to call this sub-run, best effort. */
function dispatchOf(step: ToolStep): { via: SubRunVia; kind: string | null } {
  const d = DISPATCHERS[step.name];
  if (!d) return { via: "tool", kind: null };
  const m = d.arg.exec(step.argumentSummary);
  return { via: d.via, kind: m ? m[1] : null };
}

export interface RoundGroup {
  round: number;
  maxRounds: number;
  /** The round-start estimate for this round's request — messages only. */
  estInputTokens: number;
  /** The tool schemas this round carried on top of that; 0 on older logs. */
  toolTokens: number;
  /**
   * What the endpoint charged for this round, from `round-done`. Undefined on
   * a round still in flight, on logs persisted before the event existed, and
   * whenever the two numbers would not describe the same bytes (see
   * `incomparable` on the event) — in every one of those cases the log shows
   * the estimate alone rather than a gap it cannot explain.
   */
  actualInputTokens?: number;
  at: number;
  /**
   * Everything this round produced, in order — dispatch steps included. A
   * delegation happened *in* a round and the group should say so; the renderer
   * skips those rows because they get a section of their own (pass
   * `AgentLogModel.cardedSteps` to `roundRows`).
   */
  events: AgentEvent[];
}

export interface SubAgentRun {
  /** The dispatching call's id — also the `parentStep` its events carry. */
  toolCallId: string;
  /** How it was dispatched, for labelling. */
  via: SubRunVia;
  /** search / vision / longread, or the pack id; null when the arguments
      were truncated past it, and always null for `via: "tool"`. */
  kind: string | null;
  /** The delegated instruction, best effort — empty when it didn't survive. */
  task: string;
  status: ToolStepStatus;
  /** Which round of the parent loop delegated this. */
  round: number;
  at: number;
  step: ToolStep;
  /** The subagent's own execution log, forwarded with `parentStep` set. */
  events: AgentEvent[];
}

interface LogSummary {
  state: "running" | "done" | "error" | "idle";
  /** Rounds started (not the cap) — 0 for a non-agentic single-shot run. */
  rounds: number;
  maxRounds: number;
  /** Top-level tool calls, delegations included. */
  toolCount: number;
  inputTokens: number;
  outputTokens: number;
  /** Set when the run ended in `run-error`. */
  errorMessage?: string;
  /** Display name of the model that handled (or is trying) the run. */
  modelName?: string;
  /** Model group name when routed through a model group. */
  modelGroupName?: string;
  /** Wall-clock epoch ms when the run began. */
  startedAt?: number;
  /** Wall-clock epoch ms when the run ended. */
  endedAt?: number;
  /** Total wall-clock elapsed duration in ms, when start and end timestamps exist. */
  durationMs?: number;
  /** True when a finished run ended with an unrecovered truncation. */
  truncated?: boolean;
}

export interface AgentLogModel {
  /**
   * Events that arrived before the first round — the context the assembler
   * seeded. `run-start` is not among them: the header line says the same thing.
   */
  preamble: AgentEvent[];
  rounds: RoundGroup[];
  /**
   * Round-cap decisions, hoisted out of the round groups. The event is emitted
   * *between* rounds (after round N's work, before round N+1's start), so left
   * in the stream's grouping it lands inside round N's body and reads as one of
   * that round's own acts. The design treats it as a property of the whole
   * accordion — a standalone line after the rounds — and this is its slot.
   */
  roundLimits: Extract<AgentEvent, { kind: "round-limit" }>[];
  subagents: SubAgentRun[];
  /**
   * The tool-call ids that became cards. `roundRows` needs it so the same step
   * isn't drawn twice — once as a round row, once as the card it opens.
   *
   * On the model rather than re-derived by the renderer: it is the same rule
   * both places have to agree on, and the last time those two lived apart a
   * whole class of sub-run went missing from one of them.
   */
  cardedSteps: ReadonlySet<string>;
  summary: LogSummary;
  /**
   * What the run is doing right now, or the last thing it did. Null while a
   * round is in flight with nothing to show for it yet — the header renders
   * that as 思考中, which is the truth.
   */
  current: AgentEvent | null;
  /** The round `current` belongs to, for the header's progress chip. */
  currentRound: { round: number; maxRounds: number } | null;
  /** The run's opening event, when the log has one. */
  start: Extract<AgentEvent, { kind: "run-start" }> | null;
}

/**
 * The subagent kind out of a delegate call's arguments.
 *
 * Read with a regex rather than `JSON.parse` on purpose: the runtime keeps only
 * the first TOOL_ARGS_DETAIL_CHARS of a call's arguments, and `delegate` is the
 * one tool whose `task` argument is a paragraph by design — so its JSON is
 * routinely cut mid-string and does not parse at all. `kind` is a short enum
 * near the front and survives the cut.
 */
export function delegateKind(argumentSummary: string): string | null {
  const m = DELEGATE_KIND_RE.exec(argumentSummary);
  return m ? m[1] : null;
}

/** The delegated instruction, by the same tolerance — "" when it was cut away. */
export function delegateTask(argumentSummary: string): string {
  const m = /"task"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(argumentSummary);
  if (!m) return "";
  try {
    // The capture can never end on a lone backslash (the alternation won't
    // match one), so closing the quote always yields parseable JSON.
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

function findLast<T>(items: readonly T[], pred: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    if (pred(items[i])) return items[i];
  }
  return undefined;
}

/**
 * Fold an event stream into the sections above.
 *
 * `isRunning` is the caller's own liveness (the store's flag), not something the
 * stream can be asked: a run killed by a closed window leaves a log with no
 * terminal event, and reading "no run-done yet" as "still going" would spin a
 * dead turn forever.
 */
export function buildLogModel(log: readonly AgentEvent[], isRunning: boolean): AgentLogModel {
  const top = log.filter((e) => !e.parentStep);
  // Nested events bucketed by the step they were forwarded under, in one pass.
  // This is also what decides which steps get a card: a step *with* a sub-run
  // under it, whatever the tool is called. The old rule read the tool's name,
  // which is how `run_pack` came to forward a whole run into nothing.
  const nested = new Map<string, AgentEvent[]>();
  for (const e of log) {
    if (!e.parentStep) continue;
    const list = nested.get(e.parentStep);
    if (list) list.push(e);
    else nested.set(e.parentStep, [e]);
  }
  const preamble: AgentEvent[] = [];
  const rounds: RoundGroup[] = [];
  const roundLimits: Extract<AgentEvent, { kind: "round-limit" }>[] = [];
  const subagents: SubAgentRun[] = [];
  const subIndex = new Map<string, SubAgentRun>();

  let start: Extract<AgentEvent, { kind: "run-start" }> | null = null;
  let done: Extract<AgentEvent, { kind: "run-done" }> | null = null;
  let error: Extract<AgentEvent, { kind: "run-error" }> | null = null;
  let latestAttempt: Extract<AgentEvent, { kind: "model-group-attempt" }> | null = null;
  let earliestAt: number | undefined;
  let latestAt: number | undefined;
  let toolCount = 0;

  for (const event of top) {
    if ("at" in event && typeof event.at === "number") {
      earliestAt = earliestAt === undefined ? event.at : Math.min(earliestAt, event.at);
      latestAt = latestAt === undefined ? event.at : Math.max(latestAt, event.at);
    }
    if (event.kind === "model-group-attempt") {
      if (event.attempt.state === "completed" || (isRunning && event.attempt.state === "trying")) {
        latestAttempt = event;
      } else if (event.attempt.state === "failed" && latestAttempt?.attempt.state !== "completed") {
        latestAttempt = event;
      }
    }
    if (event.kind === "run-start") {
      start = event;
      continue;
    }
    if (event.kind === "run-done") {
      done = event;
      continue;
    }
    if (event.kind === "run-error") {
      error = event;
      continue;
    }
    if (event.kind === "round-limit") {
      roundLimits.push(event);
      continue;
    }
    // Recorded after the run by the plan ledger's 撤回; the ledger reads it, and
    // as a row in whichever round happened to be last it would describe nothing.
    if (event.kind === "undo") continue;
    if (event.kind === "round-start") {
      rounds.push({
        round: event.round,
        maxRounds: event.maxRounds,
        estInputTokens: event.estInputTokens,
        toolTokens: event.toolTokens ?? 0,
        at: event.at,
        events: [],
      });
      continue;
    }

    // Folded into the round it measures rather than kept as a row: it is the
    // second half of that round's header, not something that happened in it.
    // Matched from the end — a resumed session can hold two runs' rounds under
    // the same numbers, and the live one is the later.
    if (event.kind === "round-done") {
      if (!event.incomparable) {
        for (let i = rounds.length - 1; i >= 0; i--) {
          if (rounds[i].round === event.round) {
            rounds[i].actualInputTokens = event.actualInputTokens;
            break;
          }
        }
      }
      continue;
    }

    if (event.kind === "tool-step") {
      toolCount++;
      const inside = nested.get(event.step.toolCallId);
      // A card iff something ran inside. A dispatcher that failed before it
      // started anything therefore stays an ordinary row carrying its error —
      // which is where the author will look for it, rather than inside an
      // empty card they have to open first.
      if (inside) {
        // One card per call: the step is emitted twice (running, then settled)
        // and `appendAgentEventTo` replaces in place, so a well-formed log holds
        // one — but a log stitched from a resumed session need not, and a
        // duplicated card would read as two delegations.
        const existing = subIndex.get(event.step.toolCallId);
        const { via, kind } = dispatchOf(event.step);
        const run: SubAgentRun = {
          toolCallId: event.step.toolCallId,
          via,
          kind,
          task: delegateTask(event.step.argumentSummary),
          status: event.step.status,
          round: event.step.round,
          at: event.at,
          step: event.step,
          events: inside,
        };
        if (existing) {
          Object.assign(existing, run);
        } else {
          subIndex.set(run.toolCallId, run);
          subagents.push(run);
        }
      }
    }

    (rounds.length > 0 ? rounds[rounds.length - 1].events : preamble).push(event);
  }

  const last = rounds[rounds.length - 1];
  const state: LogSummary["state"] = error
    ? "error"
    : isRunning
      ? "running"
      : done || rounds.length > 0
        ? "done"
        : "idle";
  const startedAt = start?.at ?? earliestAt;
  const endedAt = !isRunning ? (done?.at ?? error?.at ?? latestAt) : undefined;
  const durationMs =
    endedAt !== undefined && startedAt !== undefined && endedAt >= startedAt
      ? endedAt - startedAt
      : undefined;
  const truncated = !isRunning && !error && endingTruncation(rounds) !== null;

  return {
    preamble,
    rounds,
    roundLimits,
    subagents,
    cardedSteps: new Set(subagents.map((s) => s.toolCallId)),
    summary: {
      state,
      rounds: rounds.length,
      maxRounds: last?.maxRounds ?? 0,
      toolCount,
      inputTokens: done?.inputTokens ?? 0,
      outputTokens: done?.outputTokens ?? 0,
      errorMessage: error?.message,
      modelName: latestAttempt?.attempt.modelName ?? start?.modelName,
      modelGroupName: latestAttempt?.attempt.groupName,
      startedAt,
      endedAt,
      durationMs,
      truncated,
    },
    current: pickCurrent({ isRunning, top, preamble, rounds, done, error }),
    currentRound:
      last && isRunning && !done && !error
        ? { round: last.round, maxRounds: last.maxRounds }
        : null,
    start,
  };
}

/** The last round's unrecovered `output-truncated`, if the run ended on one. */
function endingTruncation(rounds: readonly RoundGroup[]): AgentEvent | null {
  const events = rounds.length > 0 ? rounds[rounds.length - 1].events : [];
  const cut = findLast(events, (e) => e.kind === "output-truncated");
  return cut && cut.kind === "output-truncated" && !cut.recovery ? cut : null;
}

function pickCurrent({
  isRunning, top, preamble, rounds, done, error,
}: {
  isRunning: boolean;
  top: readonly AgentEvent[];
  preamble: readonly AgentEvent[];
  rounds: readonly RoundGroup[];
  done: AgentEvent | null;
  error: AgentEvent | null;
}): AgentEvent | null {
  // Finished: the outcome is the headline, and a run that ended without one
  // (aborted, window closed) falls back to whatever it last managed to say.
  // A cut-off the run ended on outranks `run-done`: "完成 · 32,000 tokens" over
  // a run that wrote nothing is exactly the misreport the event exists to stop
  // (docs/feature/agent/window-edge-plan.md M3). A recovered one is part of the
  // story, not its ending.
  if (!isRunning) return error ?? endingTruncation(rounds) ?? done ?? top[top.length - 1] ?? null;

  const events = rounds.length > 0 ? rounds[rounds.length - 1].events : preamble;

  // A tool the loop is blocked on beats anything else in the round: it is
  // literally what the run is doing, and it is what the wait is for.
  const runningTool = findLast(
    events,
    (e) => e.kind === "tool-step" && e.step.status === "running",
  );
  if (runningTool) return runningTool;

  const liveReasoning = findLast(events, (e) => e.kind === "reasoning" && !e.done);
  if (liveReasoning) return liveReasoning;

  // Null rather than a stale row when the round has produced nothing yet — the
  // header says 思考中, which beats showing the previous round's last act as if
  // it were still happening.
  return events[events.length - 1] ?? null;
}

/** Tools whose completion means the task document on disk has moved. */
const TASK_DOC_TOOLS = new Set(["task_plan", "task_progress"]);

/**
 * A number that changes whenever the task document was written.
 *
 * The plan is on disk, not in this stream — `task_plan`'s arguments are subject
 * to the same 400-char truncation as everything else, and a six-step Chinese
 * plan does not survive it. So the panel re-reads the file, and this is what
 * tells it when: settled calls to the two tools that write it. Counting settled
 * calls (not all of them) means the number moves once the write has landed,
 * not when it was requested.
 */
export function taskDocRevision(logs: readonly (readonly AgentEvent[])[]): number {
  let n = 0;
  for (const log of logs) {
    for (const e of log) {
      if (e.kind === "tool-step" && TASK_DOC_TOOLS.has(e.step.name) && e.step.status !== "running") {
        n++;
      }
    }
  }
  return n;
}

export interface TokenTotals {
  /** The main model's own consumption. */
  input: number;
  output: number;
  /** What delegated specialists spent on their own models. */
  subInput: number;
  subOutput: number;
}

/**
 * What a set of runs cost, subagents counted separately.
 *
 * Separately because they are different bills: the specialists run on their own
 * models at their own prices, and folding them into one figure would hide the
 * single most useful thing about delegation — that it moved a large, cheap read
 * off the expensive model. Both halves come from `run-done`, which for a
 * subagent is emitted by `executeDelegate` with `parentStep` set.
 */
export function sumTokens(logs: readonly (readonly AgentEvent[])[]): TokenTotals {
  const total: TokenTotals = { input: 0, output: 0, subInput: 0, subOutput: 0 };
  for (const log of logs) {
    for (const e of log) {
      if (e.kind !== "run-done") continue;
      if (e.parentStep) {
        total.subInput += e.inputTokens;
        total.subOutput += e.outputTokens;
      } else {
        total.input += e.inputTokens;
        total.output += e.outputTokens;
      }
    }
  }
  return total;
}

/**
 * The rows a round contributes to the log body.
 *
 * Steps that became cards are dropped: they render in the subagent band, and a
 * row in both places reads as two separate things having happened. `carded` is
 * `AgentLogModel.cardedSteps` — required rather than optional so a caller
 * cannot quietly get the duplicate.
 */
export function roundRows(group: RoundGroup, carded: ReadonlySet<string>): AgentEvent[] {
  return group.events.filter(
    (e) =>
      !(e.kind === "tool-step" && carded.has(e.step.toolCallId)) &&
      // The handoff has no row here at all: it is not a step inside the run,
      // it is the seam where the run changes hands, so it renders on the turn
      // itself (components/ai/WriterTurn) with the work order attached to it.
      // 设计稿 04d · 屏 3a：「执行日志里不再有工单卡」。
      e.kind !== "handoff" &&
      e.kind !== "handoff-done",
  );
}
