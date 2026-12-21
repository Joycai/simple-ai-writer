import type { RetrievalProgress } from "../lib/context/semanticLore";
import { semanticPrefs } from "../lib/context/semanticPrefs";
import { documentWindowLimit, DOCUMENT_RECAP_CHARS } from "../lib/context/documentRetrievalPolicy";
import { trackOutput, recoveryRequest } from "./outputRecoveryStore";
import { create, type StateCreator } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import i18n from "../i18n";
import { streamCompletion } from "../lib/ai";
import {
  assembleContext, bundleToMessages, profileSystemPrompt, resolveAppendAnchor, resolveEditRange, resolveWritingComparisonRange,
  type TaskExtras,
} from "../lib/context/rag";
import { prepareTurnFacetImages } from "../lib/context/prepareTurnFacetImages";
import { projectedFacetImageReport } from "../lib/context/facetImages";
import { withTurnContextParts } from "../lib/context/turnContextParts";
import { withCurrentTime } from "../lib/context/clock";
import { docModel, findTask, promptParams } from "../lib/profile/active";
import { taskLabel } from "../lib/profile";
import { notify } from "../lib/notify";
import { AGENT_ASSIST_PRESET, presetForTools, toolBriefingFor } from "../lib/agent/presets";
import { loadWorkspaceInstructions, withWorkspaceInstructions, workspaceInstructionsForBudget } from "../lib/context/workspaceInstructions";
import { runAgent } from "../lib/agent/runtime";
import {
  ASSUMED_INPUT_CEILING_TOKENS, effectiveInputCeiling, fixedContextChars, measureCharsPerToken, planContextBudget,
  reflowMemoryBudget, type ContextAllocation,
} from "../lib/context/budget";
import { BOOK_PREV_TAIL_CHARS, buildBookContext } from "../lib/context/bookContext";
import { hashText, loadMemory, projectRelativePath } from "../lib/context/memory";
import { workflowBriefingSection } from "../lib/workflow";
import { docxBriefingSection } from "../lib/docx/briefing";
import { currentFormats } from "./docFormatStore";
import { toolAppState } from "./toolAppState";
import { useMemoryStore } from "./memoryStore";
import { prepareStateGroups } from "../lib/context/stateGroups";
import { acceptedWritingPrefix } from "../lib/context/writingStateSource";
import { panelDocumentOf, useComposerStore, type ContinueMode } from "./composerStore";
import { resolveLorePins } from "../lib/lore/resolvePins";
import type { LoreActivationReport } from "../lib/context/loreSelect";
import type { StreamMessage } from "../lib/ai/types";
import { useAgentStore } from "./agentStore";
import { useAiStore } from "./aiStore";
import { draftCountFor, MAX_DRAFTS, supportsParallelWriting, totalUsage, type Draft } from "../lib/ai/drafts";
import { canAutoSelectAsChat, canSeeImages, costFor, type Model } from "../lib/ai/configDb";
import { connOptions, plannedLimits, resolveConn } from "../lib/ai/conn";
import { useAppStore } from "./appStore";
import { useLoreStore } from "./loreStore";
import { loreOrganizer, useProjectStore } from "./projectStore";
import { loadApiKey } from "../lib/keyStore";
import { recordRunOutcome } from "../lib/ai/modelHealth";
import {
  appendAgentEventTo, createServerToolLog, type AgentEvent, type ToolStep,
} from "../lib/agent/events";
import { createStreamThrottle } from "../lib/agent/streamThrottle";
import { createPlanGate } from "../lib/agent/plan";
import {
  createTaskWorkspace, markTaskPaused, recordSourceRef,
  type TaskWorkspaceHandle,
} from "../lib/agent/taskWorkspace";
import { routeTools } from "../lib/agent/routing";
import { plannedToolTokens, toolTokensOf } from "../lib/agent/toolCost";
import { isParallelSafeTool, partitionByGroup } from "../lib/agent/registry";
import { resolveSubAgentConn } from "../lib/agent/subagentModel";
import { expandAuthorIntent } from "../lib/context/expand";
import { getWritingFocus, type WritingFocus } from "./openDocument";

/**
 * A task id, as declared by the active profile's `tasks` (see lib/profile).
 *
 * Deliberately a plain string rather than a union of the built-in ids: which
 * tasks exist is profile data and only knowable at runtime. Resolve one with
 * `findTask()` — and handle the null, because an id can outlive the profile that
 * defined it (persisted panel state, an execution-log entry, a prompt template's
 * `scene`).
 */
export type TaskKind = string;
export type { AgentEvent, ToolStep };
// The draft vocabulary lives in lib/ai/drafts (it has to be reachable from both
// stores without a cycle); re-exported here so callers of the store don't have
// to know about the split.
export { MAX_DRAFTS, draftCountFor, supportsParallelWriting, totalUsage, type Draft, type TokenUsage } from "../lib/ai/drafts";

/**
 * Monotonic run counter, so draft ids are unique across runs.
 *
 * A React key reused between runs would let the framework treat the new run's
 * first draft as the old one re-rendered, keeping the previous scroll position
 * and any per-draft UI state.
 */
let runSeq = 0;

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
function patchDraft(set: SetState, id: string, patch: Partial<Draft>): void {
  set((s) => ({
    drafts: s.drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)),
  }));
}

/** Source-document offsets for the committed selection, when known (editor
 *  mode). Null in preview mode where only rendered text is available. */
export interface SelectionRange { from: number; to: number; }

interface OutputEditTarget { selection: string; range: SelectionRange | null; }
interface OutputContinueTarget extends OutputEditTarget { mode: ContinueMode; }

interface RunTaskOptions {
  /**
   * A batch modal covers the panel; its runs cannot wait for mid-run cards.
   * Kept on the caller to avoid a dependency on batchStore.
   */
  fromBatch?: boolean;
  /** Let the batch own the exact dispatch and stop it before the first request. */
  onBatchReady?: (controller: AbortController, draftIds: readonly string[]) => boolean;
  /** Explicit concrete models, one candidate apiece. Omitted for normal runs. */
  parallelModelIds?: readonly string[];
  parallelContinueMode?: ContinueMode;
}

