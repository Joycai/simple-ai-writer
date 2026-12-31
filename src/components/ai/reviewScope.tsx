import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, X } from "lucide-react";
import { useTerms, useProjectStore } from "../../stores/projectStore";
import { useAppStore } from "../../stores/appStore";
import { useAiStore } from "../../stores/aiStore";
import { useActiveChat } from "../../stores/agentStore";
import { useLoreStore } from "../../stores/loreStore";
import { useMemoryStore } from "../../stores/memoryStore";
import { forecastReview, useConsistencyStore } from "../../stores/consistencyStore";
import { MAX_WINDOWS, REVIEW_CONCURRENCY, type ReviewPlan, type ReviewSegmentKey } from "../../lib/consistency/budget";
import { resolveReviewScope, samePin, type ReviewScope } from "../../lib/consistency/scope";
import type { LorePin } from "../../lib/context/loreSelect";
import {
  UNGROUPED,
  collectionViews,
  concreteScopeCollections,
  loreEntityCount,
  scopeHas,
  scopeLoreIndex,
  type LoreEntity,
  type LoreIndex,
} from "../../lib/lore";
import { categoryLabel, findCategory } from "../../lib/profile";
import { baseName } from "../../lib/paths";
import { GenerateDialog } from "./GenerateDialog";
import styles from "./ConsistencyCheck.module.css";
import { formatChars, formatTokens } from "./reviewFormat";

export const ALL = "__all__";
export const TIMELINE = "timeline";

export function entityByDir(index: LoreIndex, dirPath: string): LoreEntity | undefined {
  for (const list of Object.values(index)) {
    const hit = (list ?? []).find((e) => e.dirPath === dirPath);
    if (hit) return hit;
  }
  return undefined;
}

// ─── Settings: the form ───────────────────────────────────────────────────────

export function SettingsForm({ docText, filePath, locked }: { docText: string; filePath: string; locked: boolean }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const scope = useConsistencyStore(s => s.scope);
  const focus = useConsistencyStore(s => s.focus);
  const setScope = useConsistencyStore(s => s.setScope);
  const setFocus = useConsistencyStore(s => s.setFocus);
  const report = useConsistencyStore(s => s.report);
  const settingsOpen = useConsistencyStore(s => s.settingsOpen);
  const setSettingsOpen = useConsistencyStore(s => s.setSettingsOpen);
  const index = useLoreStore(s => s.index);
  const declared = useProjectStore(s => s.collections);
  const [draft, setDraft] = useState<ReviewScope | null>(null);
  const resolved = useMemo(() => resolveReviewScope(scope, index, declared), [scope, index, declared]);
  const draftResolved = draft ? resolveReviewScope(draft, index, declared) : null;
  const { first, more } = useScopeLabel(scope);
  const changed = report && (JSON.stringify(report.scope) !== JSON.stringify(scope) || report.focus !== focus);
  return <>
    <div className={styles.docLine}>
      <span>{t("ai.consistency.docLead", { doc: terms.doc })}</span>
      <strong className={styles.docName} title={filePath}>{baseName(filePath)}</strong>
      <span className={styles.docMeta}>{t("ai.consistency.docChars", { n: formatChars(docText.length) })}</span>
    </div>
    <button className={styles.configToggle} onClick={() => setSettingsOpen(!settingsOpen)} aria-expanded={settingsOpen}>
      {t("ai.consistency.workspace.config")} · {first}{more > 0 ? ` +${more}` : ""} <ChevronDown size={12} />
    </button>
    <div className={`${styles.configBody} ${settingsOpen ? "" : styles.configCollapsed}`}>
      <fieldset disabled={locked} className={styles.configCard}>
        <legend>{t("ai.consistency.workspace.config")}</legend>
        <div className={styles.sectionHead}><span className={styles.sectionLabel}>{t("ai.consistency.range")}</span>
          <span className={styles.sectionMeta}><ScopeMeta scope={resolved.effective} index={index} declared={declared} /></span></div>
        <button className={styles.rangeTrigger} onClick={() => setDraft(scope)}>
          <span>{first}{more > 0 ? ` +${more}` : ""}</span><span>{t("ai.consistency.workspace.change")} <ChevronDown size={12} /></span>
        </button>
        <label className={styles.focusLabel}>{t("ai.consistency.focus")}
          <textarea className={styles.focusInput} value={focus} onChange={e => setFocus(e.target.value)}
            placeholder={t("ai.consistency.focusPlaceholder")} rows={4} />
        </label>
        <p className={styles.hint}>{t("ai.consistency.focusMeta")}</p>
        {locked && <p className={styles.hint}>{t("ai.consistency.lockedNote")}</p>}
      </fieldset>
      <p className={styles.hint}>{t("ai.consistency.workspace.readOnly")}</p>
      {changed && <p className={styles.settingsWarn}>{t("ai.consistency.workspace.changed")}</p>}
    </div>
    {draft && draftResolved && !locked && <GenerateDialog title={t("ai.consistency.range")} onClose={() => setDraft(null)}>
      <RangeControl scope={draft} resolved={draftResolved} index={index} declared={declared} onChange={setDraft} onNavigate={() => setDraft(null)} />
      <div className={styles.actions}><button className={styles.btnGhost} onClick={() => setDraft(null)}>{t("common.cancel")}</button>
        <button className={styles.btnPrimary} disabled={draft.kind !== "all" && draftResolved.effective.kind === "all"}
          onClick={() => { setScope(draft); setDraft(null); }}>{t("common.save")}</button></div>
    </GenerateDialog>}
  </>;
}

