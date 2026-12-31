import { useActiveChatModel } from "./useActiveChatModel";
import { ModelGroupResponse } from "./ModelGroupResponse";
import { ForecastRing } from "./ForecastRing";
import { generateTaskExtras } from "./generateTaskExtras";
import { GenerateDialog } from "./GenerateDialog";
import { ParallelWritingPicker } from "./ParallelWritingPicker";
import { ParallelWritingDetails } from "./ParallelWritingDetails";
import { useParallelDraftScroll } from "./useParallelDraftScroll";
import { resolveParallelWritingTarget } from "./parallelWritingTarget";
import { RetrievalProgressText } from "./RetrievalProgressText";
import { documentWindowLimit } from "../../lib/context/documentRetrievalPolicy";
import { semanticPrefs, subscribeSemanticPrefs } from "../../lib/context/semanticPrefs";
import { OutputRecoveryPanel } from "./OutputRecoveryPanel";
import { SemanticReport } from "./SemanticReport";
import { FacetImageTrace } from "./FacetImageTrace";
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

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown, ChevronRight, Copy, Crosshair, FileSearch, Layers, Library, ListChecks, Pin, Play,
  Repeat, RotateCw, Square, X,
} from "lucide-react";
import { PromptViewer } from "./PromptViewer";
import { usePlannedLimits } from "./usePlannedLimits";
import type { StreamMessage } from "../../lib/ai/types";
import { BatchRunModal } from "./BatchRunModal";
import { SnippetPicker } from "./SnippetPicker";
import { useSnippetSave } from "./SnippetSaveMenu";
import { useBatchStore } from "../../stores/batchStore";
import { draftCountFor, totalUsage, useAiTaskStore, type TaskKind } from "../../stores/aiTaskStore";
import { useAgentStore } from "../../stores/agentStore";
import { cardsForSurface } from "../../lib/agent/approvalRouting";
import { panelDocumentOf, useComposerStore, type ContinueMode } from "../../stores/composerStore";
import { AgentLog } from "./AgentLog";
import { TaskPanel } from "./TaskPanel";
import { sumTokens, taskDocRevision } from "../../lib/agent/logModel";
import { ReasoningControls } from "./ReasoningControls";
import { ApprovalCard } from "./ApprovalCard";
import { PlanCard } from "./PlanCard";
import { RoundLimitCard } from "./RoundLimitCard";
import { TruncationCard } from "./TruncationCard";
import { QuestionCard } from "./QuestionCard";
import { AutoApproveChip } from "./AutoApproveChip";
import { useAiStore } from "../../stores/aiStore";
import { useDocFormatStore } from "../../stores/docFormatStore";
import { resolveTaskInstruction } from "../../lib/context/taskInstruction";
import { useWorkflowRoster } from "./useTaskForecast";
import { presetForTools } from "../../lib/agent/presets";
import { withCurrentTime } from "../../lib/context/clock";
import { docxBriefingSection } from "../../lib/docx/briefing";
import {
  useAppStore, LORE_BUDGET_MIN, LORE_BUDGET_MAX, LORE_BUDGET_OPTIONS,
} from "../../stores/appStore";
import { MAX_DRAFTS, supportsParallelWriting, type Draft } from "../../lib/ai/drafts";
import { chatModels } from "../../lib/ai/configDb";
import { resolveConn } from "../../lib/ai/conn";
import { useEditorStore } from "../../stores/editorStore";
import { getWritingFocus, useFocusBlock, useWritingFocus } from "../../stores/openDocument";
import { useLoreStore } from "../../stores/loreStore";
import { ScopeBand, ScopeMenu, type ScopeMenuAnchor } from "../lore/collections/ScopePicker";
import { useMemoryStore } from "../../stores/memoryStore";
import { useDocModel, useProjectStore, useSectionLabel, useTerms } from "../../stores/projectStore";
import {
  locateAppendAnchor,
  profileSystemPrompt,
  resolveEditRange,
  resolveWritingComparisonRange,
  spliceContinuation,
} from "../../lib/context/rag";
import { clearTarget } from "../../lib/editor/aiTarget";
import { flashInserted } from "../../lib/editor/insertFlash";
import {
  MAX_AUTO_LORE_ENTITIES, MAX_REFS_PER_ENTITY, MAX_REF_ENTITIES,
  type LoreActivationReport,
} from "../../lib/context/loreSelect";
import {
  indexCategories,
  loadPinnedLore,
  savePinnedLore,
  type LoreEntity,
} from "../../lib/lore";
import {
  MEMORY_MIN_DOC_CHARS,
  MEMORY_SUGGEST_THRESHOLD_CHARS,
  projectRelativePath,
} from "../../lib/context/memory";
import {
  categoryLabel, defaultTask, findTask, profileLabel, taskDesc, taskLabel,
  visibleTaskGroups,
} from "../../lib/profile";
import { BOOK_PREV_TAIL_NEAR_START_CHARS } from "../../lib/context/bookContext";
import {
  RECENT_WINDOW_MIN_CHARS, STATIC_LORE_BUDGET_MAX_TOKENS,
} from "../../lib/context/budget";
import {
  planForecast, type ContextForecast, type ForecastSegmentKey,
} from "../../lib/context/forecast";
import { chapterTitle, groupVolumes, loadSpine, resolveVolumes, updateMembersOnDisk } from "../../lib/context/outline";
import { addDoc, emptyMembers, isDocMember, parentRel, setFolder } from "../../lib/context/library";
import { contextLabel } from "../../lib/ai/modelLabel";
import { MOD_KEY } from "../../lib/platform";
import { panelFade, springPanel, useMotionPreset } from "../../lib/motion";
import { Select } from "../common/Select";
import styles from "./AiPanel.module.css";
import { resolveLorePins } from "../../lib/lore/resolvePins";
import { baseName, isSamePath } from "../../lib/paths";
import { providerFor } from "../../lib/ai/routes";

const CONTINUE_LENGTH_OPTIONS = [200, 500, 1000, 2000];
const CONTEXT_CHARS_OPTIONS = [0, 500, 1000, 2000];
const DRAFT_COUNT_OPTIONS = Array.from({ length: MAX_DRAFTS }, (_, i) => i + 1);
/** Verbatim window size used by tasks without a contextChars picker
 *  (continue/custom). Owned by lib/context/budget so it can't drift. */
const DEFAULT_DETAIL_SPAN = RECENT_WINDOW_MIN_CHARS;
const readyWritingDraft = (draft: Draft | null | undefined) =>
  !!draft?.parallelModel && draft.done && !draft.error && !draft.stopped && !!draft.text.trim();

function writingIsBusy() {
  const { isSettingUp, isRunning } = useAiTaskStore.getState();
  return isSettingUp || isRunning || useBatchStore.getState().running;
}

/**
 * Lore injection token-budget presets (see loreSelect / appStore). Presets cover
 * the common tiers; the adjacent number field takes any value in
 * [LORE_BUDGET_MIN, LORE_BUDGET_MAX] for large-context models.
 */

/** Compact token count: 1000000 → "1M", 32000 → "32k", 600 → "600".
 *  Shares contextLabel's scale so a window reads the same here and in the
 *  model picker's badge. */
function formatBudget(n: number): string {
  return contextLabel(n) ?? String(n);
}

/** File name without its directory or `.md` extension. */
function basename(path: string): string {
  return (baseName(path) || path).replace(/\.md$/i, "");
}

/** Which paragraph (1-based, blank-line separated) an offset falls in. */
function paragraphIndexAt(text: string, offset: number): number {
  if (offset <= 0) return 1;
  return text.slice(0, offset).split(/\n{2,}/).length;
}

/**
 * The mode to start from, when the author has not said.
 *
 * An empty chapter can only be opened; a marked passage is almost always
 * marked *in order to* write from it; anything else is the traditional append.
 */
function defaultContinueMode(content: string, hasTarget: boolean): ContinueMode {
  if (content.trim() === "") return "opening";
  return hasTarget ? "expand" : "end";
}

/** Small uppercase section heading with an optional right-aligned meta slot. */
function SectionHead({
  label, meta, action,
}: { label: string; meta?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className={styles.sectionHead}>
      <span className={styles.sectionLabel}>{label}</span>
      {(meta || action) && (
        <span className={styles.sectionRight}>
          {meta && <span className={styles.sectionMeta}>{meta}</span>}
          {action}
        </span>
      )}
    </div>
  );
}

// ─── Context allocation forecast ──────────────────────────────────────────────
//
// The forecast itself lives in lib/context/forecast.ts — a pure function that
// takes **one** task object (the one that will actually run) and derives every
// task-shaped branch from it. It used to be a useMemo right here, in a scope
// that also held the *selected* task, and the tool-schema line read the wrong
// one. See that file's header for what that cost.

/**
 * Stacked bar + legend + a readout of the 窗口占用 the bar is a share of.
 *
 * The chip row that used to set it moved to 设置 → 上下文与记忆 on 2026-09-05
 * (one slider, 50–90%, instead of four chips duplicated across two surfaces).
 * The number stays here because the bar is meaningless without it — this is
 * the ceiling every segment is competing for — but changing it is one hop away.
 */
