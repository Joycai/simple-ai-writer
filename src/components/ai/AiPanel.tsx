import { useActiveChatModel } from "./useActiveChatModel";
import { generateTaskExtras } from "./generateTaskExtras";
import { GenerateDialog } from "./GenerateDialog";
import { ParallelWritingPicker } from "./ParallelWritingPicker";
import { resolveParallelWritingTarget } from "./parallelWritingTarget";
import { documentWindowLimit } from "../../lib/context/documentRetrievalPolicy";
import { semanticPrefs, subscribeSemanticPrefs } from "../../lib/context/semanticPrefs";
import { OutputRecoveryPanel } from "./OutputRecoveryPanel";
/**
 * 生成面板 — the task-driven half of the AI assistant (续写 / 重写 / 润色 /
 * 总结 / 自定义).
 *
 * Two columns:
 *   left  — everything that shapes the request, in the order the author thinks
 *           about it: what task, on what text, inside what context budget, with
 *           which lore. A sticky footer carries the cost forecast + run button.
 *   right — what the run produced: which lore was actually injected, the
 *           execution log, and the streamed result.
 *
 * Task selection and reference management open bounded dialogs. Task options
 * stay in their own section; the footer ring opens the live input forecast.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { usePlannedLimits } from "./usePlannedLimits";
import { BatchRunModal } from "./BatchRunModal";
import { useSnippetSave } from "./SnippetSaveMenu";
import { useBatchStore } from "../../stores/batchStore";
import { draftCountFor, totalUsage, useAiTaskStore, type TaskKind } from "../../stores/aiTaskStore";
import { useComposerStore } from "../../stores/composerStore";
import { ReasoningControls } from "./ReasoningControls";
import { useAiStore } from "../../stores/aiStore";
import { useDocFormatStore } from "../../stores/docFormatStore";
import { resolveTaskInstruction } from "../../lib/context/taskInstruction";
import { useWorkflowRoster } from "./useTaskForecast";
import { presetForTools } from "../../lib/agent/presets";
import { withCurrentTime } from "../../lib/context/clock";
import { docxBriefingSection } from "../../lib/docx/briefing";
import { useAppStore, LORE_BUDGET_MAX, LORE_BUDGET_OPTIONS } from "../../stores/appStore";
import { MAX_DRAFTS, supportsParallelWriting } from "../../lib/ai/drafts";
import { chatModels } from "../../lib/ai/configDb";
import { resolveConn } from "../../lib/ai/conn";
import { useFocusBlock, useWritingFocus } from "../../stores/openDocument";
import { useLoreStore } from "../../stores/loreStore";
import { ScopeBand, ScopeMenu, type ScopeMenuAnchor } from "../lore/collections/ScopePicker";
import { useMemoryStore } from "../../stores/memoryStore";
import { useDocModel, useProjectStore, useTerms } from "../../stores/projectStore";
import {
  locateAppendAnchor,
  profileSystemPrompt,
  resolveEditRange,
  resolveWritingComparisonRange,
} from "../../lib/context/rag";
import { indexCategories, loadPinnedLore, savePinnedLore } from "../../lib/lore";
import {
  categoryLabel,
  defaultTask,
  findTask,
  profileLabel,
  taskDesc,
  taskLabel,
  visibleTaskGroups,
} from "../../lib/profile";
import { RECENT_WINDOW_MIN_CHARS } from "../../lib/context/budget";
import { planForecast } from "../../lib/context/forecast";
import { panelFade, springPanel, useMotionPreset } from "../../lib/motion";
import { Select } from "../common/Select";
import styles from "./AiPanel.module.css";
import { resolveLorePins } from "../../lib/lore/resolvePins";
import { isSamePath } from "../../lib/paths";
import { providerFor } from "../../lib/ai/routes";
import { useTaskOpening } from "./useTaskOpening";
import { writingIsBusy, taskEdits } from "./taskEdits";
import { defaultContinueMode, basename } from "./taskLabels";
import { SectionHead, MemorySection, LoreSection, ExtraSection } from "./taskSections";
import { TaskTarget } from "./TaskTarget";
import { TaskInstructions } from "./TaskInstructions";
import { TaskFooter } from "./TaskFooter";
import { TaskResults } from "./TaskResults";

/** Verbatim window size used by tasks without a contextChars picker
 *  (continue/custom). Owned by lib/context/budget so it can't drift. */
const DEFAULT_DETAIL_SPAN = RECENT_WINDOW_MIN_CHARS;

// ─── Panel ────────────────────────────────────────────────────────────────────