export function useReviewForecast(docText: string, scope: ReviewScope): ReviewPlan {
  const models = useAiStore((s) => s.models);
  const modelGroups = useAiStore((s) => s.modelGroups);
  const activeModelId = useAiStore((s) => s.activeModelId);
  const subAgents = useAiStore((s) => s.subAgents);
  const disabled = useActiveChat((c) => c.disabledSubAgents);
  const utilization = useAppStore((s) => s.contextUtilization);
  const memory = useMemoryStore((s) => s.memory);
  const index = useLoreStore((s) => s.index);
  // Only the length is a dependency: the forecast reads the text for its
  // chars-per-token sample, and re-planning on every keystroke would be waste.
  const docChars = docText.length;
  return useMemo(
    () => forecastReview(docText, scope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docChars, scope, models, modelGroups, activeModelId, subAgents, disabled, utilization, memory, index],
  );
}

/** The one-line summary in the range section's head — 已勾 2 · 39 条候选. */
function ScopeMeta({ scope, index, declared }: { scope: ReviewScope; index: LoreIndex; declared: string[] }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const fence = useLoreStore((s) => s.scope);
  if (scope.kind === "all") {
    return <>{t("ai.consistency.candidates", { defaultValue: "{{n}} 条候选", n: loreEntityCount(scopeLoreIndex(index, fence)) })}</>;
  }
  if (scope.kind === "collections") {
    const n = loreEntityCount(scopeLoreIndex(index, scope.names));
    return (
      <>
        {t("ai.consistency.pickedCollections", { defaultValue: "已勾 {{picked}} · {{n}} 条候选", picked: scope.names.length, n })}
      </>
    );
  }
  void declared;
  return <>{t("ai.consistency.pinnedCount", { defaultValue: "{{n}} 条{{entry}}", n: scope.pins.length, entry: terms.entry })}</>;
}

