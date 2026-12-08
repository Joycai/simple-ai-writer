/**
 * 取材范围（scope）的三个部件：单行骑缝带、筛选行按钮、以及供 AI 侧栏使用的切换弹层。
 *
 * 与普通筛选的分界写在样式里：**3px double 的骑缝线只属于围栏**，
 * 分类 chips 和集合浏览筛选永远不产生它。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { HelpCircle, Search } from "lucide-react";
import {
  UNGROUPED,
  collectionBreakdown,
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
import { categoryLabel, findCategory } from "../../../lib/profile";
import styles from "./collections.module.css";

/**
 * 取材范围的一句话摘要，供按钮与骑缝带显示。
 *   null            → 全部
 *   ["小说A"]        → 小说A
 *   ["小说A","共享"] → 小说A ＋1（title 列全名）
 */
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

function useCollectionRows(index: LoreIndex, declared: string[], isZh: boolean) {
  return useMemo(() => {
    const views = collectionViews(index, declared);
    return views.map((v) => ({
      ...v,
      breakdown: collectionBreakdown(index, v.name)
        .map(({ category, count }) => {
          const cat = findCategory(category);
          return `${cat ? categoryLabel(cat, isZh) : category} ${count}`;
        })
        .join(" · "),
    }));
  }, [index, declared, isZh]);
}

/**
 * AI 面板 / 对话侧使用的取材范围切换弹层（多选并集）。
 */