interface AiTaskState {
  retrievalProgress: RetrievalProgress | null;
  isSettingUp: boolean;
  isRunning: boolean;
  /** This run's results, in request order. Empty before the first run. */
  drafts: Draft[];
  /** Which draft the output pane shows and the insert actions act on. */
  activeDraftId: string | null;
  /** Run-level failure (context assembly, aborted setup) — see `Draft.error`
   *  for one draft failing on its own. */
  error: string | null;
  selection: string;
  selectionRange: SelectionRange | null;
  /**
   * Where the committed target came from.
   *   - `marker` — explicitly marked in the editor. Offsets are maintained by
   *     CodeMirror and can be trusted verbatim, including for in-place replace.
   *   - `commit`  — captured from a drag selection at the moment the author
   *     acted on it. Editor-origin ones carry offsets; preview-origin ones are
   *     rendered text with none, and still need locating before use.
   * Null when nothing is committed. Only the owning source may clear the slot,
   * so a marker being dropped can't wipe a selection the toolbar just made.
   */
  selectionSource: "marker" | "commit" | null;
  /** Buffer at the time of a committed selection; live editor markers track their own offsets. */
  selectionSourceText: string | null;
  /** Task the floating toolbar asked the panel to pre-select. Consumed + cleared by AiPanel. */
  requestedTask: TaskKind | null;
  /** Instruction to pre-fill alongside it — the toolbar's 自定义指令 box. */
  requestedInstruction: string | null;
  abortController: AbortController | null;
  /** Execution log for the current/last run — rounds, tool calls, outcome. */
  agentLog: AgentEvent[];
  /**
   * The disk workspace this run writes its plan and notes into.
   *
   * Kept in state (rather than staying a local of `runTask`) so the task panel
   * can read the plan back off disk while the run is still going. Per RUN, not
   * per session: an editor task is one job, unlike the assistant's conversation
   * — see agentStore.chatTaskWorkspace for the other half of that rule.
   */
  taskWorkspace: TaskWorkspaceHandle | null;
  /** Which lore entities/facets were injected (and why) for the current run. */
  loreReport: LoreActivationReport | null;
  /** Final per-layer allocation for the current run (see lib/context/budget). */
  contextAlloc: ContextAllocation | null;
  /**
   * The messages this run actually sent — what 查看完整提示 shows.
   *
   * The forecast bar says how the window *will* be divided; this is the only
   * place the author can read what the four layers resolved to, which is what
   * a refusal or an off-brief answer is usually explained by. Kept in memory
   * for the current run only: it is a debugging view of one request, not a
   * history, and a long context is megabytes.
   */
  lastMessages: StreamMessage[] | null;
  /**
   * The document this run's context was assembled from — null if none was
   * open. The current draft's text was generated for *this* file; if the
   * author has since switched to a different one, applying it there would
   * silently splice one document's output into another. Set once, from the
   * same focus snapshot as the run itself, and never touched afterwards.
   */
  sourceFilePath: string | null;
  /** Immutable rewrite target belonging to the result, independent of panel tabs/live selection. */
  outputEditTarget: OutputEditTarget | null;
  outputContinueTarget: OutputContinueTarget | null;
  /** The comparison's original buffer. Saved offsets are valid only against this text. */
  outputSourceText: string | null;
  adoptedDraftId: string | null;

  setSelection: (s: string, range?: SelectionRange | null, source?: "marker" | "commit") => void;
  /** Drop the committed target, but only if `source` is the one that set it. */
  clearSelectionFrom: (source: "marker" | "commit") => void;
  setRequestedTask: (kind: TaskKind | null, instruction?: string) => void;
  runTask: (
    kind: TaskKind,
    customInstruction?: string,
    continueLength?: number,
    extras?: TaskExtras,
    opts?: RunTaskOptions,
  ) => Promise<void>;
  abort: () => void;
  clearOutput: () => void;
  setActiveDraft: (id: string) => void;
  markDraftAdopted: (id: string) => void;
  appendAgentEvent: (event: AgentEvent) => void;
}

type CandidateDetails = Pick<AiTaskState, "loreReport" | "contextAlloc" | "lastMessages" | "retrievalProgress">;
const emptyCandidateDetails: CandidateDetails = {
  loreReport: null, contextAlloc: null, lastMessages: null, retrievalProgress: null,
};

interface ParallelCandidateRun {
  modelId: string;
  focus: WritingFocus;
  controller: AbortController;
  queryTerms(load: () => Promise<string[]>): Promise<string[]>;
}

/** Reserve the entry point during the awaits before a run publishes its controller. */
function guardTaskSetup(
  get: () => AiTaskState,
  set: (patch: Partial<AiTaskState>) => void,
  run: (release: () => void, ...args: Parameters<AiTaskState["runTask"]>) => Promise<void>,
): AiTaskState["runTask"] {
  let lease: symbol | undefined;
  return async (...args) => {
    if (lease || get().isSettingUp || get().isRunning) return;
    const ticket = Symbol();
    lease = ticket;
    set({ isSettingUp: true });
    const release = () => {
      if (lease !== ticket) return;
      lease = undefined;
      if (get().isSettingUp) set({ isSettingUp: false });
    };
    try {
      await run(release, ...args);
    } finally {
      release();
    }
  };
}

function comparisonLabels(models: Model[], providerNames: Map<string, string>): string[] {
  const labels = models.map((model) => model.name || model.modelId);
  const withProvider = models.map((model, index) => labels.indexOf(labels[index]) === labels.lastIndexOf(labels[index])
    ? labels[index]
    : `${labels[index]} · ${providerNames.get(model.providerId) ?? model.providerId}`);
  return withProvider.map((label, index) => withProvider.indexOf(label) === withProvider.lastIndexOf(label)
    ? label
    : `${label} · ${index + 1}`);
}

