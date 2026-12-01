import type { LoreActivationReport } from "../context/loreSelect";
/**
 * Structured events emitted while an AI task runs — the data source for the
 * execution log panel (AiPanel's AgentLogSection).
 *
 * Ownership: the agent runtime (runtime.ts) emits the events only it can see —
 * round starts, tool steps, context trims. The caller that launched the run
 * (stores/aiTaskStore) brackets those with run-start / run-done / run-error,
 * because only it knows the task kind, the display model name, and the final
 * cost. Non-agentic tasks (plain single-shot streaming) emit just the bracket
 * events, so every task shows up in the log, not only tool-using ones.
 *
 * Timestamps are epoch millis; the UI formats them per locale.
 */

import { summarizeServerToolResult, type ServerToolEvent } from "../ai/serverTools";
import type { ModelGroupAttempt, WireRewrite } from "../ai/types";
import type { HandoffBrief } from "./handoff";
import type { LorePlanStep } from "./plan";
import type { BlockWindow, RewriteSummary } from "../diff/blocks";

/**
 * What the author chose when a run hit its round cap.
 *
 * Declared here rather than in runtime.ts, which is where it is acted on: the
 * `round-limit` event carries it, and runtime already imports this module — so
 * the other direction would be a cycle, previously dodged with an inline
 * `import("./runtime")` type. runtime re-exports it for its callers.
 */
export type RoundLimitDecision =
  | { action: "extend"; rounds: number }
  | { action: "finish" }
  | { action: "pause" };

/**
 * What to do after the output cap has cut the model off several times running.
 *
 * The runtime recovers from the first few silently (see runtime's
 * TRUNCATION_RECOVERY_LIMIT) — one truncation is a normal cost of a long
 * answer, and asking about it would be noise. Repeated truncation is different:
 * either the model keeps trying to emit something too big for one reply, or the
 * output cap is set too low, and continuing to retry spends the author's money
 * on rounds that keep getting cut off. So the loop stops and asks.
 */
export type TruncationDecision = { action: "continue" } | { action: "stop" };

/**
 * Which limit cut a reply short — see the `output-truncated` event. The two want
 * opposite remedies, which is the whole reason to tell them apart.
 */
export type TruncationCause = "window" | "output-cap" | "thinking-budget";

export type ToolStepStatus = "running" | "done" | "error";

/**
 * How far along a call that runs for minutes rather than seconds is.
 *
 * Display only, and only meaningful while the step is `running`. The loop is
 * blocked on the call either way, so without this a four-minute translation is
 * one motionless row — indistinguishable from a hung endpoint, which is the one
 * thing the author would act on. Emitted by re-sending the *same* step (same
 * toolCallId), so `appendAgentEventTo` replaces the row in place and the log
 * counts up on one line instead of printing sixty.
 *
 * The tool decides the units: only it knows whether it is counting chunks,
 * files, or pages. What it must not do is put its own name in the label — the
 * row and the headline already say which tool this is.
 */
export interface ToolProgress {
  /** One short line: how far along, in the tool's own units. */
  label: string;
  /** 0–1, for the row's hairline bar. Omitted when the total isn't knowable. */
  ratio?: number;
}

/**
 * What a write actually did to one file — the before and the after.
 *
 * Knowledge-base writes are L1: they land the moment the model calls them, with
 * a backup as the only safety valve, and the author's say happens earlier, on a
 * plan whose steps carry the model's *intention* in a sentence. So nothing
 * anywhere has ever shown the author the text that went in. The log's row
 * carries the tool's name and its arguments clipped to 400 characters of raw
 * JSON, which answers "something was written to 莉安/外貌.md" and not one word
 * of what.
 *
 * This is that missing half, recorded where it is free: every one of those
 * handlers already reads the old file (to back it up) and already holds the new
 * one (it is what they write). What was missing was somewhere to put it.
 *
 * It also answers the case a card could never reach — 本次对话都批准. Once the
 * author turns approvals off, the cards stop appearing and the execution log is
 * the only place left where "what changed" can be read at all.
 *
 * Persisted with the rest of the session's events, so the two texts are capped
 * ({@link CHANGE_TEXT_CHARS}) and dropped together when either side is past it.
 * Nothing is lost when they are: `backupPath` is the whole of the old version
 * and `path` is the whole of the new one, both on disk, and the character
 * counts stay whatever happens.
 */