export function ScopeMenu({
  index,
  declared,
  scope,
  anchor,
  variant = "wall",
  onPick,
  onManage,
  onClose,
}: {
  index: LoreIndex;
  declared: string[];
  scope: LoreScope;
  anchor: ScopeMenuAnchor;
  variant?: "wall" | "narrow";
  onPick: (scope: LoreScope) => void;
  onManage?: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const rows = useCollectionRows(index, declared, isZh);
  const total = loreEntityCount(index);
  const unfiled = ungroupedCount(index);
  const candidates = loreEntityCount(scopeLoreIndex(index, scope));
  const pickedCount = scope?.length ?? 0;
  const memberParts = [
    ...rows.filter((r) => scopeHas(scope, r.name)).map((r) => r.count),
    ...(scopeHas(scope, UNGROUPED) ? [unfiled] : []),
  ];
  const memberships = memberParts.reduce((a, b) => a + b, 0);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const narrow = variant === "narrow";
  const needsFilter = rows.length > SEARCH_AFTER;
  const filtered = query.trim()
    ? rows.filter((r) => r.name.toLowerCase().includes(query.trim().toLowerCase()))
    : rows;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(Math.max(margin, anchor.x), window.innerWidth - rect.width - margin);
    const top = anchor.above
      ? Math.max(margin, anchor.y - rect.height)
      : Math.min(anchor.y, window.innerHeight - rect.height - margin);
    setPos({ left, top: Math.max(margin, top) });
  }, [anchor.x, anchor.y, anchor.above, filtered.length]);

  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      if (!ref.current?.contains(ev.target as Node)) onClose();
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

  return createPortal(
    <div
      ref={ref}
      className={styles.menu}
      style={{
        width: narrow ? 300 : 360,
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
      role="listbox"
    >
      <div className={styles.menuHead}>
        <div className={styles.menuHeadRow}>
          <span className={styles.bandEyebrow}>{t("lore.collections.scope.label")}</span>
          <span style={{ flex: 1 }} />
          {scope !== null ? (
            <span className={styles.menuHeadCount}>
              {t("lore.collections.scope.unionCount", { picked: pickedCount, n: candidates })}
            </span>
          ) : (
            <span className={styles.rowCount}>
              {t("lore.collections.scope.collectionCount", { n: rows.length })}
            </span>
          )}
        </div>
      </div>

      {needsFilter && (
        <div className={styles.menuFilter}>
          <Search size={11} color="var(--color-text-muted)" strokeWidth={1.8} />
          <input
            className={styles.menuFilterInput}
            autoFocus
            value={query}
            placeholder={t("lore.collections.scope.filter")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      <div className={styles.menuList}>
        <button
          type="button"
          className={`${styles.row} ${styles.rowAll} ${narrow ? styles.rowNarrow : ""} ${scope === null ? styles.rowActive : ""}`}
          onClick={setAll}
        >
          <span className={styles.rowAllName}>{t("lore.collections.all")}</span>
          <span className={styles.rowHint}>{t("lore.collections.scope.allHint")}</span>
          <span style={{ flex: 1 }} />
          <span className={styles.rowCount}>
            {narrow ? total : t("lore.collections.entries", { n: total })}
          </span>
        </button>

        {query.trim() && filtered.length === 0 && (
          <div className={styles.colMenuEmpty}>{t("lore.collections.menu.noMatch")}</div>
        )}

        {filtered.map((row) => {
          const active = scopeHas(scope, row.name);
          return (
            <button
              type="button"
              key={row.name}
              className={`${styles.row} ${narrow ? styles.rowNarrow : ""} ${active ? styles.rowActive : ""}`}
              onClick={() => toggle(row.name)}
              role="option"
              aria-selected={active}
            >
              <span className={`${styles.dot} ${active ? styles.dotOn : ""}`}>{active ? "✓" : ""}</span>
              <div className={styles.rowMain}>
                <span className={styles.rowName} title={row.name}>{row.name}</span>
                {!narrow && row.breakdown && (
                  <span className={styles.rowBreakdown}>{row.breakdown}</span>
                )}
              </div>
              <span style={{ flex: 1 }} />
              <span className={styles.rowCount}>
                {narrow ? row.count : t("lore.collections.entries", { n: row.count })}
              </span>
            </button>
          );
        })}

        {(() => {
          const active = scopeHas(scope, UNGROUPED);
          return (
            <>
              <div className={styles.menuDivider} />
              <button
                type="button"
                className={`${styles.row} ${narrow ? styles.rowNarrow : ""} ${active ? styles.rowActive : ""}`}
                onClick={() => toggle(UNGROUPED)}
                role="option"
                aria-selected={active}
              >
                <span className={`${styles.dot} ${active ? styles.dotDashedOn : styles.dotDashed}`}>
                  {active ? "✓" : ""}
                </span>
                <div className={styles.rowMain}>
                  <span className={`${styles.rowName} ${styles.rowNameGhost}`}>
                    {t("lore.collections.ungrouped")}
                  </span>
                </div>
                <span style={{ flex: 1 }} />
                <span className={styles.rowCount}>
                  {narrow ? unfiled : t("lore.collections.entries", { n: unfiled })}
                </span>
              </button>
            </>
          );
        })()}

        {memberParts.length >= 2 && (
          <div className={styles.menuUnion}>
            <span className={styles.menuUnionSum}>
              {t("lore.collections.scope.unionSum", {
                sum: memberParts.join(" + "),
                memberships,
                candidates,
              })}
            </span>
          </div>
        )}
      </div>

      <div className={styles.menuNote}>
        <span className={styles.menuNoteMono}>{t("lore.collections.scope.passesConcise")}</span>
      </div>

      {onManage && (
        <div className={styles.menuFoot}>
          <button type="button" className={styles.menuFootLink} onClick={() => { onManage(); onClose(); }}>
            {t("lore.collections.manageLink")}
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}

/** 筛选行右侧的 AI 取材范围按钮：「全部」为虚线边，生效为实线赭石。 */
export function ScopeButton({
  scope,
  onOpen,
}: {
  scope: LoreScope;
  onOpen: (anchor: ScopeMenuAnchor) => void;
}) {
  const { t } = useTranslation();
  const summary = useScopeSummary(scope);
  return (
    <button
      type="button"
      data-col-menu-trigger
      className={`${styles.scopeButton} ${scope !== null ? styles.scopeButtonActive : ""}`}
      onClick={(ev) => {
        const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        onOpen({ x: r.right - 360, y: r.bottom + 6 });
      }}
      title={summary.title}
    >
      <span className={styles.scopeButtonLabel}>{t("lore.collections.scope.shortLabel")}</span>
      <span className={styles.scopeButtonValue}>{summary.label}</span>
      <span className={styles.scopeButtonCaret}>▾</span>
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
        <span className={styles.scopeButtonCaret}>▾</span>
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
        data-col-menu-trigger
        className={styles.bandLink}
        onClick={(ev) => {
          const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
          onSwitch({ x: r.right - 360, y: r.bottom + 6 });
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
