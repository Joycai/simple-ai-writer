/**
 * 取材范围（scope）的三个部件：单行骑缝带、筛选行按钮、以及专注的多选切换弹层。
 *
 * 与普通筛选的分界写在形制里：**3px double 的骑缝带只属于围栏**，
 * 弹层与触发器样式严格对齐全站 Select / ContextMenu 与主题令牌。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, HelpCircle, Search, Sparkles } from "lucide-react";
import {
  UNGROUPED,
  collectionViews,
  concreteScopeCollections,
  scopeHas,
  scopeLoreIndex,
  toggleScope,
  ungroupedCount,
  loreEntityCount,
  type LoreIndex,
  type LoreScope,
} from "../../../lib/lore";
import styles from "./collections.module.css";

function useScopeSummary(scope: LoreScope): { label: string; title: string } {
  const { t } = useTranslation();
  if (!scope || scope.length === 0) {
    const all = t("lore.collections.all");
    return { label: all, title: all };
  }
  const parts = concreteScopeCollections(scope);
  if (scopeHas(scope, UNGROUPED)) parts.push(t("lore.collections.ungrouped"));
  const title = parts.join(" · ");
  if (parts.length <= 1) return { label: parts[0] ?? title, title };
  return {
    label: t("lore.collections.scope.summary", { first: parts[0], n: parts.length - 1 }),
    title,
  };
}

const SEARCH_AFTER = 6;

export interface ScopeMenuAnchor {
  x: number;
  y: number;
  /** 从下往上展开（AI 面板窄栏在底部时）。 */
  above?: boolean;
}

/**
 * 极简多选「AI 取材范围」弹层（LoreWall 与 AI 侧栏共用）。
 */