export function AiPanel() {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [taskSearch, setTaskSearch] = useState("");
  const {
    isSettingUp, isRunning, drafts, activeDraftId, error, agentLog,
    sourceFilePath, outputSourceText, outputEditTarget, outputContinueTarget,
    runTask, abort, clearOutput, selection, selectionRange, selectionSource, selectionSourceText,
    clearSelectionFrom, requestedTask, requestedInstruction, setRequestedTask,
  } = useAiTaskStore();
  // The draft the pane shows and the insert actions target. A run always seeds
  // one, so `output` is empty only before the first run or after a clear.
  const activeDraft = drafts.find((d) => d.id === activeDraftId) ?? drafts[0] ?? null;
  const output = activeDraft?.text ?? "";
  const parallelResult = !!activeDraft?.parallelModel;
  const resultRunning = parallelResult ? !activeDraft?.done : isRunning;
  const writingBatchId = parallelResult ? drafts[0]?.id : undefined;
  const [configBatchId, setConfigBatchId] = useState<string>();
  const showWritingConfig = parallelResult && configBatchId === writingBatchId;

  const usage = totalUsage(drafts);
  const {
    models, modelGroups, providers, prompts, activeModelId, activePromptId, setActivePrompt, subAgents,
  } = useAiStore();
  // The focused document — one atomic read of "which file" + "its text", so the
  // panel can never describe one document while the run targets another.
  const focus = useWritingFocus();
  const focusBlock = useFocusBlock();
  const content = focus.text;
  const activeFilePath = focus.filePath;
  const { index: loreIndex } = useLoreStore();
  const loreScope = useLoreStore((s) => s.scope);
  const setLoreScope = useLoreStore((s) => s.setScope);
  const collections = useProjectStore((s) => s.collections);
  const [scopeMenu, setScopeMenu] = useState<ScopeMenuAnchor | null>(null);
  const projectPath = useProjectStore((s) => s.projectPath);
  const fileTree = useProjectStore((s) => s.fileTree);
  const spineRev = useProjectStore((s) => s.spineRev);
  const spineChanged = useProjectStore((s) => s.spineChanged);
  const memory = useMemoryStore((s) => s.memory);
  const docs = useDocModel();
  const terms = useTerms();

  const loreBudgetTokens = useAppStore((s) => s.loreBudgetTokens);
  const setLoreBudgetTokens = useAppStore((s) => s.setLoreBudgetTokens);
  const contextUtilization = useAppStore((s) => s.contextUtilization);
  const openModelPicker = useAppStore((s) => s.openModelPicker);
  const [writingModels, setWritingModels] = useState<{
    projectPath: string | null;
    byTask: Record<string, readonly string[] | null>;
  } | null>(null);

  // Story memory follows the active document; staleness re-checks are hashed
  // over the whole doc, so debounce them behind typing. Both are skipped when the
  // profile's documents don't use memory — see `memoryChars` below, which must
  // also be zeroed because the store keeps what it already loaded.
  const usesMemory = docs.memory;
  useEffect(() => {
    if (!usesMemory) return;
    void useMemoryStore.getState().loadForActiveFile();
  }, [activeFilePath, usesMemory]);
  useEffect(() => {
    if (!usesMemory) return;
    const id = setTimeout(() => useMemoryStore.getState().refreshFreshness(), 800);
    return () => clearTimeout(id);
  }, [content, usesMemory]);

  // The primary pack's first task is the default: the panel should open on a
  // usable request, not on an empty shell that needs a click before it shows
  // anything. Grouped by pack, and derived from the *subscribed* workspace —
  // enabling or disabling a secondary pack must reshape the task row
  // immediately, and the non-reactive singleton alone would leave it stale
  // when the primary (which `useDocModel` etc. subscribe to) didn't change.
  const workspace = useProjectStore((s) => s.workspace);
  const taskGroups = visibleTaskGroups(workspace);
  const panelTask = useComposerStore((s) => s.panelTask);
  const setSelectedTask = useComposerStore((s) => s.setPanelTask);
  const selectedTask = panelTask ?? defaultTask().id;
  // A profile switch can remove the selected task. Fall back rather than render
  // controls for a task that no longer exists (and can no longer be run).
  const task = findTask(selectedTask) ?? defaultTask();
  useEffect(() => {
    if (task.id !== selectedTask) setSelectedTask(task.id);
  }, [task.id, selectedTask, setSelectedTask]);
  const { continueLength, contextChars, agentMode } = useComposerStore((s) => s.panelSettings);

  // Batch clause run (tasks declaring `batch`) — modal state only; the run
  // itself lives in batchStore and survives the modal being closed.
  const [showBatch, setShowBatch] = useState(false);
  const batchRunning = useBatchStore((s) => s.running);
  const writingBusy = isSettingUp || isRunning || batchRunning;

  const { pickedMode, openingMode, savedBridgePath, wantsOpeningChoice, bridgePath, activeRel,
    setPanelDocument, outsideLibrary, addActiveToLibrary, bridgeCandidates, volumes } = useTaskOpening({
    activeFilePath, docs, task, content, projectPath, fileTree, spineRev, spineChanged,
  });

  // Lore picker state — initialized from persisted pins, reloaded on project switch.
  const [selectedLorePaths, setSelectedLorePaths] = useState<string[]>(() =>
    loadPinnedLore(useProjectStore.getState().projectPath)
  );
  const [loreSearch, setLoreSearch] = useState("");

  useEffect(() => {
    setSelectedLorePaths(loadPinnedLore(projectPath));
  }, [projectPath]);

  // Everything the author types lives in composerStore rather than useState:
  // the drawer unmounts when it closes, and an outline typed out by hand must
  // not evaporate because the panel was collapsed to look at the chapter.
  //
  // Outline + extra knowledge state (continue)
  const outline = useComposerStore((s) => s.panelOutline);

  const additionalKnowledge = useComposerStore((s) => s.panelKnowledge);
  const setAdditionalKnowledge = useComposerStore((s) => s.setPanelKnowledge);

  // Extra requirement for polish / rewrite / summary
  const requirement = useComposerStore((s) => s.panelRequirements[task.id] ?? "");
  const setRequirement = (value: string) => useComposerStore.getState().setPanelRequirement(value, task.id);

  const customInstr = useComposerStore((s) => s.panelInstruction);
  const setCustomInstr = useComposerStore((s) => s.setPanelInstruction);

  // Right-click → 存为片段 on the custom-instruction box.
  const snippetSave = useSnippetSave();

  // The floating toolbar opens the panel pre-selecting a task; consume + clear
  // it. Held while a run is in flight rather than consumed immediately: the
  // request landing during setup or streaming must wait until the active run
  // is done, since consuming it also clears the current drafts.
  useEffect(() => {
    if (requestedTask && !writingBusy && !writingIsBusy()) {
      setSelectedTask(requestedTask);
      // The toolbar's 自定义指令 box types straight into the panel's own field,
      // so what runs is still whatever is on screen here — reviewable, and
      // editable before ⌘↵.
      if (requestedInstruction !== null) setCustomInstr(requestedInstruction);
      clearOutput();
      setRequestedTask(null);
    }
  }, [requestedTask, requestedInstruction, writingBusy, setRequestedTask, clearOutput]);

  const docxPresets = useDocFormatStore((s) => s.presets);
  const docxDefaultId = useDocFormatStore((s) => s.defaultId);

  const globalModel = useActiveChatModel();

  const isContinue = !!task.continuation;
  const supportsExtras = !!task.referenceWindow;

  // The Agent 模式 toggle switches to a *different* task (its own prompt and
  // toolset), so resolve that before asking anything about what will run.
  const agentTask = task.agentTaskId ? findTask(task.agentTaskId) : null;
  const runTaskDef = agentMode && agentTask ? agentTask : task;
  const runKind: TaskKind = runTaskDef.id;
  const canPickWritingModels = supportsParallelWriting(runTaskDef);
  const writingCandidates = useMemo(() => canPickWritingModels
    ? chatModels(models).filter(model => model.enabled).flatMap(model => {
      const resolved = resolveConn(models, providers, model.id);
      return resolved.ok ? [{ model: resolved.model, provider: resolved.provider }] : [];
    })
    : [], [canPickWritingModels, models, providers]);
  const parallelModelIds = canPickWritingModels && writingModels?.projectPath === projectPath
    ? writingModels.byTask[runKind] ?? null
    : null;
  const selectedModelUnavailable = !!parallelModelIds?.some(id =>
    !writingCandidates.some(({ model }) => model.id === id));
  const activeModel = parallelModelIds
    ? writingCandidates.find(({ model }) => model.id === parallelModelIds[0])?.model
    : globalModel;
  const activeProvider = activeModel ? providerFor(activeModel, providers) : null;
  // Each selected model plans its own request. The named preview uses the first.
  const limits = usePlannedLimits(activeModel);
  const forecastModelName = parallelModelIds && activeModel ? activeModel.name || activeModel.modelId : undefined;
  const hasConfig = !!globalModel || writingCandidates.length > 0 || !!parallelModelIds;
  // Ask the store's own rule what this task can do rather than re-deriving it —
  // part of that rule is a correctness limit, and two copies would drift.
  const maxDrafts = draftCountFor(runTaskDef, MAX_DRAFTS);

  // Apply belongs to the completed run, not the currently visible task or a
  // newly selected passage. These offsets are a snapshot, so use the commit
  // resolver's exact, unique-text fallback if the author has since typed.
  const replaceRange = outputEditTarget
    ? resolveEditRange(content, outputEditTarget.selection, outputEditTarget.range, "commit")
    : null;

  // Where a continuation attaches — the author's chosen mode, resolved to one
  // offset that the label, the prompt's reference window, the budget and the
  // insert all share. Recomputed every render: the author keeps typing while
  // the panel is open, and an expand target moves with the text.
  //
  // Expand deliberately yields null rather than the document end when its
  // passage can't be located: this mode exists because the author pointed at a
  // spot, and quietly writing somewhere else is worse than refusing to run.
  const continueMode = pickedMode ?? defaultContinueMode(content, !!selection);
  const parallelSelectionRange = parallelModelIds
    && (runTaskDef.target === "replace" || (isContinue && continueMode === "expand"))
    ? (selectionSource === "marker"
      ? resolveEditRange(content, selection, selectionRange, "marker")
      : resolveWritingComparisonRange(content, selection, selectionRange, selectionSourceText))
    : null;
  const targetSelectionRange = parallelModelIds ? parallelSelectionRange : selectionRange;
  const continueAnchor = !isContinue
    ? null
    : continueMode === "opening"
    ? 0
    : continueMode === "expand"
    ? (parallelModelIds
      ? parallelSelectionRange?.to ?? null
      : selection ? locateAppendAnchor(content, selection, selectionRange) : null)
    : content.length;

  // The active draft's text was generated from *this* file's context — if the
  // author has switched documents since the run started, `content`/`selection`
  // above already describe the new one, and applying against them would
  // splice one document's output into another. Null on either side means "no
  // file to compare" (nothing to apply into, or the run wasn't file-scoped),
  // so only a genuine, known mismatch blocks the apply actions.
  const outputMismatched =
    !!sourceFilePath && !!activeFilePath && !isSamePath(sourceFilePath, activeFilePath);
  const parallelTarget = parallelResult
    ? resolveParallelWritingTarget(focus, sourceFilePath, outputSourceText, outputEditTarget, outputContinueTarget)
    : null;

  const { locateAnchor, locateSelection, dismissTarget, handleApply } = taskEdits({
    parallelResult, activeDraft, outputMismatched, replaceRange, content, output,
    clearOutput, continueAnchor, selectionSource, clearSelectionFrom,
    targetSelectionRange,
  });
  const handleRun = () => {
    if (writingIsBusy()) return;
    clearOutput();
    let extras = generateTaskExtras(runTaskDef, selectedLorePaths, requirement, contextChars);
    if (isContinue || runTaskDef.target === "replace") {
      extras = { ...extras, stateBridgeChapter: openingMode === "standalone" ? null : savedBridgePath ?? undefined };
    }
    if (isContinue) {
      extras = {
        ...extras,
        outline: outline.trim() || undefined,
        additionalKnowledge: additionalKnowledge.trim() || undefined,
        // Always explicit now. The automatic rule ("bridge when the anchor sits
        // near the chapter start") reads the anchor, so expanding a marked
        // passage early in a long chapter used to pull in the previous
        // chapter's ending — the chapter has thousands of words of its own
        // continuity by then. Whether to bridge is a question about the
        // chapter's age, which is what the control below is gated on; where to
        // write is a separate question, answered by the mode.
        bridgeChapter: wantsOpeningChoice
          ? (openingMode === "standalone" ? null : bridgePath)
          : null,
        appendAnchor: continueAnchor ?? undefined,
      };
    }
    runTask(
      // "custom" + Agent 模式 → the full-toolset agent task (see runKind).
      runKind,
      runTaskDef.freeform ? customInstr : undefined,
      isContinue ? continueLength : undefined,
      extras,
      parallelModelIds ? { parallelModelIds, parallelContinueMode: isContinue ? continueMode : undefined } : undefined,
    );
  };

  const clearIdleOutput = () => {
    if (!writingIsBusy()) clearOutput();
  };

  // A task that acts *on* a passage can't run without one.
  //
  // Read from the task's own flag, not from `referenceWindow`: the two happen to
  // coincide on the built-ins, which is why deriving one from the other went
  // unnoticed, but they answer different questions. A profile task can need a
  // selection without wanting a reference-window picker (adapting a passage to
  // another channel, say), and deriving the gate would have let it run on
  // nothing.
  const needsSelection = !!task.needsSelection && !selection;
  const invalidParallelSelection = !!parallelModelIds && runTaskDef.target === "replace"
    && !parallelSelectionRange;
  // Expand was chosen because the author pointed at a passage. If that passage
  // is gone (or can no longer be found), refuse rather than quietly relocating
  // the continuation to the end of the chapter.
  const needsAnchor = isContinue && continueMode === "expand" && continueAnchor === null;
  // An unsettled focus means the editor still holds the *previous* document.
  // Blocking here turns a silent wrong-document run into a visible short wait.
  // A freeform task is nothing but the author's ask (plus a briefing), so an
  // empty box means there is no request to send. Keyed off the flag rather than
  // the "custom" id: every freeform task has this problem, and 遭遇/随机表 would
  // otherwise run on their briefing alone, with no situation to work from.
  const needsAsk = !!runTaskDef.freeform && !customInstr.trim();
  // ── Context forecast ────────────────────────────────────────────────────────
  const systemPrompt = withCurrentTime(prompts.find(p => p.id === activePromptId)?.content ?? profileSystemPrompt());
  const workflow = useWorkflowRoster(!!presetForTools(runTaskDef.tools)?.tools.includes("read_workflow"), i18n.language);
  const docx = useMemo(() => docxBriefingSection(docxPresets, docxDefaultId), [docxPresets, docxDefaultId]);
  const instructionText = resolveTaskInstruction({
    task: runTaskDef, prompts, ask: customInstr, length: isContinue ? continueLength : undefined,
    documentText: content, workflow: workflow ?? undefined, docx,
  });
  // Zero when the profile doesn't use memory, and not only because the load is
  // skipped: switching profiles mid-session leaves whatever memoryStore already
  // held for this document, and counting it here would forecast a layer runTask
  // no longer sends.
  const memoryChars = usesMemory
    ? memory?.segments.reduce((n, s) => n + s.summary.length, 0) ?? 0
    : 0;

  // Same anchor runTask applies — the forecast must describe the request that
  // will actually be sent, not one built on an offset from another file.
  const anchorOffset =
    continueAnchor ??
    (targetSelectionRange && content.slice(targetSelectionRange.from, targetSelectionRange.to) === selection
      ? targetSelectionRange.to
      : content.length);
  // `runTaskDef`, never `task` — Agent 模式 runs a different task with a
  // different toolset, and the forecast has to describe the request that will
  // actually be sent. planForecast takes that one object and derives 续写 /
  // 参考窗口 / 工具档 from it, so there is no second candidate to pick wrong.
  const documentRetrieval = useSyncExternalStore(subscribeSemanticPrefs,
    () => !!activeRel && documentWindowLimit(semanticPrefs(projectPath)) !== undefined);
  const estimate = useMemo(
    () =>
      planForecast({
        runTask: runTaskDef,
        contextSize: limits.contextSize ?? 0,
        maxOutputTokens: limits.maxOutput,
        utilization: contextUtilization,
        loreBudgetTokens,
        subAgents,
        models,
        modelGroups,
        providers,
        systemPromptChars: systemPrompt.length,
        instructionChars: instructionText.length,
        isZh,
        selectionChars: selection.length,
        outlineChars: outline.length,
        knowledgeChars: additionalKnowledge.length,
        documentText: content,
        anchorOffset,
        contextChars,
        continueLength,
        memoryChars,
        documentRetrieval,
      }),
    [
      runTaskDef, limits.contextSize, limits.maxOutput, contextUtilization,
      loreBudgetTokens, subAgents, models, modelGroups, providers, systemPrompt.length, instructionText.length,
      isZh,
      selection.length, outline.length, additionalKnowledge.length, content, anchorOffset,
      contextChars, continueLength, memoryChars, documentRetrieval,
    ],
  );
  // Report/estimate conversions share the forecast's measured ratio when there
  // is one, so the panel never shows two different token counts for one block.
  const forecast = workflow == null ? null : estimate;
  const charsPerToken = forecast?.charsPerToken ?? 3;

  // Forecast includes reserved (not necessarily present) book context. Only
  // the runtime can reject the assembled request; keep this estimate advisory.
  const canRun =
    !!activeModel && !writingBusy && !needsSelection && !needsAnchor && !needsAsk && focus.settled
    && (!parallelModelIds || (!!activeFilePath && !selectedModelUnavailable && !invalidParallelSelection));

  // ── 换模型重试 ──
  // A safety refusal or a context overflow is not fixed by pressing 重试 again;
  // it is fixed by a different model. One click therefore has to mean both
  // "let me pick one" and "then run it": asking the author to re-find the run
  // button afterwards is the part that makes the recovery feel like work.
  //
  // Armed only for as long as this failure is on screen. An author who changes
  // model for their own reasons a minute later gets no phantom run, because
  // clearing the error disarms it — and while the card *is* up, a model change
  // is what the button just asked for.
  const [retryArmed, setRetryArmed] = useState(false);
  const failed = !!error || !!activeDraft?.error;
  useEffect(() => { if (!failed) setRetryArmed(false); }, [failed]);
  useEffect(() => {
    if (!retryArmed) return;
    setRetryArmed(false);
    if (canRun) handleRun();
    // Fires on the model change only — arming it must not run anything.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModelId]);
  const switchModelAndRetry = () => {
    if (writingIsBusy()) return;
    setRetryArmed(true);
    openModelPicker();
  };

  // ⌘/Ctrl+Enter runs from anywhere in the panel, including the textareas.
  const handlePanelKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canRun) {
      e.preventDefault();
      handleRun();
    }
  };

  // Flatten lore index to searchable list
  const allLoreEntities = indexCategories(loreIndex).flatMap((cat) =>
    (loreIndex[cat.id] ?? []).map((entity) => ({
      ...entity,
      categoryLabel: categoryLabel(cat, isZh),
    }))
  );
  const toggleLorePath = (dirPath: string) => {
    setSelectedLorePaths((prev) => {
      const next = prev.some((p) => isSamePath(p, dirPath))
        ? prev.filter((p) => !isSamePath(p, dirPath))
        : [...prev, dirPath];
      savePinnedLore(projectPath, next);
      return next;
    });
  };

  // Only count/label pins that still resolve to an existing entity or facet —
  // a deleted lore entry can leave a stale path in storage, harmless but
  // shouldn't inflate the badge (it is also ignored downstream when assembling
  // context). Facet pins use the "dirPath#file" form (see loreSelect).
  const livePins = Array.from(resolveLorePins(selectedLorePaths, allLoreEntities).values(), ({ entity, facetFile }) =>
    facetFile ? entity.dirPath + "#" + facetFile : entity.dirPath);
  const pinnedCount = livePins.length;

  /** 提高预算 → step the lore budget up to the next preset tier. */
  const raiseLoreBudget = () => {
    const next = LORE_BUDGET_OPTIONS.find((n) => n > loreBudgetTokens);
    setLoreBudgetTokens(next ?? Math.min(LORE_BUDGET_MAX, loreBudgetTokens * 2));
  };

  // The label of the task that will actually run — Agent 模式 swaps the task, so
  // the run button should name what the click is going to do.
  const currentTaskLabel = taskLabel(runTaskDef, isZh, t);

  // Results pane shows something whenever a run is in flight or has produced output.
  const hasResults = isRunning || !!output || !!error || agentLog.length > 0 || !!usage;
  const destination = outputEditTarget ? t("ai.panel.replaceSelection")
    : outputContinueTarget?.mode === "opening" ? t("ai.panel.modeOpening")
    : outputContinueTarget?.mode === "expand" ? t("ai.panel.modeExpand")
    : t("ai.panel.modeEnd");

  const sectionVariants = useMotionPreset(panelFade);

  return (
    <div className={styles.panel} onKeyDown={handlePanelKeyDown}>
      <OutputRecoveryPanel />
      {/* 取材范围的骑缝带。任务面板和对话共用同一个控件与同一份状态——两处各存一份
          会让作者在一处切了范围、另一处仍按旧范围跑（设计稿 03b 屏 26-B）。 */}
      {loreScope !== null && (
        <ScopeBand
          index={loreIndex}
          scope={loreScope}
          variant="narrow"
          onSwitch={(anchor) => setScopeMenu((cur) => (cur ? null : anchor))}
          onReset={() => setLoreScope(projectPath, null)}
        />
      )}
      {scopeMenu && (
        <ScopeMenu
          index={loreIndex}
          declared={collections}
          scope={loreScope}
          anchor={scopeMenu}
          variant="narrow"
          onPick={(next) => setLoreScope(projectPath, next)}
          onClose={() => setScopeMenu(null)}
        />
      )}
      {/* 两栏在带子**下面**一层：骑缝带横跨整个面板，而 `.panel` 因此是列。
          直接把带子塞进行 flex 里，它的 width:100% 会变成第三个栏位，把真正的
          两栏挤出 overflow:hidden——面板上就只剩一条带子。 */}
      {parallelResult && (
        <div className={styles.writingViewSwitch} role="group" aria-label={t("ai.panel.parallel.resultViews")}>
          <button type="button" className={styles.writingDraftTab}
            aria-pressed={showWritingConfig} onClick={() => setConfigBatchId(writingBatchId)}>
            {t("ai.panel.taskConfiguration")}
          </button>
          <button type="button" className={styles.writingDraftTab}
            aria-pressed={!showWritingConfig} onClick={() => setConfigBatchId(undefined)}>
            {t("ai.panel.resultSection")}
          </button>
        </div>
      )}
      <div className={styles.cols} data-writing-view={parallelResult ? (showWritingConfig ? "config" : "result") : undefined}>
        {/* ══════════ Config column ══════════ */}
        <div className={styles.configCol}>
          <div className={styles.configScroll}>
            {!hasConfig ? (
              <div className={styles.emptyHint}>{t("ai.panel.noProvider")}</div>
            ) : (
              <>
                <div className={styles.generateHeader}>
                  <div><span className={styles.sectionLabel}>{t("ai.panel.taskLabel")}</span>
                    <strong className={styles.activeTask}>{currentTaskLabel}</strong>
                    <span className={styles.hintLine}>{(() => {
                      const group = taskGroups.find(g => g.tasks.some(item => item.id === task.id));
                      return group?.pack ? profileLabel(group.pack, isZh) : t("ai.panel.generalTasks");
                    })()}</span>
                  </div>
                  <button type="button" className={styles.chip} disabled={writingBusy} aria-haspopup="dialog"
                    onClick={() => {
                      if (writingIsBusy()) return;
                      setTaskSearch("");
                      setTaskPickerOpen(true);
                    }}>{t("ai.panel.changeTask")}</button>
                </div>
                {taskPickerOpen && <GenerateDialog title={t("ai.panel.changeTask")} onClose={() => setTaskPickerOpen(false)}>
                  <input className={styles.searchInput} aria-label={t("ai.panel.searchTasks")} placeholder={t("ai.panel.searchTasks")}
                    value={taskSearch} onChange={event => setTaskSearch(event.target.value)} />
                  {taskGroups.map(group => {
                    const name = group.pack ? profileLabel(group.pack, isZh) : t("ai.panel.generalTasks");
                    const options = group.tasks.filter(opt => `${name} ${taskLabel(opt, isZh, t)} ${taskDesc(opt, isZh, t)}`.toLowerCase().includes(taskSearch.trim().toLowerCase()));
                    return options.length > 0 && <section key={group.pack?.id ?? "base"} className={styles.section}>
                      <SectionHead label={name} />
                      {options.map(opt => <button type="button" key={opt.id}
                        className={`${styles.taskChoice} ${task.id === opt.id ? styles.chipActive : ""}`}
                        aria-pressed={task.id === opt.id} disabled={writingBusy}
                        onClick={() => {
                          if (writingIsBusy()) return;
                          setSelectedTask(opt.id);
                          setTaskPickerOpen(false);
                        }}>
                        <strong>{taskLabel(opt, isZh, t)}</strong><span>{taskDesc(opt, isZh, t)}</span>
                      </button>)}
                    </section>;
                  })}
                  {!taskGroups.some(group => group.tasks.some(opt => `${group.pack ? profileLabel(group.pack, isZh) : t("ai.panel.generalTasks")} ${taskLabel(opt, isZh, t)} ${taskDesc(opt, isZh, t)}`.toLowerCase().includes(taskSearch.trim().toLowerCase()))) && <p>{t("ai.panel.noTasksFound")}</p>}
                </GenerateDialog>}

                {canPickWritingModels && <ParallelWritingPicker
                  key={`writing-models-${runKind}`}
                  candidates={writingCandidates}
                  selected={parallelModelIds}
                  disabled={writingBusy}
                  onChange={ids => {
                    if (writingIsBusy()) return;
                    setWritingModels(prev => ({
                      projectPath,
                      byTask: { ...(prev?.projectPath === projectPath ? prev.byTask : {}), [runKind]: ids },
                    }));
                  }}
                />}

                {/* ── Target + instruction ──
                    Enter-only animation, deliberately: an AnimatePresence
                    `mode="wait"` crossfade would hold the outgoing branch on
                    screen for the length of its exit before the new one appears,
                    and a task switch is a direct manipulation that should land
                    under the cursor immediately. `key` still resets the subtree,
                    so anything in here must keep its state in AiPanel or a store —
                    a local useState inside these branches would be wiped on every
                    task switch. */}
                <motion.div
                  key={selectedTask}
                  className={`${styles.section} ${styles.taskConfiguration}`}
                  variants={sectionVariants}
                  initial="initial"
                  animate="animate"
                  transition={springPanel}
                >
                    <TaskTarget
                      target={{ task, isContinue, focus, continueMode, continueAnchor, content, locateAnchor }}
                      selectionState={{ selection, selectionSource, currentTaskLabel, targetSelectionRange, locateSelection,
                        dismissTarget, needsAnchor, needsSelection }}
                      batch={{ hasConfig, writingBusy, setShowBatch, batchRunning }}
                    />
                    <TaskInstructions
                      request={{ task, agentMode, terms, customInstr, setCustomInstr, snippetSave, agentTask }}
                      opening={{ isContinue, continueLength, continueMode, setPanelDocument, activeFilePath,
                        outsideLibrary, activeRel, addActiveToLibrary, wantsOpeningChoice, bridgeCandidates,
                        openingMode, bridgePath, volumes }}
                      draft={{ outline, requirement, setRequirement, maxDrafts, parallelModelIds, supportsExtras,
                        contextChars }}
                    />
                </motion.div>

                {/* ── Story memory (only where the profile's documents use it) ── */}
                {usesMemory && (
                  <>
                    <MemorySection
                      detailSpan={supportsExtras ? contextChars : DEFAULT_DETAIL_SPAN}
                      appendMode={isContinue}
                    />
                    <hr className={styles.divider} />
                  </>
                )}

                {/* ── Lore ── */}
                <LoreSection
                  entities={allLoreEntities}
                  search={loreSearch}
                  setSearch={setLoreSearch}
                  selectedPaths={livePins}
                  toggle={toggleLorePath}
                  charsPerToken={charsPerToken}
                />

                {isContinue && (
                        <ExtraSection
                          label={t("ai.panel.continueExtraKnowledge")}
                          badge={additionalKnowledge.trim() ? "✓" : undefined}
                        >
                          <textarea
                            className={styles.extraTextarea}
                            rows={4}
                            placeholder={t("ai.panel.continueExtraKnowledgePlaceholder", { kb: terms.kb })}
                            value={additionalKnowledge}
                            onChange={(e) => setAdditionalKnowledge(e.target.value)}
                          />
                        </ExtraSection>
                )}

                <div className={styles.generateHeader}>
                  <span className={styles.sectionLabel}>{t("ai.panel.runtimeSettings")}</span>
                  {parallelModelIds ? <span className={styles.hintLine}>{t("ai.panel.parallel.runtimeSettings")}</span>
                    : <ReasoningControls variant="footer" />}
                </div>
                {prompts.some(p => p.scene === "system") && <details className={styles.runtimeDetails}><summary>{t("ai.panel.advancedSettings")}</summary>
                {/* System-prompt override lives at the bottom: set once, rarely touched. */}
                {prompts.some((p) => p.scene === "system") && (
                  <div className={styles.controlRow}>
                    <span className={styles.controlLabel}>
                      {t("ai.panel.systemPromptLabel", { defaultValue: "系统提示词" })}
                    </span>
                    <Select
                      className={styles.select}
                      value={activePromptId ?? ""}
                      onChange={(v) => setActivePrompt(v)}
                      options={[
                        { value: "", label: t("ai.panel.defaultSystemPrompt") },
                        ...prompts
                          .filter((p) => p.scene === "system")
                          .map((p) => ({ value: p.id, label: p.name })),
                      ]}
                      ariaLabel={t("ai.panel.defaultSystemPrompt")}
                    />
                  </div>
                )}
                </details>}
              </>
            )}
          </div>

            <TaskFooter
              notice={{ hasConfig, focus, focusBlock, invalidParallelSelection }}
              budget={{ forecast, forecastModelName, workflow, limits }}
              controls={{ isRunning, isSettingUp, abort, canRun, handleRun, parallelModelIds, currentTaskLabel }}
            />
        </div>

        {/* ══════════ Results column ══════════ */}
        <div className={styles.resultCol}>
          <TaskResults
            draft={{ parallelResult, activeDraft, output, resultRunning, writingBatchId, usage, hasResults }}
            actions={{ raiseLoreBudget, handleRun, clearIdleOutput, switchModelAndRetry, handleApply }}
            progress={{ charsPerToken, canRun, writingBusy, batchRunning, parallelModelIds }}
            target={{ destination, outputMismatched, parallelTarget, projectPath, replaceRange }}
          />

          {/* Status bar — names the focused document, so which file the assistant
              is working on is never something you have to infer. */}
          <div className={styles.statusBar}>
            <span className={styles.statusFocus} title={focus.filePath ?? undefined}>
              {focus.filePath ? basename(focus.filePath) : t("ai.panel.focusNone", { defaultValue: "未打开文档" })}
            </span>
            <span className={styles.statusSep}>|</span>
            <span>
              {t("ai.panel.chapterChars", {
                defaultValue: "本{{doc}} {{chars}} 字",
                doc: terms.doc,
                chars: content.length.toLocaleString(),
              })}
            </span>
            {pinnedCount > 0 && (
              <>
                <span className={styles.statusSep}>|</span>
                <span>
                  {t("ai.panel.pinnedLoreCount", {
                    defaultValue: "引用 {{n}} {{entry}}",
                    n: pinnedCount,
                    entry: terms.entry,
                  })}
                </span>
              </>
            )}
            {activeModel && activeProvider && (
              <span className={styles.statusModel}>
                {activeProvider.name} · {activeModel.name}
              </span>
            )}
          </div>
        </div>
      </div>

      {showBatch && (
        <BatchRunModal
          taskId={task.id}
          taskLabel={currentTaskLabel}
          onClose={() => setShowBatch(false)}
        />
      )}
      {/* 右键 → 存为片段 的菜单与命名浮层。 */}
      {snippetSave.node}
    </div>
  );
}