export interface ChangeRecord {
  /** The file, project-relative: `.ai-writer/lore/角色/莉安/外貌.md`. */
  path: string;
  /**
   * The entity the file belongs to, when it has one. Kept apart from `path` so
   * the UI can name it in the author's words — the handlers speak to the model,
   * in English, and none of their strings should reach a person.
   */
  entity?: string;
  /** What happened to the file itself. */
  action: "create" | "update" | "delete";
  /** The text before, capped; absent on a create, or past the cap. */
  before?: string;
  /** The text after, capped; absent on a delete, or past the cap. */
  after?: string;
  /** Sizes, which survive the cap that the texts do not. */
  beforeChars: number;
  afterChars: number;
  /** Where the previous version went, in full. */
  backupPath?: string;
  /**
   * Fingerprint of the text after the write (`backup.hashText`). Survives the
   * cap that drops `after`, so an undo can still tell whether the file is the
   * one this write left — the whole of the undo rule rests on that question.
   */
  afterHash?: string;
  /** The record is of a whole folder — an entry deleted — not of one file. */
  dir?: true;
  /**
   * The change as windows, kept only when the texts themselves were too long
   * to keep (`CHANGE_TEXT_CHARS`). A chapter is usually past that cap, and a
   * record that could only say "12 400 → 11 588" would put the author right
   * back where the approval cards started. Bounded by construction: a few
   * windows, each side's first lines, each line clipped.
   */
  diff?: StoredDiff;
}

/** A change's windows as kept in the log — see `ChangeRecord.diff`. */
export interface StoredDiff {
  windows: BlockWindow[];
  /** Change groups past the kept windows. */
  hiddenTotal: number;
  summary: RewriteSummary;
}

/**
 * A lore plan the author approved, as it stood at that moment — the head of the
 * run's ledger (设计稿 02h 1i, `agent/planLedger`).
 *
 * Carried on the approving call's tool step rather than rebuilt from its
 * arguments: those are clipped to 400 characters for the log, and a ten-step
 * plan does not survive that.
 */
export interface PlanRecord {
  id: string;
  summary?: string;
  steps: LorePlanStep[];
  /**
   * Where this plan's first step sits among the run's approved steps. A second
   * plan mid-run appends to the gate rather than replacing it (plan.ts), so a
   * write's `planStep` is a run-wide index and this is how a ledger finds its
   * own slice of them.
   */
  offset: number;
}

/** One tool invocation's lifecycle. Emitted twice per call: running, then done/error. */
export interface ToolStep {
  round: number;
  toolCallId: string;
  name: string;
  /** Truncated argument JSON for display */
  argumentSummary: string;
  status: ToolStepStatus;
  /** Head of the result content (TOOL_RESULT_DETAIL_CHARS), set on done/error */
  resultSummary?: string;
  /**
   * Whether `argumentSummary` / `resultSummary` were actually cut, recorded at
   * the slice site — the one place that knows. The UI's 已截断 badge used to
   * guess from `length >= cap`, which mis-fired both ways: pretty-printed args
   * outgrow the cap without losing a character, and an exactly-at-cap result
   * looks cut when it isn't. `undefined` means the event predates the flags
   * (persisted sessions) and the length heuristic is the honest fallback.
   */
  argsTruncated?: boolean;
  resultTruncated?: boolean;
  /**
   * Live progress, set only while the call is in flight and only by tools that
   * report it (`ToolContext.onProgress`). Never persisted meaningfully: the
   * settled step that replaces this one carries the result instead.
   */
  progress?: ToolProgress;
  /**
   * What this call did to a file, when it wrote one. See {@link ChangeRecord}.
   *
   * Optional and always will be: only the writes that produce a text before and
   * after set it (a filing pass changes membership, an avatar changes bytes),
   * and every event already on disk predates the field.
   */
  change?: ChangeRecord;
  /** `propose_lore_plan`, once approved: the plan, for the ledger. */
  plan?: PlanRecord;
  /**
   * A gated lore write that went through: the index of the approved step it
   * carried out. Recorded by the gate at the moment it matched (plan.ts
   * `recordMatch`), so the ledger never has to guess which step a write was for
   * — a second matcher in the UI would, sooner or later, disagree with the gate.
   */
  planStep?: number;
  /** A lore write the gate turned away: no approved step covered it. */
  planRefused?: true;
  /** A destructive step the author skipped at its card: nothing was written. */
  planSkipped?: true;
  /**
   * Applied under a standing 本次都批准 grant: no card was shown and nobody
   * read it. The log row says so, because this row is the only place the
   * author will ever see this change (设计稿 02h 1j).
   */
  autoApproved?: true;
}