export function ScopeMenu({
  index,
  declared,
  scope,
  anchor,
  variant = "wall",
  syncLabel,
  onSyncFromFilter,
  onPick,
  onClose,
}: {
  index: LoreIndex;
  declared: string[];
  scope: LoreScope;
  anchor: ScopeMenuAnchor;
  variant?: "wall" | "narrow";
  syncLabel?: string;
  onSyncFromFilter?: () => void;
  onPick: (scope: LoreScope) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const rows = useMemo(() => collectionViews(index, declared), [index, declared]);
  const total = loreEntityCount(index);
  const unfiled = ungroupedCount(index);
  const candidates = loreEntityCount(scopeLoreIndex(index, scope));
  const pickedCount = scope?.length ?? 0;

  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean } | null>(null);

  const narrow = variant === "narrow";
  const needsFilter = rows.length > SEARCH_AFTER;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows;
  }, [rows, query]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(Math.max(margin, anchor.x), window.innerWidth - rect.width - margin);
    const fitsBelow = anchor.y + rect.height + margin <= window.innerHeight;
    const up = Boolean(anchor.above) || !fitsBelow;
    const top = anchor.above
      ? Math.max(margin, anchor.y - rect.height)
      : fitsBelow
        ? anchor.y
        : Math.max(margin, window.innerHeight - rect.height - margin);
    setPos({ left, top, up });
  }, [anchor.x, anchor.y, anchor.above, filtered.length, syncLabel]);

  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.("[data-lore-menu-trigger]")) return;
      if (!ref.current?.contains(target)) onClose();
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onClose(); };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const toggle = (name: string) => onPick(toggleScope(scope, name));
  const setAll = () => onPick(null);

  const statusText = scope === null
    ? t("lore.collections.scope.allShort")
    : t("lore.collections.scope.unionCount", { picked: pickedCount, n: candidates });

  return createPortal(
    <div
      ref={ref}
      className={`${styles.ddMenu} ${pos?.up ? styles.ddMenuUp : ""}`}
      style={{
        width: narrow ? 268 : 272,
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
      role="listbox"
      aria-multiselectable="true"
      aria-label={t("lore.collections.scope.label")}
    >
      {needsFilter ? (
        <div className={styles.ddSearch}>
          <Search size={12} className={styles.ddSearchIcon} strokeWidth={1.8} />
          <input
            className={styles.ddSearchInput}
            autoFocus
            value={query}
            placeholder={t("lore.collections.scope.filter")}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className={`${styles.ddSearchMeta} ${scope !== null ? styles.ddSearchMetaActive : ""}`}>
            {statusText}
          </span>
        </div>
      ) : (
        <div className={styles.ddTitleRow}>
          <span className={styles.ddTitleText}>{t("lore.collections.scope.label")}</span>
          <span className={`${styles.ddSearchMeta} ${scope !== null ? styles.ddSearchMetaActive : ""}`}>
            {statusText}
          </span>
        </div>
      )}

      <div className={`${styles.ddList} with-scrollbar`}>
        {/* 「全部」复位行 */}
        <button
          type="button"
          className={`${styles.ddRowBtn} ${scope === null ? styles.ddRowActive : ""}`}
          role="option"
          aria-selected={scope === null}
          onClick={setAll}
        >
          <span className={styles.ddRowCheck}>
            {scope === null && <Check size={12} strokeWidth={2.2} />}
          </span>
          <span className={styles.ddRowName}>{t("lore.collections.all")}</span>
          <span className={styles.ddRowSub}>{t("lore.collections.scope.allShort")}</span>
          <span className={styles.ddRowCountStatic}>{total}</span>
        </button>

        {rows.length > 0 && <div className={styles.ddDivider} />}

        {query.trim() && filtered.length === 0 && (
          <div className={styles.ddEmpty}>{t("lore.collections.menu.noMatch")}</div>
        )}

        {filtered.map((row) => {
          const active = scopeHas(scope, row.name);
          return (
            <button
              type="button"
              key={row.name}
              className={`${styles.ddRowBtn} ${active ? styles.ddRowActive : ""}`}
              onClick={() => toggle(row.name)}
              role="option"
              aria-selected={active}
            >
              <span className={`${styles.dot} ${active ? styles.dotOn : ""}`}>
                {active ? "✓" : ""}
              </span>
              <span className={styles.ddRowName} title={row.name}>{row.name}</span>
              <span className={styles.ddRowCountStatic}>{row.count}</span>
            </button>
          );
        })}
      </div>

      {/* 吸底固定的「未归集」复选行 */}
      <div className={styles.ddPinned}>
        {(() => {
          const active = scopeHas(scope, UNGROUPED);
          return (
            <button
              type="button"
              className={`${styles.ddRowBtn} ${active ? styles.ddRowActive : ""}`}
              onClick={() => toggle(UNGROUPED)}
              role="option"
              aria-selected={active}
            >
              <span className={`${styles.dot} ${active ? styles.dotDashedOn : styles.dotDashed}`}>
                {active ? "✓" : ""}
              </span>
              <span className={`${styles.ddRowName} ${styles.ddRowGhost}`}>
                {t("lore.collections.ungrouped")}
              </span>
              <span className={styles.ddRowCountStatic}>{unfiled}</span>
            </button>
          );
        })()}
      </div>

      {syncLabel && onSyncFromFilter && (
        <div className={styles.ddSyncRow}>
          <button
            type="button"
            className={styles.ddFootAccent}
            onClick={() => {
              onSyncFromFilter();
              onClose();
            }}
          >
            {syncLabel}
          </button>
        </div>
      )}

      <div className={styles.ddFootNote}>
        <span>{t("lore.collections.scope.passesConcise")}</span>
      </div>
    </div>,
    document.body,
  );
}

/** 筛选行右侧的 AI 取材范围按钮：与集合筛选按钮统一高度与实线语义。 */
export function ScopeButton({
  scope,
  open = false,
  onOpen,
}: {
  scope: LoreScope;
  open?: boolean;
  onOpen: (anchor: ScopeMenuAnchor) => void;
}) {
  const { t } = useTranslation();
  const summary = useScopeSummary(scope);
  return (
    <button
      type="button"
      data-lore-menu-trigger
      aria-expanded={open}
      className={`${styles.filterTrigger} ${scope !== null ? styles.filterTriggerActive : ""} ${open ? styles.filterTriggerOpen : ""}`}
      onClick={(ev) => {
        const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        onOpen({ x: r.right - 272, y: r.bottom + 4 });
      }}
      title={summary.title}
    >
      <Sparkles size={12} strokeWidth={1.7} className={styles.filterTriggerIcon} />
      <span className={styles.filterTriggerLabel}>{t("lore.collections.scope.shortLabel")}</span>
      <span className={styles.filterTriggerSep}>·</span>
      <span className={styles.filterTriggerValue}>{summary.label}</span>
      <ChevronDown size={12} strokeWidth={1.8} className={styles.filterTriggerCaret} />
    </button>
  );
}

/**
 * 紧凑单行骑缝带。只在取材范围生效时渲染。
 */
export function ScopeBand({
  index,
  scope,
  variant = "wall",
  onlyInScope,
  onToggleOnlyInScope,
  onSwitch,
  onReset,
}: {
  index: LoreIndex;
  scope: LoreScope;
  variant?: "wall" | "narrow";
  onlyInScope?: boolean;
  onToggleOnlyInScope?: () => void;
  onSwitch: (anchor: ScopeMenuAnchor) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const summary = useScopeSummary(scope);
  const inScope = loreEntityCount(scopeLoreIndex(index, scope));
  const narrow = variant === "narrow";

  if (narrow) {
    return (
      <button
        type="button"
        data-lore-menu-trigger
        className={`${styles.band} ${styles.bandNarrow}`}
        style={{ width: "100%", cursor: "pointer" }}
        onClick={(ev) => {
          const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
          onSwitch({ x: r.left, y: r.bottom + 4 });
        }}
      >
        <span className={styles.bandEyebrow}>{t("lore.collections.scope.label")}</span>
        <span className={styles.bandName} title={summary.title}>{summary.label}</span>
        <span className={styles.bandCount}>{inScope}</span>
        <span style={{ flex: 1 }} />
        <ChevronDown size={12} strokeWidth={1.8} className={styles.bandCaret} />
      </button>
    );
  }

  return (
    <div className={styles.band}>
      <span className={styles.bandEyebrow}>{t("lore.collections.scope.label")}</span>
      <span className={styles.bandRule} />
      <span className={styles.bandName} title={summary.title}>{summary.label}</span>
      <span className={styles.bandCount}>{t("lore.collections.scope.candidates", { n: inScope })}</span>
      <span
        className={styles.bandHelp}
        title={t("lore.collections.scope.passes")}
        aria-label={t("lore.collections.scope.passes")}
      >
        <HelpCircle size={12} strokeWidth={1.8} />
      </span>
      <span style={{ flex: 1 }} />
      {onToggleOnlyInScope && (
        <button type="button" className={styles.bandLink} onClick={onToggleOnlyInScope}>
          {onlyInScope ? t("lore.collections.scope.showAll") : t("lore.collections.scope.onlyInScope")}
        </button>
      )}
      <button
        type="button"
        data-lore-menu-trigger
        className={styles.bandLink}
        onClick={(ev) => {
          const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
          onSwitch({ x: r.right - 272, y: r.bottom + 4 });
        }}
      >
        {t("lore.collections.scope.adjust")}
      </button>
      <button type="button" className={styles.bandReset} onClick={onReset}>
        {t("lore.collections.scope.reset")}
      </button>
    </div>
  );
}
