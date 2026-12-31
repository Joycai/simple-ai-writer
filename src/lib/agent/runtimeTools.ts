import { imagePart } from "../ai/imagePart";
import { activeImageModel } from "./imageTools";
import type { AccumulatedToolCall, ContentPart, StreamMessage } from "../ai/types";
import type { ToolStep } from "./events";
import { planLoadsEntityWrites, planLoadsOrganize } from "./plan";
import { groupsUsedIn, SEARCHABLE_GROUPS, type SearchableGroup } from "./toolSearch";
import { TOOL_ARGS_DETAIL_CHARS, TOOL_RESULT_DETAIL_CHARS } from "./logFormat";
import {
  executeRegisteredTool,
  isParallelSafeTool,
  partitionByGroup,
  type ToolContext,
  type ToolGroup,
  type ToolId,
} from "./registry";
import { toolTokensOf } from "./toolCost";
import type { ToolCall, ToolResult } from "./tools";
import type { AgentRuntimeOptions } from "./runtime";

/** Stand-in for a tool call that never ran, because the run was stopped. */
const ABORTED_TOOL_RESULT = "[not run — the user stopped the task]";

/**
 * Most read-tier calls one round runs at once. The number matters for
 * `delegate`: each delegation is a whole sub-run against some endpoint, and a
 * round that fans out into many should not open them all simultaneously —
 * providers rate-limit, and every lane past the author's patience is still a
 * paid request. Local reads finish in milliseconds either way.
 */
const MAX_PARALLEL_TOOLS = 4;

/** One stretch of a round's tool calls that may (or must not) overlap. */
interface ToolSegment {
  parallel: boolean;
  calls: AccumulatedToolCall[];
}

/**
 * Split one round's calls into segments, preserving the model's order:
 * consecutive read-tier calls form one parallel segment; every write call is a
 * segment of its own — a barrier that runs only after everything before it has
 * settled. See {@link isParallelSafeTool} for why the write tiers must not
 * overlap anything, including each other.
 */
function partitionParallelSegments(calls: readonly AccumulatedToolCall[]): ToolSegment[] {
  const segments: ToolSegment[] = [];
  for (const tc of calls) {
    const parallel = isParallelSafeTool(tc.name);
    const last = segments[segments.length - 1];
    if (parallel && last?.parallel) last.calls.push(tc);
    else segments.push({ parallel, calls: [tc] });
  }
  return segments;
}

/**
 * Run `worker` over every item with at most `limit` in flight.
 *
 * Workers must not throw — each lane is a plain while-loop, so a throw would
 * reject the whole pool and strand the other lanes' items. The runtime's
 * worker guarantees that (it records a result for every item, error text
 * included), which is also what keeps the tool_call/reply pairing whole.
 */
async function runLanes<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await worker(items[i], i);
      }
    }),
  );
}
/**
 * Give every assistant `tool_calls` entry in `history` a matching tool reply.
 *
 * The pairing is a hard protocol requirement — OpenAI answers "An assistant
 * message with 'tool_calls' must be followed by tool messages responding to
 * each tool_call_id", Gemini refuses likewise — and a broken history is
 * permanent, since it *is* the session's history: every later turn is appended
 * to it, so one gap ends the conversation for good and the only recovery the
 * author has is 新建对话.
 *
 * The loop below keeps its own history paired even on abort. This is the belt
 * to that pair of braces: a second run sharing the same array, a crash between
 * the two pushes, or a history restored from anywhere else. Returns how many
 * stubs it had to add.
 */
export function repairToolCallPairing(history: StreamMessage[]): number {
  const answered = new Set<string>();
  for (const m of history) {
    if (m.role === "tool" && m.tool_call_id) answered.add(m.tool_call_id);
  }
  let inserted = 0;
  // Backwards, so each splice leaves the earlier indices untouched.
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant" || !("tool_calls" in m) || !m.tool_calls.length) continue;
    const missing = m.tool_calls.filter((tc) => !answered.has(tc.id));
    if (!missing.length) continue;
    history.splice(i + 1, 0, ...missing.map((tc): StreamMessage => ({
      role: "tool",
      tool_call_id: tc.id,
      content: ABORTED_TOOL_RESULT,
    })));
    inserted += missing.length;
  }
  return inserted;
}