/** Scope fields attached to an event. Set only when forwarded from a nested subagent. */
/** Why an undo did not happen (`agent/undo`). */
export type UndoRefusal =
  /** The file is not what the write left: edited since, most likely by hand. */
  | "changedAfter"
  /** A later write in the same turn touched the file; undo that one first. */
  | "changedByLaterWrite"
  /** Something is back at a deleted file's or entry's old path. */
  | "recreated"
  /** The write left no backup to restore from. */
  | "noBackup"
  /** The record predates fingerprints and kept no text: nothing to check against. */
  | "cannotVerify"
  /** Reading or writing a file failed. */
  | "failed";

/**
 * The author undid, or tried to undo, one write from the plan ledger
 * (设计稿 02h 1h / 1i). Appended to the turn's log after the run, so the ledger
 * — which is built from that log — still says 「已撤回」 after a restart.
 */
export interface UndoEvent {
  kind: "undo";
  /** The tool call whose write this was. */
  toolCallId: string;
  outcome: "undone" | "refused";
  reason?: UndoRefusal;
  /** `changedByLaterWrite`: the later write's tool, so the sentence can name it. */
  byTool?: string;
  /** `changedAfter`: when the file last changed, ms since the epoch, if the filesystem said. */
  changedAt?: number;
  at: number;
}

interface AgentEventScope {
  /** The parent delegate step's toolCallId, if this event occurred inside a subagent run. */
  parentStep?: string;
}

