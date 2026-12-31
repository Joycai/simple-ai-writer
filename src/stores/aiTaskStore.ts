import type { RetrievalProgress } from "../lib/context/semanticLore";
import { create, type StateCreator } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import i18n from "../i18n";
import {
  assembleContext,
  bundleToMessages,
  resolveEditRange,
  resolveWritingComparisonRange,
  type TaskExtras,
} from "../lib/context/rag";
import { prepareTurnFacetImages } from "../lib/context/prepareTurnFacetImages";
import { projectedFacetImageReport } from "../lib/context/facetImages";
import { withTurnContextParts } from "../lib/context/turnContextParts";
import { findTask } from "../lib/profile/active";
import { taskLabel } from "../lib/profile";
import { notify } from "../lib/notify";
import { AGENT_ASSIST_PRESET } from "../lib/agent/presets";
import { withWorkspaceInstructions } from "../lib/context/workspaceInstructions";
import { runAgent } from "../lib/agent/runtime";
import { ASSUMED_INPUT_CEILING_TOKENS, type ContextAllocation } from "../lib/context/budget";
import { hashText, projectRelativePath } from "../lib/context/memory";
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
import { draftCountFor, MAX_DRAFTS, supportsParallelWriting, type Draft } from "../lib/ai/drafts";
import { canAutoSelectAsChat, canSeeImages, costFor, type Model } from "../lib/ai/configDb";
import { connOptions, resolveConn } from "../lib/ai/conn";
import { useAppStore } from "./appStore";
import { runLoreRefresh } from "./loreStore";
import { loreOrganizer, useProjectStore } from "./projectStore";
import { loadApiKey } from "../lib/keyStore";
import { recordRunOutcome } from "../lib/ai/modelHealth";
import { appendAgentEventTo, type AgentEvent, type ToolStep } from "../lib/agent/events";
import {
  createTaskWorkspace,
  markTaskPaused,
  recordSourceRef,
  type TaskWorkspaceHandle,
} from "../lib/agent/taskWorkspace";
import { routeTools } from "../lib/agent/routing";
import { resolveSubAgentConn } from "../lib/agent/subagentModel";
import { expandAuthorIntent } from "../lib/context/expand";
import { getWritingFocus } from "./openDocument";
import { patchDraft, taskOutput } from "./aiTask/output";
import { taskCards } from "./aiTask/cards";
import { type ParallelCandidateRun, prepareTask } from "./aiTask/context";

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

export interface AiTaskState {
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
    const prepared = await prepareTask(get, set, parallel, kind, customInstruction, continueLength, extras, opts);
    if (!prepared?.inProject()) return;
    parallel?.controller.signal.throwIfAborted();
    const {
      projectPath, inProject, loreIndex, loreScope, models, providers, subAgents, modelGroups, resolved, model, provider,
      task, preset, isAgentic, comparisonWorkspace, comparisonRoute, systemPrompt,
      focus, documentText, activeFilePath, documentFile, selection, selectionRange, outputEditTarget,
      docs, memory, instruction, authorIntent, isContinue, anchorOffset, workspaceInstructions,
      plan, retrievalPrefs, memoryBudgetChars, bookExtras, bookUsedChars,
    } = prepared;
    extras = prepared.extras;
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
    const current = () => inProject() && get().abortController === controller && !controller.signal.aborted;
    if (opts?.fromBatch && opts.onBatchReady && !opts.onBatchReady(controller, drafts.map(({ id }) => id))) return;
    const output = taskOutput(set, get, controller, drafts, projectPath, model, instruction, !!parallel);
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
          output.setContext(agentMessages);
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

        const cards = taskCards(controller, workspace, preset!.maxRounds, !!parallel, inBatch, canAsk, inProject);
        const { inputTokens, outputTokens, cachedTokens, reportedCost, modelGroupCost, outcome } = await runAgent({
          accounting: { projectPath, model, task: kind },
          collectUsageSettlement: output.collectUsageSettlement,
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
            onLoreChanged: runLoreRefresh(projectPath, current),
            onMemoryChanged: () => {
              if (current()) void useMemoryStore.getState().loadForActiveFile();
            },
            ...cards.approvals,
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
          ...cards.limits,
          ...output.callbacks,
        });
        // The run is over; whatever the throttle still holds is the final text.
        output.flush();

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
        output.markAgentDone(outcome !== "paused" && !controller.signal.aborted, outcome === "truncated");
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
          output.setContext(messages);
          set({ loreReport: bundle.loreReport, lastMessages: wireMessages });
        }

        await output.runDrafts(kind, conn, wireMessages, !!resolved.modelGroup);
      }
    } catch (e) {
      // Whatever streamed before the failure is still the author's to read.
      output.flush();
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
      await output.settle();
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
  if (state.projectPath !== prev.projectPath || state.projectSession !== prev.projectSession) {
    useAiTaskStore.getState().abort();
    useAiTaskStore.getState().clearOutput();
  }
  if (state.activeFilePath === prev.activeFilePath) return;
  const { selection, selectionRange, selectionSourceText } = useAiTaskStore.getState();
  if (selection || selectionRange || selectionSourceText !== null) {
    useAiTaskStore.setState({ selection: "", selectionRange: null, selectionSource: null, selectionSourceText: null });
  }
});