function ContextAllocation({ forecast, contextSize, modelName }: {
  forecast: ContextForecast | null; contextSize: number; modelName?: string;
}) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  const terms = useTerms();
  const contextUtilization = useAppStore((s) => s.contextUtilization);
  const openSettings = useAppStore((s) => s.openSettings);
  const title = modelName
    ? t("ai.panel.parallel.modelForecast", { model: modelName })
    : t("ai.panel.contextAllocation");

  const LEGEND: Record<ForecastSegmentKey, { labelKey: string; fallback: string }> = {
    // 与助手那条同名同色——它折进的东西也一样（工具 schema + 系统层）。
    system: { labelKey: "ai.panel.allocSystem", fallback: "系统+工具" },
    input:  { labelKey: "ai.panel.allocInput",  fallback: "选区/附加" },
    recent: { labelKey: "ai.panel.allocRecent", fallback: "近期" },
    lore:   { labelKey: "ai.panel.allocLore",   fallback: "{{entry}}" },
    memory: { labelKey: "ai.panel.allocMemory", fallback: "前情" },
    free:   { labelKey: "ai.panel.allocFree",   fallback: "余量" },
  };

  const total = forecast ? forecast.segments.reduce((n, s) => n + s.chars, 0) : 0;

  return (
    <>
    <ForecastRing segments={forecast?.segments ?? null} open={open} onClick={() => setOpen(true)}
      label={forecast ? `${title} · ${formatBudget(forecast.usedTokens)} / ${formatBudget(forecast.ceilingTokens)} tk` : title} />
    {open && <GenerateDialog title={title} onClose={() => setOpen(false)}>
    <div className={styles.section}>
      <SectionHead
        label={t("ai.panel.contextAllocation", { defaultValue: "上下文分配" })}
        meta={
          forecast
            ? `${formatBudget(forecast.ceilingTokens)} / ${formatBudget(contextSize)} tk`
            : undefined
        }
      />

      {forecast && total > 0 ? (
        <>
          {/* 超上限时框变色。`free` 被 clamp 到 0，所以条本身永远画得满满当当
              ——不点出来，一次会被预检门直接挡下的请求看上去和一次刚好装满的
              一模一样。助手那条在同样的处境是红框加红数字。 */}
          <div className={`${styles.allocBar} ${forecast.over ? styles.allocBarOver : ""}`}>
            {forecast.segments.map((seg) => (
              seg.chars > 0 && (
                <span
                  key={seg.key}
                  className={`${styles.allocSeg} ${styles[`allocSeg_${seg.key}`]}`}
                  style={{ flexGrow: seg.chars }}
                  title={`${t(LEGEND[seg.key].labelKey, { defaultValue: LEGEND[seg.key].fallback, entry: terms.entry })} ≈ ${formatBudget(Math.round(seg.chars / forecast.charsPerToken))} tk`}
                />
              )
            ))}
          </div>
          <div className={styles.allocLegend}>
            {forecast.segments.map((seg) => (
              <span key={seg.key} className={styles.allocLegendItem}>
                <span className={`${styles.allocSwatch} ${styles[`allocSeg_${seg.key}`]}`} />
                {t(LEGEND[seg.key].labelKey, { defaultValue: LEGEND[seg.key].fallback, entry: terms.entry })}
                <span className={styles.allocLegendValue}>
                  {formatBudget(Math.round(seg.chars / forecast.charsPerToken))}
                </span>
              </span>
            ))}
          </div>
        </>
      ) : (
        <div className={styles.hintLine}>
          {t("ai.panel.contextUtilizationUnset")}
        </div>
      )}

      {/* 超上限的那句话，就在条底下。段里已经画出**是什么**占满了窗口（多半是
          选区），这里说的是能拿它怎么办。 */}
      {forecast?.over && (
        <div className={styles.allocOverNote}>
          {t("ai.panel.forecastOver", {
            used: formatBudget(forecast.usedTokens),
            ceiling: formatBudget(forecast.ceilingTokens),
          })}
        </div>
      )}

      <div className={styles.controlRow}>
        <span className={styles.controlLabel}>
          {t("ai.panel.contextUtilization", { defaultValue: "窗口占用" })}
        </span>
        <button
          className={styles.linkBtn}
          onClick={() => { setOpen(false); openSettings("context-memory"); }}
          title={t("ai.panel.contextUtilizationGoHint", {
            defaultValue: "在「设置 · 上下文与记忆」里调",
          })}
        >
          {t("ai.panel.contextUtilizationGo", { defaultValue: "设置里调" })} →
        </button>
        <span className={styles.controlUnit}>
          {contextSize > 0
            ? `${Math.round(contextUtilization * 100)}%`
            : t("ai.panel.contextUtilizationNoWindow", { defaultValue: "未声明窗口" })}
        </span>
      </div>

    </div>
    </GenerateDialog>}
    </>
  );
}

// ─── Story memory ─────────────────────────────────────────────────────────────

/**
 * 前情提要 strip: coverage as a progress bar, plus the checkpoint warning when
 * the request is about to skip a large uncovered stretch of the document.
 */
function MemorySection({ detailSpan, appendMode }: { detailSpan: number; appendMode: boolean }) {
  const { t } = useTranslation();
  const { memory, freshness, isGenerating, progress, error, notice, generate, abort } =
    useMemoryStore();
  const content = useEditorStore((s) => s.content);
  const selectionRange = useAiTaskStore((s) => s.selectionRange);

  // Text that will NOT be sent verbatim: everything before the detail window.
  // Its anchor differs by task — edit tasks reference text before the selection
  // (its start); continue writes after the selection (its end) or the doc end.
  const anchor = appendMode
    ? (selectionRange?.to ?? content.length)
    : (selectionRange?.from ?? content.length);
  const preDetail = Math.max(0, anchor - detailSpan);

  const staleCount =
    memory && freshness && freshness.firstStaleIndex >= 0
      ? memory.segments.length - freshness.firstStaleIndex
      : 0;
  const freshCovered = memory
    ? staleCount > 0
      ? freshness!.firstStaleIndex > 0
        ? memory.segments[freshness!.firstStaleIndex - 1].to
        : 0
      : memory.coveredChars
    : 0;
  const gap = Math.max(0, preDetail - freshCovered);

  const needsCreate = !memory && preDetail > MEMORY_SUGGEST_THRESHOLD_CHARS;
  const needsUpdate = !!memory && (gap > MEMORY_SUGGEST_THRESHOLD_CHARS || staleCount > 0);

  // Short docs without a memory need no strip at all.
  if (!memory && content.length < MEMORY_MIN_DOC_CHARS) return null;

  const pct = content.length > 0 ? Math.min(100, Math.round((freshCovered / content.length) * 100)) : 0;
  const tail = Math.max(0, content.length - freshCovered);

  return (
    <div className={styles.section}>
      <SectionHead
        label={t("ai.memory.title")}
        meta={
          isGenerating && progress
            ? t("ai.memory.generating", { done: progress.done, total: progress.total })
            : memory
              ? t("ai.memory.coverage", {
                  defaultValue: "{{covered}} / {{total}} 字已摘要 {{pct}}%",
                  covered: freshCovered.toLocaleString(),
                  total: content.length.toLocaleString(),
                  pct,
                })
              : t("ai.memory.statusNone")
        }
        action={
          isGenerating ? (
            <button className={styles.linkBtn} onClick={abort}>{t("ai.panel.stop")}</button>
          ) : (
            <button className={styles.linkBtn} onClick={() => void generate()}>
              {memory ? t("ai.memory.btnUpdate") : t("ai.memory.btnCreate")}
            </button>
          )
        }
      />

      <div className={styles.progressTrack}>
        <span
          className={`${styles.progressFill} ${staleCount > 0 ? styles.progressFillStale : ""}`}
          style={{ transform: `scaleX(${pct / 100})` }}
        />
      </div>

      {memory && tail > 0 && (
        <div className={styles.hintLine}>
          {t("ai.memory.tailNote", {
            defaultValue: "剩余 {{chars}} 字为最近段落，将以原文进入提示。",
            chars: tail.toLocaleString(),
          })}
        </div>
      )}
      {staleCount > 0 && (
        <div className={styles.hintLine}>
          {t("ai.memory.statusStale", { count: staleCount }).replace(/^[，,]\s*/, "")}
        </div>
      )}
      {(needsCreate || needsUpdate) && !isGenerating && (
        <div className={styles.warnLine}>
          {needsCreate
            ? t("ai.memory.hintCreate", { chars: preDetail.toLocaleString() })
            : t("ai.memory.hintUpdate", { chars: gap.toLocaleString() })}
        </div>
      )}
      {notice && !isGenerating && <div className={styles.hintLine}>{notice}</div>}
      {error && <div className={styles.errorLine}>{error}</div>}
    </div>
  );
}

// ─── Lore picker ──────────────────────────────────────────────────────────────

/** Collapsible extra-options section (outline / additional knowledge). */
function ExtraSection({
  label, badge, children,
}: { label: string; badge?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.extraSection}>
      <button className={styles.extraSectionToggle} onClick={() => setOpen((v) => !v)}>
        <span className={styles.extraSectionChevron}>
          {open ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        </span>
        <span className={styles.extraSectionLabel}>{label}</span>
        {badge && <span className={styles.extraSectionBadge}>{badge}</span>}
      </button>
      {open && <div className={styles.extraSectionContent}>{children}</div>}
    </div>
  );
}

/**
 * 指定设定 — two-level tree: pin whole entities, or expand one and pin
 * individual facets ("dirPath#file"). Facet pins imply the entity core, and
 * pinning two same-group facets overrides their exclusion.
 */