export type AgentEvent = AgentEventScope & (
  | { kind: "model-group-attempt"; attempt: ModelGroupAttempt; round?: number; at: number }
  | {
      kind: "run-start";
      /** Task kind (continue / polish / …) — translated by the UI when known. */
      task: string;
      /** Display name of the model handling the run. */
      modelName: string;
      /** True when the run goes through the tool loop (vs single-shot streaming). */
      agentic: boolean;
      at: number;
    }
  | {
      kind: "round-start";
      round: number;
      maxRounds: number;
      /** Estimated input tokens for this round's request — messages only. */
      estInputTokens: number;
      /**
       * Tokens this round's tool schemas add on top of `estInputTokens`.
       *
       * Reported separately rather than folded in because it is the one part of
       * the request that no amount of trimming or compaction can shrink — the
       * author reading a log needs to see which half of a large round was the
       * conversation and which half was the fixed cost of having tools at all.
       * 0 on the force-text final round, where the tools are withheld.
       *
       * Optional because chat logs persist across releases (stores/agentStore →
       * sessionDb): every event emitted from 1.22 on carries it, and the ones
       * already on disk never will. Read it as `?? 0`.
       */
      toolTokens?: number;
      at: number;
    }
  | {
      /**
       * What the endpoint actually charged for the round `round-start` just
       * estimated — the other half of the only pair in the app where an
       * estimate and a measurement describe the same bytes.
       *
       * Emitted per **round**, not per run, because that is the only level at
       * which the two are comparable: a run's `token_usage` row is the sum of N
       * prompts, each longer than the last, and matches no single estimate.
       * The five protocol families are already folded into one `Usage` shape by
       * their own clients (`lib/ai/anthropic.ts readUsage` has the hardest
       * case), so `actualInputTokens` means the same thing on all of them: the
       * whole prompt the server counted, cached parts included.
       *
       * See docs/feature/agent/token-estimate-calibration-plan.md.
       */
      kind: "round-done";
      round: number;
      actualInputTokens: number;
      /** Main run usage so far, for live progress (not a context-size estimate). */
      runUsage?: { inputTokens: number; outputTokens: number };
      /**
       * Set when this round's two numbers describe different things, so no
       * reader — the log today, the calibration sampler later — mistakes the
       * gap for the estimator being wrong:
       *
       * - `server-tools` — the endpoint ran a tool for itself and billed the
       *   results it injected. Those tokens were never in a request we composed.
       * - `images` — the estimate prices every image at a flat 800; real
       *   billing is per tile and can differ several-fold.
       * - `no-usage` — the endpoint reported nothing (or zero). Common on
       *   relays, and "absent" must never be read as "estimated high".
       */
      incomparable?: "server-tools" | "images" | "no-usage";
      /**
       * Request fields the endpoint answered with a different value than the
       * one sent — `reasoning.effort` asked `max`, echoed `none`. The round
       * succeeded, so this is reported rather than raised; without it an
       * author who turned deep thinking on has no way to see it never ran
       * (docs/api/gpt56-plan.md P2). Absent when nothing was rewritten.
       */
      wireRewrites?: WireRewrite[];
      at: number;
    }
  | { kind: "tool-step"; step: ToolStep; at: number }
  | {
      /**
       * A deferred tool group entered the toolset mid-run (registry.ToolGroup).
       *
       * Worth a log row rather than happening silently: from this round on the
       * request carries tools the earlier ones did not, and an author reading
       * the log would otherwise see the agent suddenly using a tool that was
       * not on offer a moment ago.
       */
      kind: "tools-loaded";
      group: string;
      names: string[];
      round: number;
      at: number;
    }
  | {
      /**
       * Context the assembler injected *before* the loop started — the RAG
       * layers the model never had to ask for.
       *
       * Emitted by the conversational assistant: once for the first turn's
       * seed, and again on any later turn whose per-turn retrieval found
       * something net-new (lib/context/rag assembleTurnInjection — new lore
       * mentions, or a document switch). Without it the log looks as though
       * the run began knowing nothing, and a lore miss — the single most
       * useful thing to notice — is invisible. The task panel has its own
       * richer 「本次注入设定」 report and does not emit this.
       */
      kind: "context-seeded";
      semanticReport?: Pick<LoreActivationReport, "semantic" | "entities">;
      facetImages?: LoreActivationReport["facetImages"];
      /** Document the verbatim window was taken from, if one is open. */
      documentName: string | null;
      /** Verbatim manuscript chars injected. */
      recentChars: number;
      /** Story-memory recap chars; 0 when the document has no memory. */
      memoryChars: number;
      /** Lore entities activated, and the chars they occupied. */
      loreEntities: number;
      loreChars: number;
      at: number;
    }
  | {
      /** Older tool results were elided to stay inside the input ceiling. */
      kind: "context-trimmed";
      count: number;
      at: number;
    }
  | {
      /**
       * The oldest turns were folded into the rolling summary between turns
       * (lib/agent/compactRun). Distinct from context-trimmed: trimming blanks
       * individual tool results mid-run as a backstop; compaction replaces
       * whole turns with prose the model can still use.
       */
      kind: "context-compacted";
      foldedTurns: number;
      /** Estimated history tokens before / after the fold. */
      fromTokens: number;
      toTokens: number;
      /** The new rolling summary — shown by the log row's expanded detail. */
      summary: string;
      /**
       * Which machinery folded: absent/`"summary"` = the prose rolling summary;
       * `"state"` = the 状态记忆 mode rewrote the structured execution state
       * (lib/agent/skillState) and `summary` is its JSON. Same row shape, two
       * labels — a persisted event from before the field reads as prose.
       */
      mode?: "summary" | "state";
      at: number;
    }
  | {
      /**
       * The round cap was reached with the model still calling tools, and the
       * author was asked whether to keep going. `decision` describes the choice:
       * extend (extra rounds), finish (wrap up now), or pause (save and stop).
       */
      kind: "round-limit";
      roundsUsed: number;
      decision: RoundLimitDecision;
      at: number;
    }
  | {
      /**
       * What the model thought before answering this round.
       *
       * One event per round, re-emitted as the text grows (see
       * `appendAgentEventTo`) — thinking streams, and a log line per fragment
       * would be unreadable. `done` flips when the round's answer starts, which
       * is what lets the UI stop showing it as in-progress.
       *
       * Only endpoints that expose reasoning produce these at all; for every
       * other model the log looks exactly as it did before.
       */
      kind: "reasoning";
      round: number;
      text: string;
      /** False while fragments are still arriving for this round. */
      done: boolean;
      /** Wall-clock ms from the round's first fragment to `done`. */
      elapsedMs?: number;
      at: number;
    }
  | {
      /**
       * This round's tool-call arguments are still streaming in.
       *
       * The longest silence the log can contain. A tool call reaches the
       * runtime whole, at the end of the stream — it has to, half a JSON object
       * cannot be executed — so a model writing a rewritten chapter into
       * `rewrite_lines` spends a minute or two producing nothing this log could
       * show. "思考中…" for two minutes and a hung endpoint look identical, and
       * the author's response to those two is not the same.
       *
       * Re-emitted as the number grows and replaced in place (keyed on round,
       * like `reasoning`), then once more with `done` when the calls land — so
       * the round keeps one line saying how big the thing it wrote was, rather
       * than a spinner stranded above the step that followed it.
       *
       * Only rounds whose arguments take longer than one report period produce
       * this at all, and only on endpoints that stream the fragments (not
       * Gemini) — see `lib/ai/toolArgsProgress`.
       */
      kind: "tool-args";
      round: number;
      /** The tool whose arguments last grew — the round may have several. */
      name: string;
      /** Argument characters accumulated this round, across every call in it. */
      chars: number;
      /** False while fragments are still arriving. */
      done: boolean;
      at: number;
    }
  | {
      /**
       * The endpoint stopped mid-turn and the adapter handed the turn back so
       * the model could keep going (`lib/ai/anthropic.ts`).
       *
       * One round of the loop, several requests to the endpoint — which is
       * otherwise invisible, and shows up only as a round that takes a minute
       * and costs several times what its round-start estimate said. `final`
       * marks the last leg the turn is allowed, which is when a run that keeps
       * announcing instead of answering gets cut off.
       */
      kind: "turn-resumed";
      round: number;
      leg: number;
      final: boolean;
      at: number;
    }
  | {
      /**
       * The endpoint cut this round's output short instead of letting the model
       * finish — `max_tokens` reached.
       *
       * Streamed tasks have shown this on the draft since drafts existed; the
       * tool loop dropped it on the floor, so an agent or chat answer that got
       * truncated looked exactly like one the model chose to end. That is the
       * single most misleading thing this log can omit: the visible symptom is
       * an answer that stops mid-thought with nothing to say why.
       */
      kind: "output-truncated";
      round: number;
      /** The endpoint's own stop reason, when it named one. */
      stopReason?: string;
      /**
       * Which limit it was, when the runtime could tell — it needs the model's
       * window size and the endpoint's usage figures. `window`: prompt plus
       * reply filled the context window, so asking for the rest cannot work.
       * `output-cap`: the per-reply cap. `thinking-budget`: the runtime itself cut
       * the round, because thinking alone had used half the room left in the
       * window with no answer started (window-edge-plan.md D6). Absent when unknowable, which is also
       * every event from before the distinction existed
       * (docs/feature/agent/window-edge-plan.md M3).
       */
      cause?: TruncationCause;
      /**
       * Nothing but thinking arrived before the cut: no answer was started. The
       * one truncation whose remedy is a thinking setting rather than a limit.
       */
      thinkingOnly?: true;
      /**
       * What the runtime did about it, when it did something.
       *
       * `text` — the answer was cut mid-sentence and the loop asked the model
       * to continue from where it stopped. `tool-args` — a tool call's
       * arguments were cut, so the call was **dropped unexecuted** (half a JSON
       * object cannot be run, and replaying it would corrupt the history) and
       * the model was told to write in smaller pieces.
       *
       * `attempt` counts recoveries in this run, so the log shows a pattern
       * rather than three identical lines. Absent on older events, and on the
       * surfaces that only report truncation without recovering from it.
       *
       * `thinking-off` / `thinking-low` / `answer-now` — the runtime cut a
       * round for its thinking budget (`cause: "thinking-budget"`) and retried
       * it, with thinking switched off for the rest of the run where the
       * model's category can say so, else with a notice to answer directly;
       * `thinking-low` is both, for a model whose off is only its lowest level.
       */
      recovery?: { kind: "text" | "tool-args" | "thinking-off" | "thinking-low" | "answer-now"; attempt: number };
      at: number;
    }
  | {
      /**
       * The author was asked whether to keep going after repeated truncation.
       * Distinct from `output-truncated` because the question is the event:
       * the run stopped and waited for a person.
       */
      kind: "truncation-limit";
      recoveries: number;
      decision: TruncationDecision;
      at: number;
    }
  | {
      /**
       * The run handed its ending to the writer subagent (finishPolicy:
       * "handoff"). Its own nested events arrive under `parentStep: step`, so
       * this row is what they hang from — and it is the only place the author
       * can see that the text they are reading was not written by the model
       * named at the top of the log.
       */
      kind: "handoff";
      /** Log-tree id the writer's nested events carry as `parentStep`. */
      step: string;
      /**
       * The whole work order, not a summary of it.
       *
       * The card the author opens renders every section from here, so the brief
       * has to survive a reload — and the summary line above it is derived from
       * the same object rather than stored beside it, because two copies of
       * "how many materials" is how a card comes to disagree with its own
       * heading. It is the one event that carries verbatim prose (the style
       * anchors), which is the point: those are what the author checks when the
       * voice comes back wrong.
       */
      brief: HandoffBrief;
      /**
       * True when the forced tool call did not arrive and the brief was
       * reconstructed from the model's prose (handoff.fallbackBrief).
       *
       * Surfaced rather than swallowed because the cause is invisible from the
       * outside: some endpoints silently downgrade a forced tool_choice to
       * "auto" (lib/ai/capability/plan.ts toolChoiceOf). The handoff still happens —
       * but the author should know the work order was inferred.
       */
      degraded?: true;
      /**
       * Display name of the model that is writing. Absent only when the binding
       * could not be resolved at all — the turn then renders as an app notice
       * rather than as prose, so there is no signature to put a name on.
       */
      model?: string;
      at: number;
    }
  | {
      /** The handoff finished — the writer's own run-done arrives separately. */
      kind: "handoff-done";
      step: string;
      chars: number;
      /** Wall time the writer took, for the signature's hover line. */
      elapsedMs?: number;
      inputTokens?: number;
      outputTokens?: number;
      cost?: number;
      /** Present when `deliverTo` was attempted: did the author approve it? */
      delivered?: { path: string; approved: boolean };
      /** Set when the writer could not run at all; the main model's text stands. */
      error?: string;
      at: number;
    }
  | UndoEvent
  | { kind: "run-done"; inputTokens: number; outputTokens: number; at: number }
  | { kind: "run-error"; message: string; at: number });