async function runWritingComparison(
  store: StoreApi<AiTaskState>,
  details: Map<string, CandidateDetails>,
  kind: TaskKind,
  customInstruction: string | undefined,
  continueLength: number | undefined,
  extras: TaskExtras | undefined,
  opts: RunTaskOptions & { parallelModelIds: readonly string[] },
): Promise<void> {
  const { getState: get, setState: set } = store;
  const projectPath = useProjectStore.getState().projectPath;
  if (!projectPath) { set({ error: i18n.t("ai.errors.noProject") }); return; }
  const task = findTask(kind);
  if (!task || opts.fromBatch || !supportsParallelWriting(task)) {
    set({ error: i18n.t("ai.panel.parallelUnavailable") });
    return;
  }

  const { models, providers } = useAiStore.getState();
  const ids = [...new Set(opts.parallelModelIds)];
  if (ids.length === 0) { set({ error: i18n.t("ai.errors.noModel") }); return; }
  if (ids.length > MAX_DRAFTS) {
    set({ error: i18n.t("ai.panel.parallelModelLimit", { count: MAX_DRAFTS }) });
    return;
  }
  const chosen: Model[] = [];
  for (const id of ids) {
    const model = models.find((item) => item.id === id && item.enabled && canAutoSelectAsChat(item));
    if (!model) { set({ error: i18n.t("ai.errors.modelNotFound") }); return; }
    const resolved = resolveConn(models, providers, id);
    if (!resolved.ok) { set({ error: resolved.error }); return; }
    chosen.push(model);
  }

  const focus = getWritingFocus();
  if (!focus.settled || !focus.filePath) { set({ error: i18n.t("ai.errors.focusNotReady") }); return; }
  const { selection, selectionRange, selectionSource, selectionSourceText } = get();
  const target = { selection, range: selectionRange ? { ...selectionRange } : null };
  const resolveSelectedRange = () => selectionSource === "marker"
    ? resolveEditRange(focus.text, selection, target.range, "marker")
    : resolveWritingComparisonRange(focus.text, selection, target.range, selectionSourceText);
  const outputEditTarget = task.target === "replace" ? target : null;
  let outputContinueTarget: OutputContinueTarget | null = null;
  if (task.continuation) {
    const mode = opts.parallelContinueMode ?? (
      extras?.appendAnchor === 0 ? "opening"
      : extras?.appendAnchor === focus.text.length ? "end"
      : selection ? "expand" : "end"
    );
    const range = mode === "expand" ? resolveSelectedRange() : null;
    const anchor = mode === "opening" ? 0 : mode === "end" ? focus.text.length : range?.to;
    if (anchor === undefined) { set({ error: i18n.t("ai.panel.parallelTargetUnavailable") }); return; }
    extras = { ...extras, appendAnchor: anchor };
    target.range = range ?? target.range;
    outputContinueTarget = { ...target, mode };
  } else {
    const range = resolveSelectedRange();
    if (!range) { set({ error: i18n.t("ai.panel.parallelTargetUnavailable") }); return; }
    target.range = range;
  }

  const names = comparisonLabels(chosen, new Map(providers.map((provider) => [provider.id, provider.name])));
  const drafts: Draft[] = chosen.map((model, index) => ({
    id: `${runSeq++}-${index}`,
    index: index + 1,
    text: "",
    usage: null,
    error: null,
    done: false,
    truncated: false,
    parallelModel: { id: model.id, name: names[index] },
    agentLog: [],
  }));
  const controller = new AbortController();
  details.clear();
  set({
    ...emptyCandidateDetails,
    drafts, activeDraftId: drafts[0].id, isSettingUp: false, isRunning: true, abortController: controller,
    error: null, agentLog: [], taskWorkspace: null, adoptedDraftId: null,
    sourceFilePath: focus.filePath, outputEditTarget, outputContinueTarget, outputSourceText: focus.text,
  });

  // The query expander is model-independent. Share that single request even
  // when candidates budget and assemble their own context.
  let expansion: Promise<string[]> | undefined;
  const queryTerms: ParallelCandidateRun["queryTerms"] = (load) => expansion ??= load();
  const current = () => get().abortController === controller;
  await Promise.all(drafts.map(async (candidate, index) => {
    const child = createStore<AiTaskState>()(createTaskState({ modelId: ids[index], focus, controller, queryTerms }));
    child.setState({ selection, selectionRange: target.range, selectionSource });
    const update = (state: AiTaskState, final = false, failure?: string) => {
      if (!current()) return;
      const draft = state.drafts[0];
      const error = failure ?? draft?.error ?? state.error;
      const snapshot = {
        retrievalProgress: final ? null : state.retrievalProgress,
        loreReport: state.loreReport, contextAlloc: state.contextAlloc, lastMessages: state.lastMessages,
      };
      details.set(candidate.id, snapshot);
      set((s) => ({
        ...(s.activeDraftId === candidate.id ? { ...snapshot, agentLog: state.agentLog } : {}),
        drafts: s.drafts.map((previous) => previous.id === candidate.id ? {
          ...candidate,
          text: draft?.text ?? "",
          usage: draft?.usage ?? null,
          error: error ?? (final
            ? !draft?.text.trim() ? i18n.t("ai.panel.parallelEmptyResult")
              : !draft.done ? i18n.t("ai.panel.parallelInterrupted") : null
            : null),
          done: final || !!draft?.done || !!error,
          truncated: draft?.truncated ?? false,
          agentLog: state.agentLog,
        } : previous),
      }));
    };
    const unsubscribe = child.subscribe((state) => update(state));
    try {
      await child.getState().runTask(kind, customInstruction, continueLength, extras);
      update(child.getState(), true);
    } catch (error) {
      update(child.getState(), true, String(error));
    } finally {
      unsubscribe();
    }
  }));

  if (!current()) return;
  const completed = get().drafts;
  const failure = completed.every((draft) => draft.error) ? completed[0]?.error ?? null : null;
  set({ isRunning: false, abortController: null, retrievalProgress: null, error: failure });
  notifyRunFinished(kind, failure);
}

/**
 * The OS ping for "this task is over" — `done` or `error` by outcome — sent
 * once the run has actually let go of the store. A clause batch drives this store once per clause and mutes
 * these for the duration, announcing the whole job itself (batchStore).
 */
function notifyRunFinished(kind: TaskKind, failure: string | null): void {
  const def = findTask(kind);
  const label = def ? taskLabel(def, i18n.language === "zh-CN", (k) => i18n.t(k)) : kind;
  notify(
    failure ? "error" : "done",
    i18n.t(failure ? "notify.failedTitle" : "notify.doneTitle"),
    failure
      ? i18n.t("notify.taskFailed", { task: label, error: failure })
      : i18n.t("notify.taskDone", { task: label }),
  );
}