/** Keep the active tool set and budget together across all rounds of one run. */
export function createRunTools(opts: AgentRuntimeOptions) {
  const { preset, messages: history } = opts;
  /**
   * The toolset as it stands, growing as the run earns groups (see
   * `partitionByGroup`). Resident tools keep their original positions and
   * loaded ones are appended, which is what lets the Anthropic cache prefix
   * covering the resident half survive a mid-run load.
   *
   * An array rather than a Set precisely because that order is load-bearing.
   */
  const { resident, deferred, searchable } = partitionByGroup(preset.tools, preset.residentGroups);
  const activeTools: ToolId[] = [...resident];
  const loadedGroups = new Set<ToolGroup>();
  /**
   * Searchable groups asked for (`search_tools`, or a direct call to one of
   * their tools) and not yet loaded — loaded at the top of the next round, the
   * same place and for the same reason as the plan-driven groups.
   *
   * Seeded from the conversation so far: every chat turn is a new run, and a
   * group the model already used two turns ago should not cost it a round to
   * ask for again.
   */
  const requestedGroups = new Set<SearchableGroup>(groupsUsedIn(history, searchable));
  /**
   * The message ceiling as it stands *now*. The caller computed
   * `inputCeilingTokens` against the resident toolset (`plannedToolTokens`
   * counts only that half, because no request planned before a run can carry a
   * deferred group — the plan gate is per-run). When a group loads mid-run, the
   * schemas grow and the messages' share of the window shrinks by exactly that
   * much; this is the one place that knows the load happened, so this is where
   * the ceiling moves. Without it, a run that earns `lore_write` after a long
   * conversation would keep trimming to a ceiling ~5k too generous — the same
   * silent overflow this ceiling exists to prevent, reintroduced only for the
   * runs that write lore on a small window.
   */
  let messageCeiling = opts.inputCeilingTokens;

  function prepare(round: number, runToolContext: ToolContext) {
    // Lore writes become legal the moment the author approves a plan, and
    // that is exactly when they become worth sending. The gate itself is the
    // signal — `plan.ts` is the one record of what the author signed off on,
    // and a second flag beside it would be a second truth to keep in step.
    //
    // Checked at the top of the round, so the tools arrive on the round *after*
    // the one that proposed. That costs nothing: propose_lore_plan blocks until
    // the author decides and then ends its round with a tool result, so the
    // model's next chance to write is that following round either way.
    // 装载是**按方案形状**分的，不是全有全无：批准一份「改写条目正文」的方案不该
    // 顺手把集合工具也塞进来，反过来也一样。同一个信号（已批准的步骤）回答两个
    // 不同的问题——「有没有条目要写」和「有没有组织结构要动」。
    //
    // 「哪种步骤由哪个工具兑现」这条映射住在 plan.ts：它是关于 target 轴的知识，
    // 而不是关于这个循环的（尤其 category/move 走的是 lore_write，见那里的注释）。
    const steps = runToolContext.lorePlan?.steps ?? [];
    const wantsWrite = planLoadsEntityWrites(steps);
    const wantsOrganize = planLoadsOrganize(steps);
    // 可搜的组没有方案这道门：要过（search_tools 或直接点名）就装。
    const wanted: [ToolGroup, boolean][] = [
      ["lore_write", wantsWrite],
      ["lore_organize", wantsOrganize],
      ...SEARCHABLE_GROUPS.map((g): [ToolGroup, boolean] => [g, requestedGroups.has(g)]),
    ];
    for (const [group, wantsGroup] of wanted) {
      if (!wantsGroup || loadedGroups.has(group) || deferred[group].length === 0) continue;
      loadedGroups.add(group);
      activeTools.push(...deferred[group]);
      if (messageCeiling !== undefined) {
        // Floored at 1, never 0: trimHistory and the checkpoint nudge both read
        // a falsy ceiling as "no ceiling" — a clamp to 0 would turn trimming
        // OFF at the exact moment the schemas outgrew the window (see
        // toolCost.flooredCeiling, the same rule at the pre-run producers).
        messageCeiling = Math.max(1, messageCeiling - toolTokensOf(deferred[group]));
      }
      opts.onEvent({
        kind: "tools-loaded",
        group,
        names: [...deferred[group]],
        round,
        at: Date.now(),
      });
    }
    // Rebuilt per round because `activeTools` grows. `getToolDefinitions` also
    // re-patches the active profile's lore categories, which is free to redo
    // and wrong to cache across a project switch.
    const imageModel = searchable.image?.length
      || activeTools.some((id) => id === "generate_image" || id === "edit_image" || id === "redraw_lore_image")
      ? activeImageModel(runToolContext) : null;
    return { messageCeiling, imageModel };
  }

  async function dispatch(
    round: number, runToolContext: ToolContext, roundTools: ToolId[], roundToolCalls: AccumulatedToolCall[],
  ) {
    let hasPlan = false;
    // Execute the round's tool calls and append results.
    //
    // *Execution* order is no longer strictly the model's: consecutive
    // read-tier calls (`delegate` included) run concurrently, because each is
    // pure IO against its own inputs and a round of three delegations used to
    // pay for them end to end. Every write call is a barrier — it runs alone,
    // after everything before it has settled (see isParallelSafeTool for why
    // that is correctness, not caution). *History* order is unchanged: a
    // segment's results are appended in the model's call order however its
    // lanes settled, so the transcript reads exactly as it did when the loop
    // was serial.
    //
    // Abort is re-checked per call, not just per round: the model can emit
    // several tool calls in one round, and an abort mid-round — including one
    // that arrives *as* rejectAll() resolves a blocked approval — must stop
    // the calls not yet dispatched rather than only taking effect at the next
    // round's top-of-loop check. (A call already in flight when the abort
    // lands runs to its own end — it holds the same signal and cuts itself
    // short.) An abort part-way through must still leave every tool_call
    // answered — the assistant message naming N of them is already in
    // `history`, and `history` IS the chat session's history. Stopping with
    // k < N replies used to wedge the conversation permanently: the next turn
    // appended a user message onto a malformed transcript and every provider
    // rejected it.
    let abortedMidRound = false;
    let touchedChecklist = false;

    /** Execute one call, emitting its running/done log steps. Never throws. */
    const runOneToolCall = async (tc: AccumulatedToolCall): Promise<ToolResult> => {
      const toolCall: ToolCall = { id: tc.id, name: tc.name, arguments: tc.arguments };
      // Kept as valid JSON rather than pre-truncated: the log formats these for
      // display (lib/agent/logFormat), and it can only pull out the identifying
      // argument if the object still parses. Bounded by what the model emits.
      const argsTruncated = tc.arguments.length > TOOL_ARGS_DETAIL_CHARS;
      const argumentSummary = argsTruncated
        ? tc.arguments.slice(0, TOOL_ARGS_DETAIL_CHARS)
        : tc.arguments;

      // Held rather than inlined so a progress report can re-send *this* step.
      // `appendAgentEventTo` supersedes a row by (parentStep, call id, name), so
      // resending the same object advances the one row — a step rebuilt by the
      // tool, with an id of its own, would print a second row under the first.
      const runningStep: ToolStep = {
        round, toolCallId: tc.id, name: tc.name, argumentSummary, status: "running", argsTruncated,
      };
      opts.onEvent({ kind: "tool-step", step: runningStep, at: Date.now() });

      // Executor never throws — bad calls come back as error-text results the
      // model can read and correct on the next round.
      const callContext: ToolContext = {
        ...runToolContext,
        signal: opts.signal,
        onNestedEvent: opts.onEvent,
        onProgress: (progress) =>
          opts.onEvent({ kind: "tool-step", step: { ...runningStep, progress }, at: Date.now() }),
      };
      // `roundTools`, NOT `preset.tools`: this list is the security boundary,
      // not an optimisation. Leave it as the preset's full set and a deferred
      // tool stays callable while its schema is being withheld — which is the
      // gate doing nothing at all, dressed up as a saving.
      // 还没装载的那些：模型调到它们时该听见「再提一份方案就有」，而不是
      // 「这个工具不存在」——后者是它唯一能读到的意思，也是它放弃的原因。
      const pendingTools = (Object.keys(deferred) as ToolGroup[])
        .filter((g) => !loadedGroups.has(g))
        .flatMap((g) => deferred[g]);
      const result: ToolResult = await executeRegisteredTool(
        toolCall,
        roundTools,
        callContext,
        pendingTools,
      );
      const isError = result.content.startsWith("Error") || result.content.startsWith("Unknown tool");
      if (!isError && tc.name === "task_plan") hasPlan = true;
      if (!isError && (tc.name === "task_plan" || tc.name === "task_progress")) {
        touchedChecklist = true;
      }
      opts.onEvent({
        kind: "tool-step",
        step: {
          round,
          toolCallId: tc.id,
          name: tc.name,
          argumentSummary,
          status: isError ? "error" : "done",
          // Enough for the expanded row to be worth opening — a 200-char slice
          // stopped inside the first paragraph of a chapter read.
          resultSummary: result.content.slice(0, TOOL_RESULT_DETAIL_CHARS),
          argsTruncated,
          resultTruncated: result.content.length > TOOL_RESULT_DETAIL_CHARS,
          change: result.change,
          plan: result.plan,
          // A call can pass the gate and still fail afterwards (a write error, a
          // missing file); only a call that went through carried its step out.
          planStep: isError ? undefined : callContext.lorePlan?.matched.get(tc.id),
          planRefused: callContext.lorePlan?.refused.has(tc.id) ? true : undefined,
          planSkipped: callContext.lorePlan?.skipped.has(tc.id) ? true : undefined,
          autoApproved: result.autoApproved,
        },
        at: Date.now(),
      });
      return result;
    };

    for (const segment of partitionParallelSegments(roundToolCalls)) {
      // Indexed by position, not a Map keyed on id: a confused model can emit
      // two calls sharing an id, and both still need their own reply.
      const results: ToolResult[] = new Array(segment.calls.length);
      const dispatch = async (tc: AccumulatedToolCall, i: number): Promise<void> => {
        if (abortedMidRound || opts.signal.aborted) {
          abortedMidRound = true;
          results[i] = { toolCallId: tc.id, content: ABORTED_TOOL_RESULT };
          return;
        }
        try {
          results[i] = await runOneToolCall(tc);
        } catch (e) {
          // executeRegisteredTool never throws; this guards the surrounding
          // event plumbing so one lane's surprise cannot reject the pool and
          // leave a sibling's tool_call unanswered.
          results[i] = { toolCallId: tc.id, content: `Error: ${String(e)}` };
        }
      };
      if (segment.parallel && segment.calls.length > 1) {
        await runLanes(segment.calls, MAX_PARALLEL_TOOLS, dispatch);
      } else {
        for (let i = 0; i < segment.calls.length; i++) await dispatch(segment.calls[i], i);
      }

      for (let i = 0; i < segment.calls.length; i++) {
        const tc = segment.calls[i];
        const result = results[i];

        // Text result: role "tool" satisfies the tool_call_id protocol
        history.push({ role: "tool", tool_call_id: tc.id, content: result.content });

        // Image result: follow-up user message (OpenAI role:"tool" only allows string content)
        if (result.imageDataUrls?.length) {
          const imageParts: ContentPart[] = [
            { type: "text", text: `Visual reference for ${tc.name}:\n${result.content}` },
            ...result.imageDataUrls.map((url) => imagePart(url)),
          ];
          history.push({ role: "user", content: imageParts });
        }
      }
    }
    // Thrown only once the round's history is complete, so what the caller
    // keeps is a transcript the next turn can be appended to.
    if (abortedMidRound) throw new DOMException("Aborted", "AbortError");
    return { hasPlan, touchedChecklist };
  }

  return { activeTools, requestedGroups, loadedGroups, searchable, resident, deferred, prepare, dispatch };
}