/**
 * Turns a stream's server-tool reports into log rows — one row per search,
 * updated in place from running to done.
 *
 * Stateful because the two halves arrive apart: the query comes with the call
 * and the hits come later, while `appendAgentEventTo` replaces a row wholesale
 * by `toolCallId`. Without remembering the query, the finished row would show
 * results with nothing to say what was asked. One factory call per stream keeps
 * that memory scoped to the run that owns it.
 *
 * Everything about these rows is display: nothing here can be executed,
 * retried, or answered — see `lib/ai/serverTools.ts`.
 */
export function createServerToolLog(round: number): (event: ServerToolEvent) => AgentEvent {
  const queries = new Map<string, string>();
  return (event) => {
    if (event.phase === "call") {
      const args = JSON.stringify(event.input ?? {});
      queries.set(event.id, args);
      return {
        kind: "tool-step",
        step: {
          round,
          toolCallId: event.id,
          name: event.name,
          argumentSummary: args,
          status: "running",
          // Server-tool rows carry a summary composed here, never a slice.
          argsTruncated: false,
        },
        at: Date.now(),
      };
    }
    return {
      kind: "tool-step",
      step: {
        round,
        toolCallId: event.id,
        name: event.name,
        argumentSummary: queries.get(event.id) ?? "{}",
        status: event.error ? "error" : "done",
        resultSummary: event.error ?? summarizeServerToolResult(event),
        argsTruncated: false,
        resultTruncated: false,
      },
      at: Date.now(),
    };
  };
}