function LoreSection({
  entities, search, setSearch, selectedPaths, toggle, charsPerToken,
}: {
  entities: (Pick<LoreEntity, "dirPath" | "name" | "aliases" | "facets" | "stateGroups"> & { categoryLabel: string })[];
  search: string;
  setSearch: (v: string) => void;
  selectedPaths: string[];
  toggle: (path: string) => void;
  charsPerToken: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const terms = useTerms();
  const knowledgeLabel = useSectionLabel("knowledge");
  const loreBudgetTokens = useAppStore((s) => s.loreBudgetTokens);
  const setLoreBudgetTokens = useAppStore((s) => s.setLoreBudgetTokens);
  const activeModel = useActiveChatModel();
  const contextSize = usePlannedLimits(activeModel).contextSize ?? 0;
  // Without a declared window there is no dynamic plan *and* no pre-flight
  // check, so the planner hard-caps lore. Say so rather than silently ignoring
  // a bigger setting the author just typed in.
  const loreCapped = contextSize <= 0 && loreBudgetTokens > STATIC_LORE_BUDGET_MAX_TOKENS;
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Uncommitted text in the budget field. Held separately so typing "12000"
  // isn't clamped digit-by-digit; committed (and clamped by the store) on
  // blur/Enter, and dropped whenever a preset chip takes over.
  const [budgetDraft, setBudgetDraft] = useState<string | null>(null);

  const commitBudgetDraft = () => {
    if (budgetDraft === null) return;
    const parsed = parseInt(budgetDraft, 10);
    if (Number.isFinite(parsed)) setLoreBudgetTokens(parsed);
    setBudgetDraft(null); // revert to the stored (clamped) value either way
  };

  const toggleExpanded = (dirPath: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath); else next.add(dirPath);
      return next;
    });

  const selectedEntities = entities.filter((e) =>
    selectedPaths.includes(e.dirPath) || e.facets.some((f) =>
      selectedPaths.includes(`${e.dirPath}#${f.file}`)));
  const query = search.trim().toLowerCase();
  const visibleEntities = (selectedOnly ? selectedEntities : entities).filter((e) =>
    !query || [e.name, ...e.aliases, e.categoryLabel].some((text) =>
      text.toLowerCase().includes(query)));

  const estTk = (chars: number) => Math.ceil(chars / charsPerToken);

  return (
    <div className={styles.section}>
      <SectionHead label={t("ai.panel.referenceMaterials")} action={
        <button type="button" className={styles.linkBtn} aria-haspopup="dialog" onClick={() => setOpen(true)}>{t("ai.panel.managePins")}</button>
      } />
      <div className={styles.hintLine}>{t("ai.panel.pinsSummary", { count: selectedEntities.length, kb: terms.kb })}</div>
      <div className={styles.chipGroup}>
        {selectedEntities.slice(0, 2).map(entity => <span key={entity.dirPath} className={styles.pinnedChip}>
          <button type="button" className={styles.linkBtn} onClick={() => setOpen(true)}>{entity.name}</button>
          <button type="button" className={styles.linkBtn} aria-label={t("ai.panel.removePin", { name: entity.name })}
            onClick={() => {
              if (selectedPaths.includes(entity.dirPath)) toggle(entity.dirPath);
              entity.facets.forEach(facet => {
                const path = `${entity.dirPath}#${facet.file}`;
                if (selectedPaths.includes(path)) toggle(path);
              });
            }}><X size={12} /></button>
        </span>)}
        {selectedEntities.length > 2 && <button type="button" className={styles.linkBtn} onClick={() => setOpen(true)}>
          {t("ai.panel.morePins", { count: selectedEntities.length - 2 })}</button>}
      </div>
      {open && <GenerateDialog title={t("ai.panel.managePins")} onClose={() => setOpen(false)}>
      <p className={styles.hintLine}>{t("ai.panel.pinsExplanation", { kb: terms.kb })}</p>
      <details><summary>{t("ai.panel.loreBudget", { entry: terms.entry })} · {formatBudget(loreBudgetTokens)} tk</summary>
      <SectionHead
        label={t("ai.panel.loreBudget", { entry: terms.entry })}
        action={
          <div className={styles.chipGroup}>
            {LORE_BUDGET_OPTIONS.map((n) => (
              <button
                key={n}
                className={`${styles.chip} ${loreBudgetTokens === n ? styles.chipActive : ""}`}
                onClick={() => { setBudgetDraft(null); setLoreBudgetTokens(n); }}
                title={t("ai.panel.loreBudgetHint", {
                  min: LORE_BUDGET_MIN,
                  max: LORE_BUDGET_MAX.toLocaleString(),
                  knowledge: knowledgeLabel,
                })}
              >
                {formatBudget(n)}
              </button>
            ))}
            <input
              className={styles.budgetInput}
              type="number"
              min={LORE_BUDGET_MIN}
              max={LORE_BUDGET_MAX}
              step={100}
              value={budgetDraft ?? String(loreBudgetTokens)}
              onChange={(e) => setBudgetDraft(e.target.value)}
              onBlur={commitBudgetDraft}
              onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
              title={t("ai.panel.loreBudgetHint", {
                min: LORE_BUDGET_MIN,
                max: LORE_BUDGET_MAX.toLocaleString(),
                knowledge: knowledgeLabel,
              })}
              aria-label={t("ai.panel.loreBudget", { entry: terms.entry })}
            />
          </div>
        }
      />

      </details>
      <div className={styles.chipGroup}>
        <button
          type="button"
          className={`${styles.chip} ${!selectedOnly ? styles.chipActive : ""}`}
          aria-pressed={!selectedOnly}
          onClick={() => setSelectedOnly(false)}
        >
          {t("ai.panel.loreShowAll")}
        </button>
        <button
          type="button"
          className={`${styles.chip} ${selectedOnly ? styles.chipActive : ""}`}
          aria-pressed={selectedOnly}
          onClick={() => { setSelectedOnly(true); setSearch(""); }}
        >
          {t("ai.panel.loreShowSelected", { count: selectedEntities.length })}
        </button>
      </div>

      <input
        className={styles.searchInput}
        aria-label={t("ai.panel.continueLoreSearch", { entry: terms.entry })}
        placeholder={t("ai.panel.continueLoreSearch", { entry: terms.entry })}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <div className={styles.loreList}>
        {visibleEntities.length === 0 ? (
          <span className={styles.loreEmpty}>{query
            ? t("ai.panel.loreSearchEmpty")
            : selectedOnly ? t("ai.panel.loreSelectedEmpty")
            : t("ai.panel.continueLoreEmpty", { entry: terms.entry })}</span>
        ) : (
          visibleEntities.map((entity) => {
            const facets = entity.facets ?? [];
            const isExpanded = selectedOnly || expanded.has(entity.dirPath);
            const isPinned = selectedPaths.includes(entity.dirPath);
            const pinnedFacetCount = facets.filter((f) =>
              selectedPaths.includes(`${entity.dirPath}#${f.file}`)
            ).length;
            const entityChars = facets.reduce((n, f) => n + f.charCount, 0);
            return (
              <div key={entity.dirPath}>
                <label className={`${styles.loreItem} ${isPinned ? styles.loreItemPinned : ""}`}>
                  <input
                    type="checkbox"
                    checked={isPinned}
                    onChange={() => toggle(entity.dirPath)}
                  />
                  <span className={styles.loreName}>{entity.name}</span>
                  <span className={styles.loreCat}>{entity.categoryLabel}</span>
                  {facets.length > 0 && (
                    <>
                      <span className={styles.loreCount}>
                        {t("ai.panel.loreFacetCount", {
                          defaultValue: "{{n}} 条",
                          n: facets.length,
                        })}
                      </span>
                      {(isPinned || pinnedFacetCount > 0) && entityChars > 0 && (
                        <span className={styles.loreTk}>· {estTk(entityChars)}tk</span>
                      )}
                      {!selectedOnly && <button
                        className={styles.loreExpand}
                        onClick={(ev) => { ev.preventDefault(); toggleExpanded(entity.dirPath); }}
                        title={t("ai.panel.loreFacets")}
                      >
                        <Layers size={10} strokeWidth={1.8} />
                        {pinnedFacetCount > 0 ? `${pinnedFacetCount}/${facets.length}` : ""}
                        {isExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                      </button>}
                    </>
                  )}
                </label>
                {isExpanded && facets.filter((f) => !selectedOnly ||
                  selectedPaths.includes(`${entity.dirPath}#${f.file}`)).map((f) => {
                  const pinPath = `${entity.dirPath}#${f.file}`;
                  return (
                    <label key={pinPath} className={`${styles.loreItem} ${styles.loreItemFacet}`}>
                      <input
                        type="checkbox"
                        checked={selectedPaths.includes(pinPath)}
                        onChange={() => toggle(pinPath)}
                      />
                      <span className={styles.loreName}>{f.title}</span>
                      {f.group && <span className={styles.loreGroup}>{entity.stateGroups?.find((g) => g.id === f.group)?.name ?? f.group}</span>}
                      <span className={styles.loreTk}>~{estTk(f.charCount)} tk</span>
                    </label>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      {loreCapped && (
        <div className={styles.warnLine}>
          {t("ai.panel.loreBudgetStaticCap", {
            cap: STATIC_LORE_BUDGET_MAX_TOKENS.toLocaleString(),
            entry: terms.entry,
          })}
        </div>
      )}
      </GenerateDialog>}
    </div>
  );
}

// ─── Results column ───────────────────────────────────────────────────────────

/** Post-assembly transparency: what got injected, what was dropped and why. */
function LoreReportSection({
  report, charsPerToken, onRaiseBudget, collapseDropped = false,
}: { report: LoreActivationReport; charsPerToken: number; onRaiseBudget: () => void; collapseDropped?: boolean }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const estTk = (chars: number) => Math.ceil(chars / charsPerToken);

  const dropReason = (reason: string) =>
    reason === "no-key" ? t("ai.panel.loreDropNoKey")
    : reason === "budget" ? t("ai.panel.loreDropBudget")
    : reason === "resident" ? t("ai.panel.loreDropResident")
    : reason === "hidden" ? t("ai.panel.loreDropHidden")
    : t("ai.panel.loreDropManual");

  const overBudget = report.entities.some((e) =>
    e.droppedFacets.some((d) => d.reason === "budget"));

  const droppedRows = (entity: LoreActivationReport["entities"][number]) =>
    (["no-key", "manual-only", "resident", "budget", "hidden"] as const).map((reason) => {
      const facets = entity.droppedFacets.filter((d) => d.reason === reason);
      const images = reason === "budget" ? entity.droppedImages : 0;
      if (facets.length === 0 && !images) return null;
      return (
        <div key={reason} className={styles.chipRow}>
          <span className={styles.droppedLabel}>{dropReason(reason)}</span>
          {facets.map((d) => (
            <span key={`drop-${d.file}`} className={styles.droppedChip} title={dropReason(d.reason)}>
              {d.title}
            </span>
          ))}
          {images ? (
            <span className={styles.droppedChip} title={dropReason("budget")}>
              {`${t("ai.panel.loreGallery")} ×${images}`}
            </span>
          ) : null}
        </div>
      );
    });

  return (
    <div className={styles.resultSection}>
      <SectionHead
        label={t("ai.panel.loreReportTitle", { entry: terms.entry })}
        meta={`${estTk(report.usedChars)} / ${estTk(report.budgetChars)} tk`}
      />
      <div className={styles.hintLine}><SemanticReport report={report} /></div>
      <FacetImageTrace images={report.facetImages} className={styles.hintLine} />
      {report.stateGroups && <div className={styles.hintLine} role="status">
        {report.stateGroups.text.split("\n").filter(Boolean).map((line, i) => <div key={i}>{line}</div>)}
        {report.stateGroups.degraded && <div>{t("ai.panel.stateGroupsDegraded")}</div>}
        {report.stateGroups.omitted && <div>{t("ai.panel.stateGroupsOmitted")}</div>}
      </div>}
      {report.documentRetrieval && <div className={styles.hintLine} role="status">
        {t(`semantic.documentStatus.${report.documentRetrieval.status}`, {
          n: report.documentRetrieval.matches.length, total: report.documentRetrieval.considered,
        })}
        {report.documentRetrieval.matches.map((match) => <div key={match.from}>
          {t("semantic.documentExcerpt", { from: match.from + 1, to: match.to })} · {match.score.toFixed(2)}
        </div>)}
      </div>}
      {report.entities.length === 0 ? (
        <div className={styles.hintLine}>{t("ai.panel.loreReportEmpty")}</div>
      ) : (
        report.entities.map((e) => (
          <div key={e.dirPath} className={styles.injectedEntity}>
            <div className={styles.injectedName}>
              {e.reason === "pinned" && <Pin size={10} strokeWidth={1.8} />}
              {e.name}
              {e.aliases && <span className={styles.injectedAlias}>{e.aliases}</span>}
              {/* Naming who cited it, not just that something did — the author's
                  next move is to open that entry and edit the citation, and
                  「被引用带入」 alone does not tell them which one. */}
              {e.reason === "ref" && e.refFrom && (
                <span className={styles.injectedAlias}>
                  {t("ai.panel.loreRefFrom", {
                    name: e.refFrom,
                    defaultValue: "← 由〈{{name}}〉引用带入（仅摘要）",
                  })}
                </span>
              )}
            </div>
            <div className={styles.chipRow}>
              {e.layers.filter((l) => l.kind !== "summary").map((l, i) => (
                <span
                  key={`${l.kind}-${l.file ?? i}`}
                  className={styles.injectedChip}
                  title={l.matchedKeys?.length
                    ? t("ai.panel.loreMatchedKeys", { keys: l.matchedKeys.join(", ") })
                    : undefined}
                >
                  {l.pinned && <Pin size={8} strokeWidth={1.8} />}
                  {l.kind === "core"
                    ? t("ai.panel.loreCore") + (l.truncated ? "✂" : "")
                    : l.kind === "gallery"
                      ? `${t("ai.panel.loreGallery")} ×${l.count ?? 0}`
                      : l.title}
                  <span className={styles.injectedTk}>{estTk(l.chars)}</span>
                </span>
              ))}
            </div>
            {collapseDropped && (e.droppedFacets.length > 0 || !!e.droppedImages) ? (
              <details>
                <summary>{t("ai.panel.parallel.excluded")}</summary>
                <div className={styles.section}>{droppedRows(e)}</div>
              </details>
            ) : droppedRows(e)}
          </div>
        ))
      )}
      {/* No silent caps: an auto-match the entity cap cut never appears above,
          so without this line a shortened list reads as "this is everything
          that matched" — and the author goes off tuning an entry that was
          never in the running. Raising the budget does not buy these back
          (the cap counts entities, not chars), so no action link. */}
      {report.refCapped ? (
        <div className={styles.hintLine}>
          {t("ai.panel.loreRefCapped", {
            n: report.refCapped,
            per: MAX_REFS_PER_ENTITY,
            total: MAX_REF_ENTITIES,
            defaultValue: "另有 {{n}} 条被引用的条目未列入（每条最多带 {{per}} 条、全局最多 {{total}} 条）",
          })}
        </div>
      ) : null}
      {report.refOutOfScope ? (
        <div className={styles.hintLine}>
          {t("ai.panel.loreRefOutOfScope", {
            n: report.refOutOfScope,
            defaultValue: "另有 {{n}} 条被引用的条目在取材范围之外，未带入",
          })}
        </div>
      ) : null}
      {report.autoCapped ? (
        <div className={styles.hintLine}>
          {t("ai.panel.loreAutoCapped", {
            n: report.autoCapped,
            cap: MAX_AUTO_LORE_ENTITIES,
            defaultValue: "另有 {{n}} 条匹配未列入（每次最多取 {{cap}} 条，按命中词长度排序）",
          })}
        </div>
      ) : null}
      {overBudget && (
        <button className={styles.linkBtn} onClick={onRaiseBudget}>
          {t("ai.panel.loreRaiseBudget", { defaultValue: "提高预算" })} →
        </button>
      )}
    </div>
  );
}

/**
 * Error block with the recoveries that are actually actionable here.
 *
 * The order is the order they get reached for. A failure the author can fix by
 * re-running is already fixed by 重试; the ones that aren't — a safety filter, a
 * context overflow, a provider that rejects a tool schema — are answered either
 * by a different model or by reading what was really sent. Copying the message
 * is last because it is for asking someone else.
 */
function ErrorBlock({
  message, onRetry, onSwitchModel, messages,
}: {
  message: string;
  onRetry: (() => void) | null;
  /** Opens the header's model picker; the retry fires once a model is chosen. */
  onSwitchModel?: () => void;
  /** What this run sent — enables 查看完整提示 when the run got that far. */
  messages?: StreamMessage[] | null;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);

  const copy = () => {
    void navigator.clipboard.writeText(message).then(
      () => { setCopied(true); setTimeout(() => setCopied(false), 1600); },
      () => { /* clipboard may be blocked — the text is on screen either way */ },
    );
  };

  return (
    <div className={styles.errorBlock}>
      <div className={styles.errorBody}>{message}</div>
      <div className={styles.errorActions}>
        {onRetry && (
          <button className={styles.btnSecondary} onClick={onRetry}>
            <RotateCw size={10} strokeWidth={1.8} /> {t("ai.panel.retry", { defaultValue: "重试" })}
          </button>
        )}
        {onRetry && onSwitchModel && (
          <button
            className={styles.btnSecondary}
            onClick={onSwitchModel}
            title={t("ai.panel.switchModelRetryHint", {
              defaultValue: "打开模型选择器；选定后自动重跑本次请求",
            })}
          >
            <Repeat size={10} strokeWidth={1.8} />
            {t("ai.panel.switchModelRetry", { defaultValue: "换模型重试" })}
          </button>
        )}
        {messages && messages.length > 0 && (
          <button className={styles.btnSecondary} onClick={() => setShowPrompt(true)}>
            <FileSearch size={10} strokeWidth={1.8} />
            {t("ai.panel.viewPrompt", { defaultValue: "查看完整提示词" })}
          </button>
        )}
        <button className={styles.btnSecondary} onClick={copy}>
          <Copy size={10} strokeWidth={1.8} />
          {copied
            ? t("ai.panel.copied", { defaultValue: "已复制" })
            : t("ai.panel.copyError", { defaultValue: "复制错误" })}
        </button>
      </div>
      {showPrompt && messages && (
        <PromptViewer messages={messages} onClose={() => setShowPrompt(false)} />
      )}
    </div>
  );
}

function ErrorPromptAction({ messages }: { messages: StreamMessage[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.btnSecondary} onClick={() => setOpen(true)}>
        <FileSearch size={10} strokeWidth={1.8} />
        {t("ai.panel.viewPrompt", { defaultValue: "查看完整提示词" })}
      </button>
      {open && <PromptViewer messages={messages} onClose={() => setOpen(false)} />}
    </>
  );
}

// ─── Panel ────────────────────────────────────────────────────────────────────

export function AiPanel() {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [taskSearch, setTaskSearch] = useState("");
  const {
    isSettingUp, isRunning, retrievalProgress, drafts, activeDraftId, error, agentLog, taskWorkspace,
    loreReport, sourceFilePath, outputSourceText, outputEditTarget, outputContinueTarget, adoptedDraftId, lastMessages,
    runTask, abort, clearOutput, setActiveDraft, selection, selectionRange, selectionSource, selectionSourceText,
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
  const adoptedModel = drafts.find(d => d.id === adoptedDraftId)?.parallelModel?.name;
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
  const priorAllLabel = useSectionLabel("priorAll");
  const priorRecapLabel = useSectionLabel("priorRecap");
  const draftCount = useAppStore((s) => s.draftCount);
  const setDraftCount = useAppStore((s) => s.setDraftCount);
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
  const setPanelSettings = useComposerStore((s) => s.setPanelSettings);
  // Batch clause run (tasks declaring `batch`) — modal state only; the run
  // itself lives in batchStore and survives the modal being closed.
  const [showBatch, setShowBatch] = useState(false);
  const batchRunning = useBatchStore((s) => s.running);
  const writingBusy = isSettingUp || isRunning || batchRunning;

  // ── Opening mode ──────────────────────────────────────────────────────────
  // A chapter with nothing in it has no 【近期内容】, so whatever bridge gets
  // injected is the only prose in the prompt and "continue from the end" means
  // "continue the previous chapter". Below the threshold the author decides
  // explicitly instead of discovering it in the output.
  const { openingMode, bridgePath: savedBridgePath, pickedMode } = useComposerStore(
    (s) => panelDocumentOf(s, activeFilePath),
  );
  const setPanelDocument = useComposerStore((s) => s.setPanelDocument);
  const [volumes, setVolumes] = useState<
    { name: string; chapters: { path: string; title: string }[] }[]
  >([]);

  // Whether to bridge is a question about the chapter's *age*, not about where
  // this particular continuation goes — a chapter with barely anything in it
  // has no continuity of its own yet, whichever spot you write at.
  //
  // Gated on the profile too: with no prior-document context there is nothing to
  // bridge *from*, so the control would offer a choice that changes nothing. This
  // also suppresses the spine read below, which would be a disk hit for an
  // ordering the project doesn't have.
  const wantsOpeningChoice =
    docs.priorContext &&
    // `task.continuation` rather than the `isContinue` alias declared further
    // down — this block runs before it, and duplicating the read is cheaper than
    // hoisting the whole task-derived section above the state hooks.
    !!task.continuation && content.trim().length < BOOK_PREV_TAIL_NEAR_START_CHARS;

  // The book's chapter spine, for the bridge picker. Loaded only when the
  // control can actually appear — resolveVolumes reads the outline off disk.
  useEffect(() => {
    if (!wantsOpeningChoice || !projectPath) { setVolumes([]); return; }
    let cancelled = false;
    void (async () => {
      const resolved = await resolveVolumes(projectPath, fileTree);
      if (cancelled) return;
      setVolumes(resolved.map((v) => ({
        name: v.name,
        chapters: v.chapters.map((c) => ({ path: c.path, title: chapterTitle(c) })),
      })));
    })();
    return () => { cancelled = true; };
  }, [wantsOpeningChoice, projectPath, fileTree, spineRev]);

  // 续写 finds the previous document and the 前情 only inside the library
  // (docs/feature/library-plan.md → 第四期). A chapter outside it gets neither,
  // silently — so say so where the continuation is set up, with the one-click
  // way back in. Only for a file the library could hold at all (a chapter of
  // some workspace folder — not a lore facet or an assets/ note). "excluded"
  // = its folder is in the library but this doc was taken out of it.
  const activeRel = projectPath && activeFilePath ? projectRelativePath(projectPath, activeFilePath) : null;
  const workspaceChapters = useMemo(
    () => new Set(projectPath ? groupVolumes(fileTree, projectPath).flatMap((v) => v.chapters.map((c) => c.relPath)) : []),
    [fileTree, projectPath],
  );
  const [outsideLibrary, setOutsideLibrary] = useState<null | "outside" | "excluded">(null);
  useEffect(() => {
    const applicable = !!task.continuation && docs.priorContext && !!projectPath && !!activeRel
      && workspaceChapters.has(activeRel);
    if (!applicable) { setOutsideLibrary(null); return; }
    let cancelled = false;
    void loadSpine(projectPath).then((spine) => {
      if (cancelled) return;
      const members = spine?.members ?? emptyMembers();
      if (isDocMember(members, activeRel)) setOutsideLibrary(null);
      else setOutsideLibrary(members.folders.includes(parentRel(activeRel)) ? "excluded" : "outside");
    });
    return () => { cancelled = true; };
  }, [task.continuation, docs.priorContext, projectPath, activeRel, workspaceChapters, spineRev]);
  const addActiveToLibrary = async () => {
    if (!projectPath || !activeRel) return;
    try {
      // Excluded from a folder that is in → just this doc back (the author's
      // other exclusions stand). Otherwise the folder whole — the doc's
      // neighbours are what 续写 needs to see.
      await updateMembersOnDisk(projectPath, (m) =>
        outsideLibrary === "excluded" ? addDoc(m, activeRel) : setFolder(m, parentRel(activeRel), true));
      spineChanged();
    } catch (e) {
      console.error("[ai-panel] adding the document to the library failed:", e);
    }
  };

  // Everything before this chapter in book order — bridging forward would be
  // narratively backwards, so the picker only offers what precedes it. Spans
  // volumes, which the automatic pick (same-volume only) cannot.
  const bridgeCandidates = (() => {
    const flat = volumes.flatMap((v) => v.chapters.map((c) => ({ ...c, volume: v.name })));
    const idx = flat.findIndex((c) => isSamePath(c.path, activeFilePath));
    return idx < 0 ? [] : flat.slice(0, idx);
  })();

  // Preserve a manual bridge through remounts and asynchronous spine loading.
  // If it no longer precedes this document, use the nearest valid predecessor.
  const bridgePath = bridgeCandidates.find((c) => isSamePath(c.path, savedBridgePath))?.path
    ?? bridgeCandidates[bridgeCandidates.length - 1]?.path ?? null;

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
  const setOutline = useComposerStore((s) => s.setPanelOutline);
  const additionalKnowledge = useComposerStore((s) => s.panelKnowledge);
  const setAdditionalKnowledge = useComposerStore((s) => s.setPanelKnowledge);

  // Extra requirement for polish / rewrite / summary
  const requirement = useComposerStore((s) => s.panelRequirements[task.id] ?? "");
  const setRequirement = (value: string) => useComposerStore.getState().setPanelRequirement(value, task.id);

  const customInstr = useComposerStore((s) => s.panelInstruction);
  const setCustomInstr = useComposerStore((s) => s.setPanelInstruction);
  const instrRef = useRef<HTMLTextAreaElement>(null);
  // Right-click → 存为片段 on the custom-instruction box.
  const snippetSave = useSnippetSave();
  // 同 AgentChat：只渲染没有 surface 标记的卡片（lib/agent/approvalRouting）。
  const pendingApprovals = cardsForSurface(useAgentStore((s) => s.pending), null);
  const pendingPlans = cardsForSurface(useAgentStore((s) => s.pendingPlans), null);
  const pendingRoundLimits = cardsForSurface(useAgentStore((s) => s.pendingRoundLimits), null);
  const pendingTruncations = cardsForSurface(useAgentStore((s) => s.pendingTruncations), null);
  const pendingQuestions = cardsForSurface(useAgentStore((s) => s.pendingQuestions), null);
  const taskAbortController = useAiTaskStore((s) => s.abortController);
  const outputRef = useRef<HTMLDivElement>(null);
  const { ref: parallelOutputRef, onScroll: onParallelOutputScroll } =
    useParallelDraftScroll(parallelResult ? activeDraft.id : null, output, resultRunning, writingBatchId ?? null);

  useEffect(() => {
    if (!parallelResult && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [activeDraft?.id, output, parallelResult]);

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

  /**
   * Flash the just-landed span once CodeMirror actually shows it.
   *
   * `setContent` lands in the store synchronously, but the doc only reaches
   * the editor once React re-renders `CodeEditor` with the new `value` prop
   * and its (passive, not layout) sync effect dispatches the change — a tick
   * this call stack hasn't reached yet. Flashing before then would paint a
   * range on the *old* document. rAF runs after that effect has committed.
   */
  const scheduleFlash = (from: number, to: number, filePath?: string | null) => {
    requestAnimationFrame(() => {
      const editor = useEditorStore.getState();
      if (editor.editorView && (!filePath || isSamePath(filePath, editor.filePath))) {
        flashInserted(editor.editorView, from, to);
      }
    });
  };

  const handleApply = () => {
    if (useAiTaskStore.getState().isSettingUp || useBatchStore.getState().running) return;
    if (parallelResult) {
      const state = useAiTaskStore.getState();
      const candidate = state.drafts.find(d => d.id === activeDraft?.id && state.activeDraftId === d.id);
      const current = getWritingFocus();
      const target = resolveParallelWritingTarget(
        current, state.sourceFilePath, state.outputSourceText, state.outputEditTarget, state.outputContinueTarget,
      );
      if (state.adoptedDraftId || !candidate || !readyWritingDraft(candidate) || !target) return;
      const { from, to, replace } = target;
      state.markDraftAdopted(candidate.id);
      if (useAiTaskStore.getState().adoptedDraftId !== candidate.id) return;
      const before = current.text.slice(0, from);
      const next = replace
        ? before + candidate.text + current.text.slice(to)
        : spliceContinuation(current.text, from, candidate.text);
      useEditorStore.getState().setContent(next);
      const lead = replace || !before || before.endsWith("\n\n") ? 0 : before.endsWith("\n") ? 1 : 2;
      scheduleFlash(from + lead, from + lead + candidate.text.length, current.filePath);
      return;
    }
    if (outputMismatched) return;
    const { setContent } = useEditorStore.getState();
    if (replaceRange) {
      setContent(content.slice(0, replaceRange.from) + output + content.slice(replaceRange.to));
      scheduleFlash(replaceRange.from, replaceRange.from + output.length);
      clearOutput();
      return;
    }
    const at = continueAnchor ?? content.length;
    setContent(spliceContinuation(content, at, output));
    // spliceContinuation may insert a 0/1/2-newline separator before the
    // passage itself (see rag.ts); the flashed span is the passage, not the
    // separator, so mirror its lead calculation to land on the real offset.
    const before = content.slice(0, at);
    const lead = !before || before.endsWith("\n\n") ? 0 : before.endsWith("\n") ? 1 : 2;
    const from = at + lead;
    scheduleFlash(from, from + output.length);
    clearOutput();
  };

  /** Put the caret where the continuation will be inserted. */
  const locateAnchor = () => {
    const view = useEditorStore.getState().editorView;
    if (!view || continueAnchor === null) return;
    const pos = Math.min(continueAnchor, view.state.doc.length);
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    view.focus();
  };

  /**
   * Drop the current edit target.
   *
   * A committed selection previously had no way out except switching files: it
   * kept the task armed against a passage the author may have moved on from.
   * Marked ranges clear through the editor (which also unpaints them); dragged
   * ones clear in the store.
   */
  const dismissTarget = () => {
    const view = useEditorStore.getState().editorView;
    if (selectionSource === "marker" && view) clearTarget(view);
    else clearSelectionFrom("commit");
  };

  /** Put the caret back on the passage this task will edit. */
  const locateSelection = () => {
    const view = useEditorStore.getState().editorView;
    if (!view || !targetSelectionRange) return;
    const to = Math.min(targetSelectionRange.to, view.state.doc.length);
    const from = Math.min(targetSelectionRange.from, to);
    view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
    view.focus();
  };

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
                    <SectionHead label={t("ai.panel.taskConfiguration")} />
                    {/* Continue has a target too — it just isn't a selection. Name
                        the file and the spot the passage will be written from and
                        inserted at, so "where does this land?" is never a guess. */}
                    {isContinue && focus.filePath && (
                      <div className={styles.targetCard}>
                        <span className={styles.targetLabel}>
                          {continueMode === "opening"
                            ? t("ai.panel.continueTargetOpening", {
                                defaultValue: "续写目标 · 从开头写起 · {{file}}",
                                file: basename(focus.filePath),
                              })
                            : continueMode === "end"
                            ? t("ai.panel.continueTargetEnd", {
                                defaultValue: "续写目标 · 文末 · {{file}}",
                                file: basename(focus.filePath),
                              })
                            : continueAnchor === null
                            ? t("ai.panel.continueTargetLost", {
                                defaultValue: "续写目标 · 选区已失效，请重新标记",
                              })
                            : t("ai.panel.continueTargetPara", {
                                defaultValue: "续写目标 · 第 {{para}} 段之后 · {{file}}",
                                para: paragraphIndexAt(content, continueAnchor),
                                file: basename(focus.filePath),
                              })}
                        </span>
                        <button className={styles.linkBtn} onClick={locateAnchor}>
                          <Crosshair size={10} strokeWidth={1.8} />
                          {t("ai.panel.locateAnchor", { defaultValue: "定位插入点" })}
                        </button>
                      </div>
                    )}

                    {/* Selected text — the edit target, shown explicitly. Hidden for
                        continue, which has its own target card above. */}
                    {!isContinue && selection && (
                      <div className={styles.targetCard}>
                        <span className={styles.targetLabel}>
                          {/* Naming the source ties the card to the band painted
                              in the document, so a highlight is never unexplained. */}
                          {t(selectionSource === "marker"
                            ? "ai.panel.targetSummaryMarked"
                            : "ai.panel.targetSummary", {
                            defaultValue: "{{task}}选区 · 第 {{para}} 段, {{chars}} 字",
                            task: currentTaskLabel,
                            para: paragraphIndexAt(content, targetSelectionRange?.from ?? 0),
                            chars: selection.length,
                          })}
                        </span>
                        {targetSelectionRange && (
                          <button className={styles.linkBtn} onClick={locateSelection}>
                            <Crosshair size={10} strokeWidth={1.8} />
                            {t("ai.panel.locateSelection", { defaultValue: "在正文中定位" })}
                          </button>
                        )}
                        <button className={styles.linkBtn} onClick={dismissTarget}>
                          <X size={10} strokeWidth={1.8} />
                          {t("ai.panel.clearTarget", { defaultValue: "取消目标" })}
                        </button>
                      </div>
                    )}
                    {needsAnchor && (
                      <div className={styles.warnLine}>
                        {t("ai.panel.expandNeedsTarget", {
                          defaultValue: "「扩写选区」需要一段可定位的选区 —— 请标记，或改用文末续写",
                        })}
                      </div>
                    )}
                    {needsSelection && (
                      <div className={styles.warnLine}>{t("ai.panel.selectFirstHint")}</div>
                    )}
                    {task.batch && (
                      <button
                        className={styles.batchBtn}
                        disabled={!hasConfig || writingBusy}
                        onClick={() => { if (!writingIsBusy()) setShowBatch(true); }}
                      >
                        <ListChecks size={12} strokeWidth={1.8} />
                        {batchRunning
                          ? t("ai.batch.runningShort")
                          : t("ai.batch.open", { task: currentTaskLabel })}
                      </button>
                    )}

                    {/* Custom instruction (+ Agent 模式) */}
                    {task.freeform ? (
                      <>
                        <textarea
                          ref={instrRef}
                          className={styles.textarea}
                          rows={4}
                          placeholder={t(
                            agentMode ? "ai.panel.agentInstruction" : "ai.panel.customInstruction",
                            { doc: terms.doc, kb: terms.kb },
                          )}
                          value={customInstr}
                          onChange={(e) => setCustomInstr(e.target.value)}
                          onContextMenu={snippetSave.onTextareaContextMenu}
                        />
                        {/* Insert (not send): a snippet is a starting point the
                            author completes before running. */}
                        <SnippetPicker
                          value={customInstr}
                          onInsert={setCustomInstr}
                          onAfterInsert={() => requestAnimationFrame(() => {
                            const el = instrRef.current;
                            if (!el) return;
                            el.focus();
                            el.setSelectionRange(el.value.length, el.value.length);
                            el.scrollTop = el.scrollHeight;
                          })}
                        />
                        {/* Only where the task names one to switch to — a profile
                            can offer a freeform task with no agent counterpart. */}
                        {agentTask && (
                          <label className={styles.toggleRow}>
                            <input
                              type="checkbox"
                              checked={agentMode}
                              onChange={(e) => setPanelSettings({ agentMode: e.target.checked })}
                            />
                            <span>{t("ai.panel.agentModeLabel", { kb: terms.kb })}</span>
                          </label>
                        )}
                        {agentMode && agentTask && (
                          <div className={styles.hintLine}>
                            {t("ai.panel.agentModeHint", { kb: terms.kb, docs: terms.docs })}
                          </div>
                        )}
                      </>
                    ) : isContinue ? (
                      <>
                        <div className={styles.controlRow}>
                          <span className={styles.controlLabel}>{t("ai.panel.continueLength")}</span>
                          <div className={styles.chipGroup}>
                            {CONTINUE_LENGTH_OPTIONS.map((len) => (
                              <button
                                key={len}
                                className={`${styles.chip} ${continueLength === len ? styles.chipActive : ""}`}
                                onClick={() => setPanelSettings({ continueLength: len })}
                              >
                                {len >= 1000 ? `${len / 1000}k` : len}
                              </button>
                            ))}
                          </div>
                          <span className={styles.controlUnit}>
                            {t("ai.panel.unitChars", { defaultValue: "字" })}
                          </span>
                        </div>

                        {/* Where the continuation attaches. Explicit, because the
                            three answers are not inferable from document state —
                            and because the panel promises this spot on the card
                            above and then writes there. */}
                        <div className={styles.controlRow}>
                          <span className={styles.controlLabel}>
                            {t("ai.panel.continuePosition", { defaultValue: "续写位置" })}
                          </span>
                          <div className={styles.chipGroup}>
                            {([
                              ["opening", "modeOpening", "开篇", "从本{{doc}}开头写起，插在现有正文之前"],
                              ["end", "modeEnd", "文末", "接在本{{doc}}结尾，传统续写"],
                              ["expand", "modeExpand", "扩写选区", "从选区末尾往下写，插在该段之后"],
                            ] as const).map(([mode, key, label, hint]) => (
                              <button
                                key={mode}
                                className={`${styles.chip} ${continueMode === mode ? styles.chipActive : ""}`}
                                onClick={() => setPanelDocument(activeFilePath, { pickedMode: mode })}
                                title={t(`ai.panel.${key}Hint`, { defaultValue: hint, doc: terms.doc })}
                              >
                                {t(`ai.panel.${key}`, { defaultValue: label })}
                              </button>
                            ))}
                          </div>
                        </div>

                        {outsideLibrary && (
                          <div className={styles.libraryNote}>
                            <Library size={13} strokeWidth={1.8} className={styles.libraryNoteIcon} />
                            <div>
                              {t("ai.panel.outsideLibrary", {
                                name: (activeRel?.split("/").pop() ?? "").replace(/\.(md|markdown|txt)$/i, ""),
                                doc: terms.doc,
                              })}
                              <button type="button" className={styles.libraryNoteAction} onClick={() => void addActiveToLibrary()}>
                                {outsideLibrary === "excluded"
                                  ? t("ai.panel.addBackToLibrary")
                                  : t("ai.panel.addToLibrary", { group: terms.group })}
                              </button>
                            </div>
                          </div>
                        )}

                        {/* How this chapter opens — only a question while it is
                            still (nearly) empty, and only when something precedes
                            it in the book. Independent of the position above: a
                            chapter with nothing in it lacks continuity of its own
                            wherever you write. */}
                        {wantsOpeningChoice && bridgeCandidates.length > 0 && (
                          <div className={styles.controlRow}>
                            <span className={styles.controlLabel}>
                              {t("ai.panel.openingMode", { defaultValue: "开篇方式" })}
                            </span>
                            <div className={styles.chipGroup}>
                              <button
                                className={`${styles.chip} ${openingMode === "standalone" ? styles.chipActive : ""}`}
                                onClick={() => setPanelDocument(activeFilePath, { openingMode: "standalone" })}
                                title={t("ai.panel.openingStandaloneHint", {
                                  defaultValue: "不注入上一{{doc}}原文，本{{doc}}独立开头（{{priorAll}}与{{priorRecap}}照常提供）",
                                  doc: terms.doc,
                                  priorAll: priorAllLabel,
                                  priorRecap: priorRecapLabel,
                                })}
                              >
                                {t("ai.panel.openingStandalone", { defaultValue: "独立开篇" })}
                              </button>
                              <button
                                className={`${styles.chip} ${openingMode === "bridge" ? styles.chipActive : ""}`}
                                onClick={() => setPanelDocument(activeFilePath, { openingMode: "bridge" })}
                                title={t("ai.panel.openingBridgeHint", {
                                  defaultValue: "注入所选{{doc}}的结尾原文，用来衔接文风与内容",
                                  doc: terms.doc,
                                })}
                              >
                                {t("ai.panel.openingBridge", { defaultValue: "承接前一{{doc}}", doc: terms.doc })}
                              </button>
                            </div>
                            {openingMode === "bridge" && (
                              <Select
                                className={styles.select}
                                value={bridgePath ?? ""}
                                onChange={(v) => setPanelDocument(activeFilePath, { bridgePath: v || null })}
                                ariaLabel={t("ai.panel.openingBridge", { defaultValue: "承接前一{{doc}}", doc: terms.doc })}
                                options={volumes.flatMap((v) =>
                                  v.chapters
                                    .filter((c) => bridgeCandidates.some((b) => b.path === c.path))
                                    .map((c) => ({ value: c.path, label: c.title, group: v.name })),
                                )}
                              />
                            )}
                          </div>
                        )}

                        <ExtraSection
                          label={t("ai.panel.continueOutline")}
                          badge={outline.trim() ? "✓" : undefined}
                        >
                          <textarea
                            className={styles.extraTextarea}
                            rows={4}
                            placeholder={t("ai.panel.continueOutlinePlaceholder", { doc: terms.doc })}
                            value={outline}
                            onChange={(e) => setOutline(e.target.value)}
                          />
                        </ExtraSection>

                      </>
                    ) : (
                      <textarea
                        className={styles.textarea}
                        rows={3}
                        aria-label={t("ai.panel.taskRequirement")}
                        placeholder={t("ai.panel.taskRequirementPlaceholder")}
                        value={requirement}
                        onChange={(e) => setRequirement(e.target.value)}
                      />
                    )}
                {/* ── Draft count ──
                    Hidden for the tasks that can't fan out (agent writes to disk;
                    continue shares one execution log) rather than shown disabled —
                    a control that never applies is just noise. See draftCountFor. */}
                {maxDrafts > 1 && !parallelModelIds && (
                  <div className={styles.controlRow}>
                    <span className={styles.controlLabel}>
                      {t("ai.panel.draftCount", { defaultValue: "生成版本" })}
                    </span>
                    <div className={styles.chipGroup}>
                      {DRAFT_COUNT_OPTIONS.map((n) => (
                        <button
                          key={n}
                          className={`${styles.chip} ${draftCount === n ? styles.chipActive : ""}`}
                          onClick={() => setDraftCount(n)}
                          title={t("ai.panel.draftCountHint", {
                            defaultValue: "并行生成多个版本，每个都是一次独立请求（费用相应增加）",
                          })}
                        >
                          {n}
                        </button>
                      ))}
                    </div>
                    <span className={styles.controlUnit}>
                      {t("ai.panel.unitDrafts", { defaultValue: "版" })}
                    </span>
                  </div>
                )}

                {/* ── Reference window (edit tasks only — continue has no picker) ── */}
                {supportsExtras && (
                  <div className={styles.controlRow}>
                    <span className={styles.controlLabel}>{t("ai.panel.contextRange")}</span>
                    <div className={styles.chipGroup}>
                      {CONTEXT_CHARS_OPTIONS.map((n) => (
                        <button
                          key={n}
                          className={`${styles.chip} ${contextChars === n ? styles.chipActive : ""}`}
                          onClick={() => setPanelSettings({ contextChars: n })}
                          title={t("ai.panel.contextRangeHint")}
                        >
                          {n === 0 ? t("ai.panel.contextRangeNone") : n >= 1000 ? `${n / 1000}k` : n}
                        </button>
                      ))}
                    </div>
                    <span className={styles.controlUnit}>
                      {t("ai.panel.unitChars", { defaultValue: "字" })}
                    </span>
                  </div>
                )}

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

          {/* Focus not settled: the editor still holds the previous document, so
              say what is being waited on rather than silently disabling Run. */}
          {hasConfig && !focus.settled && (
            <div className={styles.focusNotice}>
              {focusBlock === "image"
                ? t("ai.panel.focusImage", { defaultValue: "当前打开的是图片，请先打开一个文档" })
                : focusBlock === "notDocument"
                  ? t("ai.panel.focusNotDocument")
                  : focus.pendingPath
                    ? t("ai.panel.focusLoading", {
                        defaultValue: "正在载入 {{name}}…",
                        name: basename(focus.pendingPath),
                      })
                    : t("ai.panel.focusNone", { defaultValue: "未打开文档" })}
            </div>
          )}

          {invalidParallelSelection && <div className={styles.focusNotice} role="status">{t("ai.panel.parallelTargetUnavailable")}</div>}
          {forecast?.over && <div className={styles.focusNotice} role="alert">
            {forecastModelName && <strong>{forecastModelName} · </strong>}
            {t("ai.panel.forecastOver", {
              used: formatBudget(forecast.usedTokens), ceiling: formatBudget(forecast.ceilingTokens),
            })}
          </div>}
          {/* Sticky action footer — cost forecast + Run/Stop, always reachable */}
          {(hasConfig || isRunning || isSettingUp) && (
            <div className={styles.configFooter}>
              {workflow != null && <ContextAllocation forecast={forecast} contextSize={limits.contextSize ?? 0} modelName={forecastModelName} />}
              <div className={styles.estimate}>
                {forecastModelName && <span className={styles.estimateModel} title={forecastModelName}>{forecastModelName}</span>}
                <span>
                  {t("ai.panel.estInput", { defaultValue: "预计输入" })}{" "}
                  <strong>{forecast ? `${formatBudget(forecast.usedTokens)} tk` : workflow === undefined ? t("common.loading") : "—"}</strong>
                </span>
                <span>
                  {t("ai.panel.estOutput", { defaultValue: "输出上限" })}{" "}
                  <strong>
                    {forecast ? forecast.reservedOutputTokens.toLocaleString() : "—"}
                    {forecast ? " tk" : ""}
                  </strong>
                </span>
              </div>
              {isRunning ? (
                <button className={styles.abortBtn} onClick={abort}>
                  <Square size={11} fill="currentColor" />
                  {t("ai.panel.stop")}
                </button>
              ) : isSettingUp ? (
                <button className={styles.runBtn} disabled>
                  <span role="status">{t("ai.panel.settingUp")}</span>
                </button>
              ) : (
                <button className={styles.runBtn} disabled={!canRun} onClick={handleRun}>
                  <Play size={12} fill="currentColor" />
                  {parallelModelIds && parallelModelIds.length > 1
                    ? t("ai.panel.parallel.run", { task: currentTaskLabel })
                    : t("ai.panel.runTask", { defaultValue: "执行{{task}}", task: currentTaskLabel })}
                  <kbd className={styles.runKbd}>{MOD_KEY === "⌘" ? "⌘↵" : "Ctrl ↵"}</kbd>
                </button>
              )}
            </div>
          )}
        </div>

        {/* ══════════ Results column ══════════ */}
        <div className={styles.resultCol}>
          {parallelResult ? (
            <div className={styles.writingResult}>
              <SectionHead
                label={t("ai.panel.resultSection")}
                meta={<span role="status">
                  {t("ai.panel.parallel.completedCount", { done: drafts.filter(readyWritingDraft).length, total: drafts.length })}
                </span>}
                action={<ParallelWritingDetails
                  report={loreReport ? <LoreReportSection report={loreReport} charsPerToken={charsPerToken}
                    onRaiseBudget={raiseLoreBudget} collapseDropped /> : undefined}
                  log={agentLog.length > 0 ? <AgentLog log={agentLog} isRunning={resultRunning} liveOutputText={resultRunning ? output : undefined} onRetry={canRun ? handleRun : undefined} /> : undefined}
                  usage={usage && hasResults ? (
                    <div className={styles.usageBar}>
                      <span>{t("ai.panel.inputTokens", { tokens: usage.inputTokens.toLocaleString() })}</span>
                      <span>{t("ai.panel.outputTokens", { tokens: usage.outputTokens.toLocaleString() })}</span>
                      <span>≈ ${usage.cost.toFixed(5)}</span>
                    </div>
                  ) : undefined}
                  onClear={clearIdleOutput}
                  clearDisabled={writingBusy}
                />}
              />
              <div className={`${styles.writingDraftTabs} with-scrollbar`} role="group" aria-label={t("ai.panel.parallel.versions")}>
                {drafts.map(d => {
                  const status = adoptedDraftId === d.id ? "adopted"
                    : d.stopped ? "stopped"
                    : d.error ? "failed"
                    : !d.done ? "generating"
                    : readyWritingDraft(d) ? "completed" : "empty";
                  return (
                    <button type="button" key={d.id}
                      className={styles.writingDraftTab}
                      aria-pressed={d.id === activeDraft.id}
                      onClick={() => setActiveDraft(d.id)}
                      title={d.parallelModel?.name}
                    >
                      <strong>{d.parallelModel?.name}</strong>
                      <span className={status === "failed" ? styles.draftTabFailed : styles.hintLine}>
                        {t(`ai.panel.parallel.status.${status}`)}
                      </span>
                    </button>
                  );
                })}
              </div>
              {output && activeDraft.error && (
                <details className={styles.writingErrorDetails} key={`error-${activeDraft.id}`}>
                  <summary>{t("ai.panel.parallel.errorDetails")}</summary>
                  <div className={`${styles.writingErrorBody} with-scrollbar`}>
                    <ErrorBlock message={activeDraft.error} onRetry={null} messages={lastMessages} />
                  </div>
                </details>
              )}
              <div className={`${styles.writingReadingPane} with-scrollbar`} ref={parallelOutputRef} onScroll={onParallelOutputScroll}
                key={activeDraft.id} tabIndex={0} role="region" aria-label={activeDraft.parallelModel?.name}>
                {!output && activeDraft.error && <ErrorBlock
                  message={activeDraft.error}
                  onRetry={null}
                  messages={lastMessages}
                />}
                {output ? (
                  <div className={styles.writingProse}>
                    {output}
                    {resultRunning && <span className={styles.cursor}>▌</span>}
                  </div>
                ) : !activeDraft.error && (
                  <div className={styles.writingEmpty} role="status">
                    {resultRunning && <span className={styles.spinner} />}
                    {resultRunning
                      ? (retrievalProgress ? <RetrievalProgressText progress={retrievalProgress} /> : t("ai.panel.thinking"))
                      : t(activeDraft.stopped ? "ai.panel.parallel.status.stopped" : "ai.panel.parallel.status.empty")}
                  </div>
                )}
                {activeDraft.truncated && !activeDraft.error && (
                  <div className={styles.truncatedNotice}>{t("ai.panel.truncatedNotice")}</div>
                )}
              </div>
              <div className={styles.writingResultActions}>
                <div className={styles.writingDestination}>
                  {sourceFilePath && <span className={styles.destination}>
                    {t("ai.panel.parallel.destination", { file: basename(sourceFilePath), target: destination })}
                  </span>}
                  {!!adoptedModel && <span className={styles.hintLine} role="status">
                    {t("ai.panel.parallel.adoptedModel", { model: adoptedModel })}
                  </span>}
                  {!adoptedModel && (outputMismatched && sourceFilePath ? (
                    <span className={styles.truncatedNotice}>
                      {t("ai.panel.outputMismatched", { file: basename(sourceFilePath) })}
                    </span>
                  ) : !parallelTarget && (
                    <span className={styles.truncatedNotice}>{t("ai.panel.parallelTargetUnavailable")}</span>
                  ))}
                </div>
                {!adoptedModel && <button type="button" className={styles.btnPrimary} onClick={handleApply}
                  disabled={!parallelTarget || !readyWritingDraft(activeDraft) || isSettingUp || batchRunning}>
                  {t("ai.panel.parallel.adopt")}
                </button>}
              </div>
            </div>
          ) : <div className={styles.resultScroll}>
            {/* Injection transparency: what lore went into this run and why */}
            {loreReport && (
              <LoreReportSection
                report={loreReport}
                charsPerToken={charsPerToken}
                onRaiseBudget={raiseLoreBudget}
              />
            )}

            {/* Only while 本次任务都批准 is live. Keyed to the running task's own
                controller, which is exactly what aiTaskStore passed as the grant
                key — so the chip goes out by itself when the run ends. */}
            <AutoApproveChip owner={taskAbortController} />

            {/* Pending lore plans + manuscript edits + round-cap questions — the
                loop is blocked on these */}
            {(pendingPlans.length > 0 || pendingApprovals.length > 0
              || pendingTruncations.length > 0 || pendingRoundLimits.length > 0
              || pendingQuestions.length > 0) && (
              <div className={styles.approvals}>
                {pendingPlans.map((p) => (
                  <PlanCard key={p.plan.id} item={p} />
                ))}
                {pendingApprovals.map((p) => (
                  <ApprovalCard key={p.proposal.id} item={p} />
                ))}
                {pendingQuestions.map((p) => (
                  <QuestionCard key={p.id} item={p} />
                ))}
                {pendingTruncations.map((p) => (
                  <TruncationCard key={p.id} item={p} />
                ))}
                {pendingRoundLimits.map((p) => (
                  <RoundLimitCard key={p.id} item={p} />
                ))}
              </div>
            )}

            {/* Execution log: run lifecycle, rounds, tool calls */}
            {(agentLog.length > 0 || error) && (
              <div className={styles.resultSection}>
                {agentLog.length > 0 && (
                  <AgentLog
                    log={agentLog}
                    isRunning={resultRunning}
                    liveOutputText={resultRunning ? output : undefined}
                    onRetry={canRun ? handleRun : undefined}
                    onSwitchModelRetry={canRun && !parallelModelIds ? switchModelAndRetry : undefined}
                    errorExtra={lastMessages && lastMessages.length > 0 ? <ErrorPromptAction messages={lastMessages} /> : undefined}
                  />
                )}
                {/* Band ④ — the plan, when the agent split the work. Read off
                    disk (see TaskPanel.tsx), so it also shows a task resumed
                    from an earlier session. */}
                <TaskPanel
                  projectPath={projectPath}
                  taskId={taskWorkspace?.taskId}
                  revision={taskDocRevision([agentLog])}
                  tokens={sumTokens([agentLog])}
                />
                {error && !agentLog.some((e) => e.kind === "run-error") && (
                  <ErrorBlock
                    message={error}
                    onRetry={canRun ? handleRun : null}
                    onSwitchModel={parallelModelIds ? undefined : switchModelAndRetry}
                    messages={lastMessages}
                  />
                )}
              </div>
            )}

            {/* Waiting for the first token */}
            {resultRunning && !output && (Boolean(retrievalProgress) || agentLog.length === 0) && (
              <div className={styles.thinking}>
                <span className={styles.spinner} />
                {retrievalProgress ? <RetrievalProgressText progress={retrievalProgress} /> : t("ai.panel.thinking")}
              </div>
            )}

            {/* Result */}
            <div className={`${styles.resultSection} ${styles.resultSectionGrow}`}>
              <SectionHead
                label={t("ai.panel.resultSection", { defaultValue: "结果" })}
                action={output ? (
                  <span className={styles.resultActions}>
                    <button className={styles.btnSecondary} disabled={writingBusy} onClick={clearIdleOutput}>
                      {t("ai.panel.clear")}
                    </button>
                    <button
                      className={styles.btnPrimary}
                      onClick={handleApply}
                      disabled={outputMismatched || isSettingUp || batchRunning}
                      title={outputMismatched ? t("ai.panel.outputMismatchedTitle") : undefined}
                    >
                      {replaceRange ? t("ai.panel.replaceSelection") : t("ai.panel.insertToDoc")}
                    </button>
                  </span>
                ) : undefined}
              />
              {drafts.length === 1 && <ModelGroupResponse log={agentLog} running={isRunning} />}
              {/* Draft tabs — only when there is a choice to make. A single-draft
                  run keeps the pane exactly as it was. */}
              {drafts.length > 1 && (
                <div className={styles.draftTabs} role="tablist">
                  {drafts.map((d) => (
                    <button
                      key={d.id}
                      role="tab"
                      aria-selected={d.id === activeDraft?.id}
                      className={`${styles.draftTab} ${d.id === activeDraft?.id ? styles.draftTabActive : ""} ${d.error ? styles.draftTabFailed : ""}`}
                      onClick={() => setActiveDraft(d.id)}
                      title={d.error ?? undefined}
                    >
                      {t("ai.panel.draftLabel", { n: d.index, defaultValue: `版本 ${d.index}` })}
                      {/* Per-draft state, because they finish at different times and
                          an empty tab is otherwise indistinguishable from a failed one. */}
                      {d.error ? (
                        <span className={styles.draftTabMark}>!</span>
                      ) : !d.done ? (
                        <span className={styles.draftSpinner} />
                      ) : null}
                    </button>
                  ))}
                </div>
              )}
              {(() => {
                const singleDraftErrorInLog = drafts.length === 1 && agentLog.some((e) => e.kind === "run-error");
                return (
                  <>
                    {activeDraft?.error && !singleDraftErrorInLog && (
                      <ErrorBlock
                        key={activeDraft.id}
                        message={activeDraft.error}
                        onRetry={canRun ? handleRun : null}
                        onSwitchModel={parallelModelIds ? undefined : switchModelAndRetry}
                        messages={lastMessages}
                      />
                    )}
                    {(!activeDraft?.error || singleDraftErrorInLog) && (output ? (
                      <div className={styles.output} ref={outputRef} key={activeDraft?.id}>
                        {output}
                        {resultRunning && !activeDraft?.done && <span className={styles.cursor}>▌</span>}
                      </div>
                    ) : (
                      <div className={styles.resultEmpty}>
                        <span>{t("ai.panel.resultsPlaceholder")}</span>
                        <span className={styles.resultEmptySub}>
                          {t("ai.panel.resultsPlaceholderSub", {
                            defaultValue: "可对比、替换或插入到文档",
                          })}
                        </span>
                      </div>
                    ))}
                  </>
                );
              })()}
            </div>

            {/* The model hit its max-output length rather than finishing on its
                own — the text above is real, but may stop mid-thought. */}
            {activeDraft?.truncated && !activeDraft.error && (
              <div className={styles.truncatedNotice}>{t("ai.panel.truncatedNotice")}</div>
            )}

            {/* This result was generated against a different document than the
                one now open — applying it here would splice one chapter's
                output into another. Switch back to insert it. */}
            {outputMismatched && sourceFilePath && !adoptedModel && (
              <div className={styles.truncatedNotice}>
                {t("ai.panel.outputMismatched", { file: basename(sourceFilePath) })}
              </div>
            )}
            {/* Token usage for the finished run */}
            {usage && hasResults && (
              <div className={styles.usageBar}>
                <span>{t("ai.panel.inputTokens", { tokens: usage.inputTokens.toLocaleString() })}</span>
                <span>{t("ai.panel.outputTokens", { tokens: usage.outputTokens.toLocaleString() })}</span>
                <span>≈ ${usage.cost.toFixed(5)}</span>
              </div>
            )}
          </div>}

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
