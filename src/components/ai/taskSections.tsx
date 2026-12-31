import { useActiveChatModel } from "./useActiveChatModel";
import { ForecastRing } from "./ForecastRing";
import { GenerateDialog } from "./GenerateDialog";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Layers, X } from "lucide-react";
import { usePlannedLimits } from "./usePlannedLimits";
import { useAiTaskStore } from "../../stores/aiTaskStore";
import { useAppStore, LORE_BUDGET_MIN, LORE_BUDGET_MAX, LORE_BUDGET_OPTIONS } from "../../stores/appStore";
import { useEditorStore } from "../../stores/editorStore";
import { useMemoryStore } from "../../stores/memoryStore";
import { useSectionLabel, useTerms } from "../../stores/projectStore";
import { type LoreEntity } from "../../lib/lore";
import { MEMORY_MIN_DOC_CHARS, MEMORY_SUGGEST_THRESHOLD_CHARS } from "../../lib/context/memory";
import { STATIC_LORE_BUDGET_MAX_TOKENS } from "../../lib/context/budget";
import { type ContextForecast, type ForecastSegmentKey } from "../../lib/context/forecast";
import styles from "./AiPanel.module.css";
import { formatBudget } from "./taskLabels";

/** Small uppercase section heading with an optional right-aligned meta slot. */
export function SectionHead({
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
export function ContextAllocation({ forecast, contextSize, modelName }: {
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
export function MemorySection({ detailSpan, appendMode }: { detailSpan: number; appendMode: boolean }) {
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
export function ExtraSection({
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
export function LoreSection({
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