/**
 * Append an event to a log immutably.
 *
 * Two kinds are emitted repeatedly for the same thing and replace their earlier
 * emission in place, so the log shows one line rather than duplicates: a tool
 * step (running → done/error), and a round's reasoning (re-emitted on every
 * fragment as it streams). Shared by aiTaskStore and the modal-local logs.
 */
export function appendAgentEventTo(log: AgentEvent[], event: AgentEvent): AgentEvent[] {
  const idx = replaceableIndex(log, event);
  if (idx >= 0) {
    const updated = [...log];
    updated[idx] = event;
    return updated;
  }
  return [...log, event];
}

/** Where `event` supersedes an existing entry, or -1 to append. */
function replaceableIndex(log: AgentEvent[], event: AgentEvent): number {
  if (event.kind === "tool-step") {
    return log.findIndex(
      (e) =>
        e.kind === "tool-step" &&
        e.parentStep === event.parentStep &&
        e.step.toolCallId === event.step.toolCallId &&
        e.step.name === event.step.name,
    );
  }
  if (event.kind === "reasoning" || event.kind === "tool-args") {
    return log.findIndex(
      (e) =>
        e.kind === event.kind &&
        e.parentStep === event.parentStep &&
        // `round` is on both variants; the kind check above has already paired
        // them, TypeScript just cannot see it through the union.
        (e as { round: number }).round === event.round,
    );
  }
  return -1;
}