const createTaskState = (
  parallel?: ParallelCandidateRun,
  comparisonDetails = new Map<string, CandidateDetails>(),
): StateCreator<AiTaskState> => (set, get, api) => ({
  retrievalProgress: null,
  isSettingUp: false,
  isRunning: false,
  drafts: [],
  activeDraftId: null,
  error: null,
  selection: "",
  selectionRange: null,
  selectionSource: null,
  selectionSourceText: null,
  requestedTask: null,
  requestedInstruction: null,
  abortController: null,
  agentLog: [],
  taskWorkspace: null,
  loreReport: null,
  contextAlloc: null,
  lastMessages: null,
  sourceFilePath: null,
  outputEditTarget: null,
  outputContinueTarget: null,
  outputSourceText: null,
  adoptedDraftId: null,

  setSelection: (s, range = null, source = "commit") => {
    const focus = s && source === "commit" ? getWritingFocus() : null;
    set({
      selection: s, selectionRange: range, selectionSource: s ? source : null,
      selectionSourceText: focus?.settled && focus.filePath ? focus.text : null,
    });
  },

  clearSelectionFrom: (source) =>
    set((state) =>
      state.selectionSource === source
        ? { selection: "", selectionRange: null, selectionSource: null, selectionSourceText: null }
        : state,
    ),
  setRequestedTask: (kind, instruction) =>
    set({ requestedTask: kind, requestedInstruction: kind ? instruction ?? null : null }),

  appendAgentEvent: (event) =>
    set((s) => ({ agentLog: appendAgentEventTo(s.agentLog, event) })),

  runTask: guardTaskSetup(get, set, async (releaseSetup, kind, customInstruction, continueLength, extras, opts) => {
    if (opts?.parallelModelIds !== undefined) {
      const run = runWritingComparison(api, comparisonDetails, kind, customInstruction, continueLength, extras, {
        ...opts, parallelModelIds: opts.parallelModelIds,
      });
      releaseSetup();
      return run;
    }
    parallel?.controller.signal.throwIfAborted();
    const { activeModelId, activePromptId, models, providers, prompts, subAgents, modelGroups } = useAiStore.getState();
    const { projectPath } = useProjectStore.getState();
    const { index: loreIndex, scope: loreScope } = useLoreStore.getState();

    if (!projectPath) { set({ error: i18n.t("ai.errors.noProject") }); return; }

    // 取材范围折进 extras 一次，而不是在下面三个 assembleContext 调用点各写一遍：
    // 漏掉任何一个，围栏就在那条路径上安静地失效（而失效是看不见的——上下文里只是
    // 多了几条别的设定）。
    extras = { ...extras, loreScope };

    const resolved = resolveConn(models, providers, parallel?.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
    if (!resolved.ok) { set({ error: resolved.error }); return; }
    const { model, provider } = resolved;

    // Everything below reads the task's *definition* rather than testing its id,
    // so a profile can offer any number of tasks. An id the active profile
    // doesn't define is a real case (persisted panel state surviving a profile
    // switch), not a defensive branch.
    const task = findTask(kind);
    if (!task) { set({ error: i18n.t("ai.errors.taskNotFound", { task: kind }) }); return; }

    // Having tools *is* what makes a run agentic — see presetForTools. Resolved
    // here rather than at the branch below because the system prompt depends on
    // it, and the context budget measures that prompt.
    const preset = presetForTools(task.tools);
    const isAgentic = preset !== null;
    // Keep read tools and their delegates, with independent lazy workspaces.
    // Comparison candidates have no approval channel, so omit optional tools
    // whose registry access can write (for example file translation / ASR).
    const comparisonWorkspace = parallel && preset ? createTaskWorkspace(projectPath, model.id) : undefined;
    const comparisonRoute = parallel && preset ? routeTools(preset, subAgents, comparisonWorkspace, models, { providers, modelGroups }) : null;
    if (comparisonRoute) comparisonRoute.tools = comparisonRoute.tools.filter(isParallelSafeTool);
    // What this run's tool schemas will cost. Not part of `fixedChars` below:
    // that is a char count converted with the manuscript's own charsPerToken,
    // and the schemas are English JSON on a different ratio entirely — see
    // ContextBudgetInput.toolSchemaTokens.
    const toolSchemaTokens = comparisonRoute ? (() => {
      const { resident, searchable } = partitionByGroup(comparisonRoute.tools, preset?.residentGroups);
      return toolTokensOf(resident, searchable, comparisonRoute.searchReadsPages);
    })() : plannedToolTokens(
      preset, useAiStore.getState().subAgents, models, { mcp: preset === AGENT_ASSIST_PRESET && opts?.fromBatch !== true, providers, modelGroups },
    );

    // System prompt: user-selected prompt (scene === "system"), else default
    const prompt = prompts.find((p) => p.id === activePromptId);
    const basePrompt = prompt?.content ?? profileSystemPrompt();
    // The tool briefing belongs in the SYSTEM layer for the same reason the
    // chat's does (see agentStore): it is a standing fact about this run, not a
    // step of the task. Empty for every tier that needs none — see
    // toolBriefingFor for which and why.
    const briefing = toolBriefingFor(
      task.tools,
      promptParams(i18n.language === "zh-CN", task.packId),
    );
    // Single-shot run: the clock closes the system layer (lib/context/clock).
    const systemPrompt = withCurrentTime(briefing ? `${basePrompt}\n\n${briefing}` : basePrompt);

    // Snapshot the writing focus and the committed selection together, here —
    // before the keyring read below and every other await further down (memory
    // load, book-context build) gives the author a window to switch files or
    // change the selection mid-setup. Use nothing else for the rest of the
    // run: file identity, text, and selection all come from this one atomic
    // read, never re-fetched via get(). (Lazy import — avoids a store cycle.)
    const focus = parallel?.focus ?? getWritingFocus();
    const documentText = focus.text;
    const activeFilePath = focus.filePath;
    const documentFile = activeFilePath ? projectRelativePath(projectPath, activeFilePath) ?? undefined : undefined;
    const selection = get().selection;
    const selectionRange = get().selectionRange;
    const outputEditTarget = task.target === "replace"
      ? { selection, range: selectionRange ? { ...selectionRange } : null }
      : null;
    if (!focus.settled) { set({ error: i18n.t("ai.errors.focusNotReady") }); return; }

    // Story memory for the focused document (前情提要 layer). Read from disk so
    // manual edits to the memory file are picked up; null when none exists.
    //
    // Skipped entirely when the profile's documents don't use rolling memory —
    // a null here is what makes every downstream layer (the budget's hasMemory,
    // assembleContext's 前情提要) drop out on its own.
    const docs = docModel();
    const memory = docs.memory && activeFilePath
      ? await loadMemory(projectPath, activeFilePath)
      : null;
    parallel?.controller.signal.throwIfAborted();

    // ── Instruction ─────────────────────────────────────────────────────────
    // A user prompt template whose `scene` matches the task id replaces the
    // built-in text — for **every** task, freeform included. A domain task's
    // prompt (生成遭遇, 随机表) is exactly the thing an experienced author wants
    // to tune, and it used to be the one kind that couldn't be: freeform tasks
    // skipped the lookup entirely.
    //
    // What "replaces" means still depends on the task: a freeform task's text is
    // a *prefix* that the author's own ask follows, which is how Agent mode gets
    // its briefing without losing the request. So an override swaps the briefing,
    // not the request.
    const scenePrompt = prompts.find((p) => p.scene === task.id);
    const builtIn = scenePrompt?.content
      ?? (task.instructionKey
        // `length` is only consumed by the continuation prompt; the profile's
        // terms/section labels serve any template mentioning 【{{knowledge}}】
        // or {{doc}}. Unused params are harmless.
        ? i18n.t(task.instructionKey, {
            length: continueLength ?? 500,
            ...promptParams(i18n.language === "zh-CN", task.packId),
          })
        : "");
    let instruction: string;
    if (task.freeform) {
      const ask = customInstruction ?? "";
      instruction = builtIn ? `${builtIn}\n\n${ask}` : ask;
    } else {
      instruction = builtIn;
    }
    // Each roster goes with the tool it serves — matched on the preset's
    // declared capability, never on the tool tier and never on the task id.
    //
    // This used to read `task.tools === "full"`, which was the same thing while
    // `full` was the only tier carrying either tool. It stopped being the same
    // thing the moment a narrower tier appeared: `write` has read_workflow and
    // no export_docx, so a tier test would have sent it a list of Word formats
    // it cannot use and withheld the workflow roster its read_workflow exists
    // to serve.
    if (preset?.tools.includes("read_workflow")) {
      const workflowSection = await workflowBriefingSection(projectPath);
      if (workflowSection) instruction += `\n\n${workflowSection}`;
    }
    // Without this roster the model knows export_docx exists but not which
    // formats it may name — so it would either always take the default or guess
    // an id and eat an error.
    if (preset?.tools.includes("export_docx")) {
      const docxFormats = currentFormats();
      const docxSection = docxBriefingSection(docxFormats.presets, docxFormats.defaultId);
      if (docxSection) instruction += `\n\n${docxSection}`;
    }
    // 作者意图进匹配靶，折进 extras 一次，同上面的 loreScope。
    //
    // 在此之前，面板任务的取材靶子只有「选中文本 + 锚点前 500 字」——作者在指令框
    // 打的字、填的大纲、写的附加要求，一个字都不参与知识库匹配（`extraMatchText`
    // 全仓只有 agentStore 传）。于是「写沈舟的潜入场景」这句话既召不来〈沈舟〉，也激活
    // 不了她那条 keys 里写着「潜入」的特征，而作者看到的只是一个空的【知识库】块。
    //
    // **只收作者亲手打的字**，绝不传拼好的 `instruction`。后者里有两样东西必须挡在
    // 靶子外：内置模板（应用自己的字，它命中的条目是每次运行都稳定复现的噪声），以及
    // `tools: "full"` 任务尾部挂的工作流卡清单 + docx 格式清单——那两份清单里全是
    // 名词短语，跟条目名撞车只是时间问题，撞上之后的样子是「某个条目莫名其妙每次都进」。
    //
    // customInstruction 只在 freeform 任务里算数，理由同上面 `instruction` 的分支：
    // 非 freeform 任务根本不会把它发给模型，那它也就不该左右取材。
    // 见 docs/feature/lore/lore-retrieval-plan.md §3
    const authorIntent = [
      task.freeform ? customInstruction : null,
      extras?.outline,
      extras?.requirement,
      extras?.additionalKnowledge,
    ]
      .map((s) => s?.trim())
      .filter(Boolean)
      .join("\n");
    // 空串不覆盖调用方自己传的值——面板不传，但 runTask 是公开入口。
    if (authorIntent) extras = { ...extras, extraMatchText: authorIntent };

    // An empty document has no 【近期内容】 for the model to continue, so the last
    // prose in the prompt is whatever bridge got injected — and "continue from
    // where the text ends" then means "continue the previous chapter". Nothing in
    // the prompt otherwise says a new one is starting.
    if (task.continuation && documentText.trim() === "") {
      instruction += `\n\n${i18n.t("ai.instructions.continueNewChapter", promptParams(i18n.language === "zh-CN", task.packId))}`;
    }

    // ── Context budget ──────────────────────────────────────────────────────
    // Divide the model's window between the layers we can size: lore (the
    // author's explicit setting) and the two recap layers (whatever is left).
    // Must be planned *before* the book context is built — that build spends its
    // own budget. See lib/context/budget.ts.
    const { loreBudgetTokens, contextUtilization } = useAppStore.getState();
    const isContinue = !!task.continuation;
    // A continuation only gets the preceding documents when this project's
    // documents actually have a "preceding" — see DocModel.priorContext.
    const useBookContext = isContinue && docs.priorContext;
    // Where this request is anchored in the document — both the book-context
    // build and the recent-window budget measure backwards from here.
    //
    // The range is verified against the live text before it is trusted, the same
    // way assembleContext does: an offset only means something in the document it
    // was recorded in, and an anchor pointing past the end of *this* one makes
    // the book-context bridge decide "we're deep into the chapter" for a file the
    // author just opened. Anything that doesn't check out falls back to the end
    // of the document, which is where a continuation belongs anyway.
    const anchorRange = selectionRange;
    const anchorValid =
      !!anchorRange &&
      anchorRange.to <= documentText.length &&
      documentText.slice(anchorRange.from, anchorRange.to) === selection;
    // Continue resolves through the shared anchor instead, so the budget window
    // and the book-context bridge measure from the very offset assembleContext
    // will slice from — and that the panel has already named for the author.
    const anchorOffset = isContinue
      ? extras?.appendAnchor ?? resolveAppendAnchor(documentText, selection, anchorRange)
      : anchorValid ? anchorRange!.to : documentText.length;
    // Same resolution the request itself will use (lib/ai/conn) — a planner
    // that assumed a different ceiling than the wire sent is how a "context
    // budget" stops describing what actually happened.
    const limits = plannedLimits({ model, provider });
    const messageBudget = Math.max(1, effectiveInputCeiling(limits.contextSize, contextUtilization, toolSchemaTokens) - toolSchemaTokens);
    const workspaceInstructions = workspaceInstructionsForBudget(await loadWorkspaceInstructions(projectPath), messageBudget);
    parallel?.controller.signal.throwIfAborted();
    const retrievalPrefs = semanticPrefs(projectPath);
    const retrievalLimit = documentFile ? documentWindowLimit(retrievalPrefs) : undefined;
    const plan = planContextBudget({
      contextSize: limits.contextSize,
      maxOutputTokens: limits.maxOutput,
      utilization: contextUtilization,
      loreBudgetTokens,
      toolSchemaTokens,
      fixedChars: fixedContextChars({
        systemPromptChars: withWorkspaceInstructions(systemPrompt, workspaceInstructions).length,
        taskInstructionChars: instruction.length,
        // Continue never sends the selection as its own 【选中内容】 block (see
        // assembleContext's append mode) — it is an anchor, and its characters
        // reach the model only as part of 【近期内容】, which is a *plannable*
        // layer with its own budget. Billing them here as a fixed cost too
        // charges the same text twice and shrinks every other layer for it.
        selectionChars: isContinue ? 0 : selection.length,
        outlineChars: extras?.outline?.length,
        knowledgeChars: extras?.additionalKnowledge?.length,
        prevChapterTailChars: useBookContext ? BOOK_PREV_TAIL_CHARS : 0,
      }),
      // Undefined for continue/custom (no picker) → the planner grows the
      // verbatim window with the model. Polish/rewrite/summary pass the author's
      // explicit 「参考上下文范围」 choice, which is honored as-is.
      recentWindowChars: extras?.contextChars,
      recentWindowLimitChars: retrievalLimit,
      recapLimitChars: retrievalLimit !== undefined ? DOCUMENT_RECAP_CHARS : undefined,
      availableRecentChars: Math.max(0, anchorOffset),
      hasMemory: !!memory && memory.segments.length > 0,
      includeBookContext: useBookContext,
      replyChars: isContinue ? continueLength : undefined,
      // Measured from this manuscript, so a Chinese and an English project each
      // get budgets their own tokenizer cost agrees with.
      charsPerToken: measureCharsPerToken(documentText),
    });

    // Book-level continuation memory: recap of prior chapters + the previous
    // chapter's ending, resolved from the outline order (.ai-writer/outline.json).
    // Only for "continue" — this is what lets a freshly-started chapter know what
    // happened in the chapters before it.
    let bookExtras: Partial<TaskExtras> = {};
    let bookUsedChars = 0;
    if (useBookContext && activeFilePath) {
      try {
        const { fileTree } = useProjectStore.getState();
        const bookContext = await buildBookContext(
          projectPath, fileTree, activeFilePath, anchorOffset, plan.bookPriorChars,
          extras?.bridgeChapter,
        );
        if (bookContext) {
          bookExtras = { bookContext };
          bookUsedChars = bookContext.priorSummary.length;
        }
      } catch {
        // best-effort — continuation still works without book context
      }
    }
    parallel?.controller.signal.throwIfAborted();
    // Whatever 【全书前情】 didn't spend goes to 【前情提要】.
    const memoryBudgetChars = reflowMemoryBudget(plan, bookUsedChars);

    // How many independent completions to produce. Assembled context is shared,
    // so this only multiplies the sampling, not the context work.
    const draftCount = parallel ? 1 : draftCountFor(task, useAppStore.getState().draftCount);
    const drafts: Draft[] = Array.from({ length: draftCount }, (_, i) => ({
      id: `${runSeq++}-${i}`,
      index: i + 1,
      text: "",
      usage: null,
      error: null,
      done: false,
      truncated: false,
    }));

    const controller = parallel?.controller ?? new AbortController();
    if (opts?.fromBatch && opts.onBatchReady && !opts.onBatchReady(controller, drafts.map(({ id }) => id))) return;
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
    extras = { ...extras, documentFile,
      semantic: { projectPath, models, providers, modelGroups, signal: controller.signal, prefs: retrievalPrefs,
        onProgress: (retrievalProgress) => {
          if (get().abortController === controller && !controller.signal.aborted) set({ retrievalProgress });
        } } };
    comparisonDetails.clear();
    set({
      retrievalProgress: null, isSettingUp: false, isRunning: true, drafts, activeDraftId: drafts[0].id,
      // Cleared with the log it belongs to: until this run creates its own
      // workspace a few lines down, the previous run's plan is not this run's.
      error: null, agentLog: [], taskWorkspace: null, loreReport: null, lastMessages: null,
      sourceFilePath: activeFilePath, outputEditTarget, outputContinueTarget: null, outputSourceText: null, adoptedDraftId: null,
      contextAlloc: {
        loreChars: plan.loreChars,
        memoryChars: memoryBudgetChars,
        // Realized, not planned — its unspent share is already inside memoryChars.
        bookPriorChars: bookUsedChars,
        recentWindowChars: plan.recentWindowChars,
        charsPerToken: plan.charsPerToken,
        dynamic: plan.dynamic,
      },
      abortController: controller,
    });
    releaseSetup();

    // 查询扩展：把作者这句话扩成知识库自己的词，并进同一个靶子。
    //
    // 上面那一步让「写沈舟的潜入场景」能召来〈沈舟〉、能激活「潜入」；这一步补的是
    // 「青铜罗盘」——那只罗盘这场戏要用，但正文里还没有它，因为写它就是这次的活儿。
    // 扩展词走的仍是 substring 匹配，所以注入报告照旧说得出「由「青铜罗盘」命中」。
    //
    // 三条防线，缺一条它就会从「锦上添花」变成「首字延迟涨了、还偶尔整次失败」：
    // 没绑模型就整段不跑（默认如此）、意图为空就不跑、超时和任何错误都退回上一行
    // 的行为。见 docs/feature/lore/lore-retrieval-plan.md §5.3
    const loadQueryTerms = async () => {
      const conn = await resolveSubAgentConn(
        "retrieval", models, providers, subAgents, loadApiKey, modelGroups,
      );
      controller.signal.throwIfAborted();
      return "error" in conn ? [] : expandAuthorIntent({
        intent: authorIntent, loreIndex, scope: loreScope, conn, signal: controller.signal,
      });
    };

    const loreBudgetChars = plan.loreChars;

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

    // Only a task that can browse the project needs to know which file it is
    // looking at; for a toolless one the block is dead weight. Project-relative:
    // shorter than the absolute path, and the tools rebase one on the project
    // root (lib/paths → resolveWorkspacePath) rather than refusing it.
    const currentFilePath = isAgentic && activeFilePath
      ? projectRelativePath(projectPath, activeFilePath) ?? undefined
      : undefined;
    get().appendAgentEvent({
      kind: "run-start",
      task: kind,
      modelName: model.name || model.modelId,
      agentic: isAgentic,
      at: Date.now(),
    });

    try {
      if (authorIntent && subAgents.retrieval?.enabled && subAgents.retrieval.modelId) {
        const terms = await (parallel ? parallel.queryTerms(loadQueryTerms) : loadQueryTerms());
        if (terms.length > 0) extras = { ...extras, extraMatchText: `${authorIntent}\n${terms.join(" ")}` };
      }
      controller.signal.throwIfAborted();
      const apiKey = await loadApiKey(provider.id) ?? "";
      controller.signal.throwIfAborted();
      const aiConn = { ...resolved, apiKey };
      const conn = connOptions(aiConn);

      if (activeFilePath && documentFile && (isContinue || outputEditTarget) && loreBudgetChars > 0
        && Object.values(loreIndex).some((entries) => entries?.some((e) => e.stateGroups?.length))) {
        const range = outputEditTarget && resolveEditRange(documentText, selection, selectionRange, "commit");
        // A preview selection can have no reliable source position. Never use
        // the document ending as the rewrite's scene state in that case.
        if (isContinue || range) {
          const at = isContinue ? anchorOffset : range!.from;
          const bridge = extras && "stateBridgeChapter" in extras ? extras.stateBridgeChapter : extras?.bridgeChapter;
          const accepted = await acceptedWritingPrefix(projectPath, useProjectStore.getState().fileTree,
            activeFilePath, documentText.slice(0, at), docs.priorContext ? bridge : null,
            (path) => panelDocumentOf(useComposerStore.getState(), path), controller.signal);
          const pins = resolveLorePins(extras?.manualLorePaths ?? [], Object.values(loreIndex).flat());
          const state = await prepareStateGroups({
            projectPath, timeline: `document:${documentFile}`, acceptedText: accepted.text,
            instruction: authorIntent, rewriteText: range ? selection : undefined,
            followingText: range ? documentText.slice(range.to, range.to + plan.recentWindowChars) : undefined,
            loreIndex, scope: loreScope, explicitDirs: Array.from(pins.values(), (pin) => pin.entity.dirPath),
            conn: aiConn, signal: controller.signal, maxChars: loreBudgetChars,
            persistAcceptedState: !parallel,
            isCurrent: () => {
              if (parallel) return !controller.signal.aborted && useProjectStore.getState().projectPath === projectPath;
              const current = getWritingFocus();
              return current.settled && current.filePath === activeFilePath && current.text === documentText
                && useProjectStore.getState().projectPath === projectPath && get().abortController === controller;
            },
          });
          extras = { ...extras, stateGroups: { ...state, degraded: state.degraded || accepted.incomplete } };
        }
      }
      controller.signal.throwIfAborted();

      if (isAgentic) {
        // ── Agentic mode: AI reads (and, in agent mode, writes) via tools ──
        // Continue is append-mode: any selection is an anchor to write *after*,
        // never an edit target — so no 【选中内容】 block is sent. Agent mode
        // keeps the selection as context for the user's instruction.
        const bundle = await assembleContext(
          systemPrompt,
          loreIndex,
          documentText,
          selection,
          instruction,
          isContinue
            ? { ...extras, ...bookExtras, appendMode: true, contextChars: plan.recentWindowChars, currentFilePath, packId: task.packId }
            : { ...extras, contextChars: plan.recentWindowChars, currentFilePath, packId: task.packId },
          selectionRange,
          memory,
          loreBudgetChars,
          memoryBudgetChars,
        );
        // Guarded like the catch/finally below: assembleContext's per-facet
        // disk reads can resolve after the author has already aborted and
        // re-run, and an unguarded set() here would overwrite the new run's
        // lore report with the aborted one's.
        const agentMessages = bundleToMessages(bundle);
        const turnContextParts = await prepareTurnFacetImages(bundle.facetImages, {
          history: agentMessages, conn,
          messageCeiling: plan.messageCeilingTokens || ASSUMED_INPUT_CEILING_TOKENS,
          workspaceInstructions, signal: controller.signal, report: bundle.loreReport,
        });
        controller.signal.throwIfAborted();
        if (get().abortController === controller) {
          recoveryContext = recoveryRequest(agentMessages);
          set({ loreReport: bundle.loreReport, lastMessages: withTurnContextParts(agentMessages, turnContextParts) });
        }

        // Hoisted out of toolContext: the round-cap card and the paused
        // handler below both need to ask it whether anything was written.
        const workspace = comparisonWorkspace ?? createTaskWorkspace(projectPath, model.id);
        if (!parallel) set({ taskWorkspace: workspace });
        const subAgents = useAiStore.getState().subAgents;
        // ask_author needs someone watching the panel: the full-tool Agent
        // mode outside a batch run. A batch covers the panel with its modal,
        // so a question card there would block the sweep unseen — same rule
        // as onRoundLimit below.
        const inBatch = opts?.fromBatch === true;
        const canAsk = preset === AGENT_ASSIST_PRESET && !inBatch;
        // commands: the same variable on purpose — a run that can show the
        // question card is exactly a run that can show a command's card.
        const routed = comparisonRoute ?? routeTools(preset!, subAgents, workspace, models, { askAuthor: canAsk, commands: canAsk, mcp: canAsk, googleSlides: canAsk, providers, modelGroups });
        const effectivePreset = {
          ...preset!,
          tools: routed.tools,
          serverTools: routed.serverTools,
        };

        const { inputTokens, outputTokens, cachedTokens, reportedCost, modelGroupCost, outcome } = await runAgent({
          accounting: { projectPath, model, task: kind },
          collectUsageSettlement,
          ...conn,
          // The **message** ceiling: the tool schemas' share is already out of
          // it, and what the runtime trims is messages. 0 on a static plan
          // (model declared no context size), and a 0 ceiling disables history
          // trimming entirely — hence the fallback.
          inputCeilingTokens: plan.messageCeilingTokens || ASSUMED_INPUT_CEILING_TOKENS,
          // Non-null on this branch — isAgentic is exactly `preset !== null`.
          preset: effectivePreset,
          workspaceInstructions,
          messages: agentMessages,
          turnContextParts,
          onFirstTurnContextProjection: turnContextParts?.length ? (included, wire) => {
            if (get().abortController !== controller) return;
            const facetImages = projectedFacetImageReport(bundle.loreReport.facetImages, turnContextParts, included);
            set({ loreReport: { ...bundle.loreReport, facetImages }, lastMessages: wire });
          } : undefined,
          toolContext: {
            projectPath,
            loreIndex,
            loreScope,
            writingFileSnapshot: parallel && activeFilePath ? { path: activeFilePath, text: documentText } : undefined,
            organize: loreOrganizer(),
            multimodal: canSeeImages(model),
            appState: toolAppState,
            // 同 agentStore：读图的是谁，只在 routeTools 判一次。
            visionDelegate: routed.visionDelegate,
            searchReadsPages: routed.searchReadsPages,
            // Write-auto tools call these after touching disk so the panels
            // reflect agent edits immediately (no-ops for read-only presets).
            // Awaited, and returns the fresh index, so the run's own snapshot
            // can resolve an entity the run itself just created — see
            // writeTools.syncLore.
            onLoreChanged: async (changed) => {
              const lore = useLoreStore.getState();
              if (Array.isArray(changed)) await lore.refreshEntities(projectPath, changed);
              else if (changed) await lore.refreshEntity(projectPath, changed);
              else {
                await lore.scanProject(projectPath);
                lore.markMutated();
              }
              return useLoreStore.getState().index;
            },
            onMemoryChanged: () => {
              void useMemoryStore.getState().loadForActiveFile();
            },
            // L2 approvals: the AiPanel card resolves these (agent mode only —
            // continue's preset has no propose_edit). Scoped to this run's own
            // controller so an unrelated chat turn ending doesn't drain them.
            // No turnId: the panel has no transcript to attach a picture to.
            // 本次都批准 is keyed to the controller here, not to a conversation:
            // a panel task is one job start to finish, so the grant dies with
            // the run (agentStore.rejectAll clears it on every exit path).
            requestApproval: parallel ? undefined : (p, onApplyProgress) =>
              useAgentStore.getState().requestApproval(p, controller, {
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
            // Disk workspace for the scratchpad tools. Per-run here (a panel
            // task is one job, start to finish) rather than per-session as in
            // chat. Lazy: nothing is written unless the model actually files a
            // plan or a note, so short tasks leave no directory behind.
            taskWorkspace: workspace,
            resolveSubAgent: (k) => {
              const { models, providers, subAgents: subs } = useAiStore.getState();
              return resolveSubAgentConn(k, models, providers, subs, loadApiKey, modelGroups);
            },
          },
          signal: controller.signal,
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
                roundsUsed, preset!.maxRounds, controller,
                // Offer 存盘暂停 only once there is something on disk to resume
                // from — pausing discards the wire history and keeps only what
                // the model wrote down.
                !!workspace.taskId,
              );
          },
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
        });
        // The run is over; whatever the throttle still holds is the final text.
        stream.flush();

        // The author chose 存盘暂停 at the round cap. The wire history is
        // discarded, so what survives is whatever the model wrote to disk —
        // mark it paused there and let the execution log explain the ending.
        // Without this the run would just stop with no draft and no reason.
        if (outcome === "paused" && workspace.taskId) {
          await markTaskPaused(projectPath, workspace.taskId);
          const rel = activeFilePath ? projectRelativePath(projectPath, activeFilePath) : null;
          if (rel) {
            await recordSourceRef(
              projectPath, workspace.taskId,
              rel,
              hashText(focus.text),
            );
          }
        }
        const cost = modelGroupCost ?? costFor(model, inputTokens, outputTokens, cachedTokens, reportedCost);
        recoveryDone.set(drafts[0].id, outcome !== "paused" && !controller.signal.aborted);
        if (outcome === "truncated") recoveryTruncated.add(drafts[0].id);
        patchDraft(set, drafts[0].id, {
          usage: { inputTokens, outputTokens, cost }, done: true,
          ...(parallel && outcome === "truncated" ? { truncated: true } : {}),
        });
        if (get().abortController === controller) {
          get().appendAgentEvent({ kind: "run-done", inputTokens, outputTokens, at: Date.now() });
        }
      } else {
        // ── Simple streaming: polish / rewrite / summary / custom / Gemini ─
        const bundle = await assembleContext(
          withWorkspaceInstructions(systemPrompt, workspaceInstructions),
          loreIndex,
          documentText,
          selection,
          instruction,
          { ...extras, ...bookExtras, appendMode: isContinue, contextChars: plan.recentWindowChars, packId: task.packId },
          selectionRange,
          memory,
          loreBudgetChars,
          memoryBudgetChars,
        );
        const messages = bundleToMessages(bundle);
        const turnContextParts = await prepareTurnFacetImages(bundle.facetImages, {
          history: messages, conn,
          messageCeiling: plan.messageCeilingTokens || ASSUMED_INPUT_CEILING_TOKENS,
          signal: controller.signal, report: bundle.loreReport,
        });
        controller.signal.throwIfAborted();
        const wireMessages = withTurnContextParts(messages, turnContextParts);
        if (get().abortController === controller) {
          recoveryContext = recoveryRequest(messages);
          set({ loreReport: bundle.loreReport, lastMessages: wireMessages });
        }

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
              onModelGroupCost: resolved.modelGroup ? (amount) => { groupCost += amount; } : undefined,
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
                  const cost = resolved.modelGroup ? groupCost : costFor(model, inputTokens, outputTokens, cachedTokens ?? 0, reportedCost);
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
              if (resolved.modelGroup) {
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
    } catch (e) {
      // Whatever streamed before the failure is still the author's to read.
      stream.flush();
      // Only surface errors while this task is still the current one — after
      // abort() + a quick re-run, this stale rejection must not clobber the
      // new task's state.
      if ((e as Error).name !== "AbortError" && !controller.signal.aborted && get().abortController === controller) {
        set({ error: String(e) });
        get().appendAgentEvent({ kind: "run-error", message: String(e), at: Date.now() });
        // Remember a safety refusal against this model — the picker surfaces it
        // so "switch models" is an informed choice next time.
        if (!resolved.modelGroup) recordRunOutcome(model.id, String(e));
      }
    } finally {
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
      if (!parallel && !resolved.modelGroup && !controller.signal.aborted && !get().error) recordRunOutcome(model.id, null);
      // Drain this run's own approvals — a dangling Promise here would wedge
      // the next run's tool executor, but an unrelated chat turn's pending
      // card must not be touched.
      if (!parallel) useAgentStore.getState().rejectAll("task ended", controller);
      // Same guard: abort() already cleared state, and a newer task may own it now.
      if (get().abortController === controller) {
        set({ isRunning: false, abortController: null, retrievalProgress: null });
        if (!parallel) notifyRunFinished(kind, get().error);
      }
    }
  }),

  abort: () => {
    const controller = get().abortController;
    if (!controller) return;
    controller.abort();
    if (get().drafts.some((draft) => draft.parallelModel)) {
      set((s) => ({
        isRunning: false, abortController: null, retrievalProgress: null,
        drafts: s.drafts.map((draft) => draft.done ? draft : { ...draft, done: true, stopped: true }),
      }));
      return;
    }
    // Unblock a loop waiting on an approval card so the abort takes effect.
    useAgentStore.getState().rejectAll("aborted by user", controller);
    set({ isRunning: false, abortController: null, retrievalProgress: null });
  },

  clearOutput: () => {
    if (get().isRunning && get().drafts.some((draft) => draft.parallelModel)) return;
    comparisonDetails.clear();
    set({
      drafts: [], activeDraftId: null, error: null, agentLog: [], taskWorkspace: null,
      loreReport: null, lastMessages: null, sourceFilePath: null, outputEditTarget: null,
      outputContinueTarget: null, outputSourceText: null, adoptedDraftId: null,
    });
  },

  setActiveDraft: (id) => {
    const { drafts, isRunning } = get();
    const draft = drafts.find((item) => item.id === id);
    if (!draft) return;
    const details = comparisonDetails.get(id) ?? emptyCandidateDetails;
    set({
      ...(draft.parallelModel ? {
        ...details,
        retrievalProgress: isRunning ? details.retrievalProgress : null,
        agentLog: draft.agentLog ?? [],
      } : {}),
      activeDraftId: id,
    });
  },
  markDraftAdopted: (id) => set((s) => {
    if (s.adoptedDraftId) return s;
    const candidate = s.drafts.find((draft) => draft.id === id);
    return candidate?.parallelModel && candidate.done && !candidate.error && !candidate.stopped && candidate.text.trim()
      ? { adoptedDraftId: id } : s;
  }),
});

export const useAiTaskStore = create<AiTaskState>()(createTaskState());

/**
 * A committed selection belongs to the document it was made in.
 *
 * Nothing else drops it — not a run, not a file switch — so opening another
 * chapter used to leave the previous chapter's passage as the live edit target:
 * the panel kept showing its selection card, polish/rewrite would run against
 * text that isn't in the open file (and, failing to locate it, append the result
 * to the end of the *new* chapter), and runTask's anchor pointed at an offset in
 * a document that is no longer loaded. Clearing on switch is the one place that
 * fixes all of those at once.
 */
useProjectStore.subscribe((state, prev) => {
  if (state.projectPath !== prev.projectPath && useAiTaskStore.getState().drafts.some((draft) => draft.parallelModel)) {
    useAiTaskStore.getState().abort();
    useAiTaskStore.getState().clearOutput();
  }
  if (state.activeFilePath === prev.activeFilePath) return;
  const { selection, selectionRange, selectionSourceText } = useAiTaskStore.getState();
  if (selection || selectionRange || selectionSourceText !== null) {
    useAiTaskStore.setState({ selection: "", selectionRange: null, selectionSource: null, selectionSourceText: null });
  }
});