function RangeControl({ scope, resolved, index, declared, onChange, onNavigate }: {
  scope: ReviewScope;
  resolved: ReturnType<typeof resolveReviewScope>;
  index: LoreIndex;
  declared: string[];
  onChange: (scope: ReviewScope) => void;
  onNavigate: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = useTerms();
  const fence = useLoreStore((s) => s.scope);
  const setMainView = useAppStore((s) => s.setMainView);
  const [collectionSearch, setCollectionSearch] = useState("");

  const views = useMemo(() => collectionViews(index, declared), [index, declared]);
  const countOf = (name: string) =>
    name === UNGROUPED ? loreEntityCount(scopeLoreIndex(index, [UNGROUPED])) : views.find((v) => v.name === name)?.count ?? 0;

  const pick = (kind: ReviewScope["kind"]) => {
    if (kind === scope.kind) return;
    onChange(kind === "all" ? { kind: "all" } : kind === "collections" ? { kind: "collections", names: [] } : { kind: "entries", pins: [] });
  };

  const fenceLabel = fence
    ? [...concreteScopeCollections(fence), ...(scopeHas(fence, UNGROUPED) ? [t("lore.collections.ungrouped")] : [])].join(" · ")
    : t("lore.collections.all");
  const total = loreEntityCount(index);
  const fenced = loreEntityCount(scopeLoreIndex(index, fence));

  return (
    <div className={styles.rangeBody}>
      <div className={styles.segmented} role="tablist">
        {(["all", "collections", "entries"] as const).map((k) => (
          <button
            key={k}
            role="tab"
            aria-selected={scope.kind === k}
            className={`${styles.segment} ${scope.kind === k ? styles.segmentActive : ""}`}
            onClick={() => pick(k)}
          >
            {k === "all"
              ? t("ai.consistency.rangeAll", { defaultValue: "全部" })
              : k === "collections"
                ? t("ai.consistency.rangeCollections", { defaultValue: "集合" })
                : t("ai.consistency.rangeEntries", { defaultValue: "{{entry}}", entry: terms.entry })}
          </button>
        ))}
      </div>

      {scope.kind === "all" && (
        <div className={styles.hint}>
          {t("ai.consistency.followFence", { defaultValue: "跟随取材范围：" })}
          <b>{fenceLabel}</b>
          {" · "}
          <b>{fenced}</b>
          {fence && fenced !== total
            ? ` ${t("ai.consistency.notAllOf", { defaultValue: "条 —— 不是{{kb}}的全部 {{total}} 条", kb: terms.kb, total })}`
            : ` ${t("ai.consistency.entriesUnit", { defaultValue: "条" })}`}
          {"  "}
          <button className={styles.hintLink} onClick={() => { onNavigate(); setMainView("lore-wall"); }}>
            {t("ai.consistency.changeInKb", { defaultValue: "在{{kb}}里改 →", kb: terms.kb })}
          </button>
        </div>
      )}

      {scope.kind === "collections" && (
        <>
          <div className={styles.chipRow}>
            {scope.names.map((name) => {
              const stale = resolved.staleCollections.includes(name);
              return (
                <span key={name} className={`${styles.chip} ${stale ? styles.chipStale : ""}`}>
                  {name === UNGROUPED ? t("lore.collections.ungrouped") : name}
                  {!stale && <span className={styles.chipCount}>{countOf(name)}</span>}
                  <button
                    className={styles.chipX}
                    aria-label={t("ai.consistency.removeChip", { defaultValue: "移除" })}
                    onClick={() => onChange({ kind: "collections", names: scope.names.filter((n) => n !== name) })}
                  >
                    <X size={10} />
                  </button>
                </span>
              );
            })}
          </div>
          {resolved.staleCollections.length > 0 && (
            <StaleLine
              n={resolved.staleCollections.length}
              text={t("ai.consistency.staleCollections", { defaultValue: "条失效 · 集合已删除，不会计入" })}
              onPurge={() => onChange(resolved.effective.kind === "collections" ? resolved.effective : { kind: "collections", names: [] })}
            />
          )}
          <input type="search" className={styles.pickerInput} value={collectionSearch}
            aria-label={t("ai.consistency.workspace.searchCollections")} placeholder={t("ai.consistency.workspace.searchCollections")}
            onChange={e => setCollectionSearch(e.target.value)} />
          <div className={styles.collectionOptions}>
            {[...views.map(view => view.name), UNGROUPED].filter((name, i, all) => all.indexOf(name) === i)
              .filter(name => (name === UNGROUPED ? t("lore.collections.ungrouped") : name).toLowerCase().includes(collectionSearch.toLowerCase()))
              .map(name => <label key={name}><input type="checkbox" checked={scope.names.includes(name)}
                onChange={e => onChange({ kind: "collections", names: e.target.checked ? [...scope.names, name] : scope.names.filter(n => n !== name) })} />
                {name === UNGROUPED ? t("lore.collections.ungrouped") : name} <span>{countOf(name)}</span></label>)}
          </div>
        </>
      )}

      {scope.kind === "entries" && (
        <>
          <div className={styles.chipRow}>
            {scope.pins.map((pin) => {
              const stale = resolved.stalePins.some((s) => samePin(s.pin, pin));
              const entity = entityByDir(index, pin.dirPath);
              const facet = pin.facetFile ? entity?.facets.find((f) => f.file === pin.facetFile)?.title ?? pin.facetFile.replace(/\.md$/i, "") : null;
              const label = entity?.name ?? pin.dirPath.split(/[\\/]/).pop();
              return (
                <span key={`${pin.dirPath}#${pin.facetFile ?? ""}`} className={`${styles.chip} ${stale ? styles.chipStale : ""}`}>
                  @{label}{facet ? ` · ${facet}` : ""}
                  <button
                    className={styles.chipX}
                    aria-label={t("ai.consistency.removeChip", { defaultValue: "移除" })}
                    onClick={() => onChange({ kind: "entries", pins: scope.pins.filter((p) => !samePin(p, pin)) })}
                  >
                    <X size={10} />
                  </button>
                </span>
              );
            })}
            <EntryPicker
              index={index}
              pinned={scope.pins}
              categoryLabel={(id) => { const c = findCategory(id); return c ? categoryLabel(c, isZh) : id; }}
              onPick={(pin) => onChange({ kind: "entries", pins: [...scope.pins, pin] })}
            />
          </div>
          {resolved.stalePins.length > 0 && (
            <StaleLine
              n={resolved.stalePins.length}
              text={t("ai.consistency.stalePins", { defaultValue: "条失效 · {{entry}}被移走或删除，不会计入", entry: terms.entry })}
              onPurge={() => onChange(resolved.effective.kind === "entries" ? resolved.effective : { kind: "entries", pins: [] })}
            />
          )}
        </>
      )}
    </div>
  );
}

function StaleLine({ n, text, onPurge }: { n: number; text: string; onPurge: () => void }) {
  const { t } = useTranslation();
  return (
    <div className={styles.staleLine}>
      <b>{n}</b> {text}
      <button className={`${styles.btnGhost} ${styles.btnSmall}`} onClick={onPurge}>
        {t("ai.consistency.purgeStale", { defaultValue: "剔除失效项" })}
      </button>
    </div>
  );
}

/** Entries picker: an input that lists entries and their facets as you type. */
function EntryPicker({ index, pinned, categoryLabel: label, onPick }: {
  index: LoreIndex;
  pinned: LorePin[];
  categoryLabel: (id: string) => string;
  onPick: (pin: LorePin) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);

  type Row = { pin: LorePin; name: string; facet: string | null; category: string; taken: boolean };
  const rows = useMemo<Row[]>(() => {
    const q = query.trim().toLowerCase();
    const out: Row[] = [];
    for (const list of Object.values(index)) {
      for (const e of list ?? []) {
        const hit = !q || e.name.toLowerCase().includes(q) || e.aliases?.some((a) => a.toLowerCase().includes(q));
        if (!hit) continue;
        const base: LorePin = { dirPath: e.dirPath, facetFile: null };
        out.push({ pin: base, name: e.name, facet: null, category: e.category, taken: pinned.some((p) => samePin(p, base)) });
        for (const f of e.facets ?? []) {
          const pin: LorePin = { dirPath: e.dirPath, facetFile: f.file };
          out.push({ pin, name: e.name, facet: f.title, category: e.category, taken: pinned.some((p) => samePin(p, pin)) });
        }
        if (out.length >= 40) return out;
      }
    }
    return out;
  }, [index, query, pinned]);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent) => { if (!wrapRef.current?.contains(ev.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open]);

  const choose = (row: Row) => {
    if (row.taken) return;
    onPick(row.pin);
    setQuery("");
    setActive(0);
  };

  return (
    <div className={styles.pickerWrap} ref={wrapRef} style={{ minWidth: 160, flex: 1 }}>
      <input
        className={styles.pickerInput}
        value={query}
        placeholder={t("ai.consistency.addEntry", { defaultValue: "＋ 添加" })}
        onFocus={() => setOpen(true)}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); setActive(0); }}
        onKeyDown={(e) => {
          if (!open) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(rows.length - 1, i + 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
          else if (e.key === "Enter") { e.preventDefault(); if (rows[active]) choose(rows[active]); }
          else if (e.key === "Escape") { setOpen(false); }
        }}
      />
      {open && rows.length > 0 && (
        <div className={styles.pickerList} role="listbox">
          {rows.map((row, i) => (
            <button
              key={`${row.pin.dirPath}#${row.pin.facetFile ?? ""}`}
              className={`${styles.pickerItem} ${i === active ? styles.pickerItemActive : ""}`}
              disabled={row.taken}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(row)}
            >
              <span className={styles.pickerName}>{row.name}</span>
              {row.facet && <span className={styles.pickerFacet}>· {row.facet}</span>}
              <span className={styles.pickerCat}>{label(row.category)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Allocation bar ───────────────────────────────────────────────────────────

const SEGMENT_LABELS: Record<ReviewSegmentKey, { key: string; fallback: string }> = {
  system: { key: "ai.panel.allocSystem", fallback: "系统+工具" },
  input:  { key: "ai.consistency.allocInput", fallback: "原文" },
  lore:   { key: "ai.panel.allocLore", fallback: "{{entry}}" },
  memory: { key: "ai.panel.allocMemory", fallback: "前情" },
  free:   { key: "ai.panel.allocFree", fallback: "余量" },
};

export function Allocation({ plan, docChars }: { plan: ReviewPlan; docChars: number }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const label = (key: ReviewSegmentKey) => t(SEGMENT_LABELS[key].key, { defaultValue: SEGMENT_LABELS[key].fallback, entry: terms.entry });
  const tk = (chars: number) => formatTokens(Math.round(chars / plan.charsPerToken));

  return (
    <div className={styles.section}>
      <div className={styles.sectionHead}>
        <span className={styles.sectionLabel}>{t("ai.panel.contextAllocation", { defaultValue: "上下文分配" })}</span>
        <span className={styles.sectionRule} />
        <span className={styles.sectionMeta}>
          {plan.assumed
            ? t("ai.consistency.unknownWindow", { defaultValue: "未知窗口" })
            : t("ai.consistency.allocMeta", {
                defaultValue: "本次 {{n}} 段 · 并行 {{parallel}} · 每段 ≤ {{tk}} tk",
                n: plan.windowCount,
                parallel: Math.min(REVIEW_CONCURRENCY, plan.windowCount),
                tk: formatTokens(plan.perWindowTokens),
              })}
        </span>
      </div>

      {plan.assumed ? (
        <div className={styles.allocNote}>
          {t("ai.consistency.unknownWindowNote", {
            defaultValue: "这个模型没有声明上下文大小，不能预估段数。将按 {{tk}} 假定值切段；在模型编辑里填上窗口大小，这里就会画条。",
            tk: formatTokens(plan.ceilingTokens),
          })}
        </div>
      ) : (
        <>
          <div className={styles.allocBar}>
            {plan.segments.map((seg) => seg.chars > 0 && (
              <span
                key={seg.key}
                className={`${styles.allocSeg} ${styles[`allocSeg_${seg.key}`]}`}
                style={{ flexGrow: seg.chars }}
                title={`${label(seg.key)} ≈ ${tk(seg.chars)} tk`}
              />
            ))}
          </div>
          <div className={styles.allocLegend}>
            {plan.segments.map((seg) => (
              <span key={seg.key} className={styles.allocLegendItem}>
                <span className={`${styles.allocSwatch} ${styles[`allocSeg_${seg.key}`]}`} />
                {label(seg.key)}
                <span className={styles.allocLegendValue}>{tk(seg.chars)}</span>
              </span>
            ))}
          </div>
          <div className={styles.allocNote}>
            {plan.windowCount > 1
              ? t("ai.consistency.allocSplitNote", {
                  defaultValue: "{{doc}} {{chars}} 字一次装不下，按每段 ≤ {{tk}} tk 切成 {{n}} 段并行核对。缩小范围、或换更大窗口的模型，段数会变。",
                  doc: terms.doc, chars: formatChars(docChars), tk: formatTokens(plan.perWindowTokens), n: plan.windowCount,
                })
              : t("ai.consistency.allocOneNote", {
                  defaultValue: "{{doc}} {{chars}} 字一次装得下，一个运行核对全文。",
                  doc: terms.doc, chars: formatChars(docChars),
                })}
            {plan.uncheckedChars > 0 && (
              <> {t("ai.consistency.allocCapNote", {
                defaultValue: "超过 {{max}} 段上限，后 {{n}} 字不会核对。",
                max: MAX_WINDOWS, n: formatChars(plan.uncheckedChars),
              })}</>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ─── Settings: the folded line ────────────────────────────────────────────────

export function useScopeLabel(scope: ReviewScope): { first: string; more: number } {
  const { t } = useTranslation();
  const index = useLoreStore((s) => s.index);
  const fence = useLoreStore((s) => s.scope);
  if (scope.kind === "all") {
    const fenceLabel = fence ? concreteScopeCollections(fence)[0] ?? t("lore.collections.ungrouped") : null;
    return {
      first: fenceLabel
        ? t("ai.consistency.allFollowing", { defaultValue: "全部 · 跟随 {{name}}", name: fenceLabel })
        : t("ai.consistency.rangeAll", { defaultValue: "全部" }),
      more: fence ? Math.max(0, fence.length - 1) : 0,
    };
  }
  if (scope.kind === "collections") {
    const first = scope.names[0];
    return { first: first === UNGROUPED ? t("lore.collections.ungrouped") : first ?? "—", more: Math.max(0, scope.names.length - 1) };
  }
  const first = scope.pins[0];
  const name = first ? entityByDir(index, first.dirPath)?.name ?? first.dirPath.split(/[\\/]/).pop() : "—";
  return { first: `@${name}`, more: Math.max(0, scope.pins.length - 1) };
}
