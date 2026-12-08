/**
 * 一体化集合与取材范围面板（LoreWall 顶部筛选行弹出）。
 *
 * 将「墙面浏览筛选（左）」与「AI 取材范围（右固定复选槽）」收拢进同一张列表，
 * 每行固定高度且仅用 opacity 显隐行尾动作，彻底消除左侧常驻栏占位与悬停抖动。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { MoreHorizontal, Pencil, Search, Target, Trash2 } from "lucide-react";
import {
  UNGROUPED,
  collectionViews,
  loreEntityCount,
  sameCollection,
  scopeHas,
  scopeLoreIndex,
  toggleScope,
  ungroupedCount,
  type CollectionFilter,
  type LoreIndex,
  type LoreScope,
} from "../../../lib/lore";
import { useImeGuard } from "../../../lib/ime";
import { ContextMenu, type ContextMenuEntry } from "../../common/ContextMenu";
import type { ScopeMenuAnchor } from "./ScopePicker";
import styles from "./collections.module.css";

/** 筛选哨兵：仅查看当前 AI 取材范围内的条目。 */
export const IN_SCOPE_FILTER = "\u0000in_scope";

export type WallCollectionFilter = CollectionFilter | typeof IN_SCOPE_FILTER;

const SEARCH_AFTER = 6;

export function CollectionMenu({
  index,
  declared,
  filter,
  scope,
  anchor,
  onFilter,
  onScope,
  onCreate,
  onRename,
  onRequestDelete,
  onManage,
  onClose,
}: {
  index: LoreIndex;
  declared: string[];
  filter: WallCollectionFilter;
  scope: LoreScope;
  anchor: ScopeMenuAnchor;
  onFilter: (next: WallCollectionFilter) => void;
  onScope: (next: LoreScope) => void;
  onCreate: (name: string) => Promise<void>;
  onRename: (from: string, to: string) => Promise<void>;
  onRequestDelete: (name: string) => void;
  onManage: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const views = useMemo(() => collectionViews(index, declared), [index, declared]);
  const total = loreEntityCount(index);
  const unfiled = ungroupedCount(index);
  const candidates = loreEntityCount(scopeLoreIndex(index, scope));

  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subMenu, setSubMenu] = useState<{ x: number; y: number; name: string } | null>(null);

  const ref = useRef<HTMLDivElement>(null);
  const escCancelRef = useRef(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const ime = useImeGuard();

  const needsFilter = views.length > SEARCH_AFTER;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? views.filter((v) => v.name.toLowerCase().includes(q)) : views;
  }, [views, query]);

  const canSyncFilterToScope =
    filter !== null &&
    filter !== UNGROUPED &&
    filter !== IN_SCOPE_FILTER &&
    !(scope && scope.length === 1 && sameCollection(scope[0], filter));
  const canFilterInScope = scope !== null && filter !== IN_SCOPE_FILTER;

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
  }, [anchor.x, anchor.y, anchor.above, filtered.length, canSyncFilterToScope, canFilterInScope, error]);

  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      if (subMenu) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.("[data-context-menu]") || target?.closest?.("[data-col-menu-trigger]")) return;
      if (!ref.current?.contains(target)) onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (subMenu || renaming !== null) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, subMenu, renaming]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const commitCreate = () => {
    const name = draft.trim();
    if (!name || busy) return;
    if (views.some((v) => sameCollection(v.name, name))) {
      setError(t("lore.collections.manage.duplicate"));
      return;
    }
    void run(async () => {
      await onCreate(name);
      setDraft("");
    });
  };

  const commitRename = () => {
    if (escCancelRef.current) {
      escCancelRef.current = false;
      setRenaming(null);
      return;
    }
    const from = renaming;
    const to = renameDraft.trim();
    setRenaming(null);
    if (!from || !to || sameCollection(from, to)) return;
    if (views.some((v) => !sameCollection(v.name, from) && sameCollection(v.name, to))) {
      setError(t("lore.collections.manage.duplicate"));
      return;
    }
    void run(async () => {
      await onRename(from, to);
      if (typeof filter === "string" && sameCollection(filter, from)) {
        onFilter(to);
      }
    });
  };

  const subMenuItems = (name: string): ContextMenuEntry[] => [
    {
      kind: "item",
      icon: <Target size={13} />,
      label: t("lore.collections.menu.onlyScope"),
      action: () => onScope([name]),
    },
    {
      kind: "item",
      icon: <Pencil size={13} />,
      label: t("lore.collections.manage.rename"),
      action: () => {
        escCancelRef.current = false;
        setRenaming(name);
        setRenameDraft(name);
      },
    },
    { kind: "divider" },
    {
      kind: "item",
      icon: <Trash2 size={13} />,
      danger: true,
      label: t("lore.collections.manage.delete"),
      action: () => {
        onRequestDelete(name);
        onClose();
      },
    },
  ];

  return (
    <>
      {createPortal(
        <div
          ref={ref}
          className={styles.colMenu}
          style={{
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
          role="dialog"
          aria-label={t("lore.collections.eyebrow")}
        >
          <div className={styles.colMenuHead}>
            <span className={styles.colMenuTitle}>
              {t("lore.collections.menu.title", { n: views.length })}
            </span>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              className={styles.menuFootLink}
              onClick={() => {
                onManage();
                onClose();
              }}
            >
              {t("lore.collections.menu.manage")}
            </button>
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

          <div className={styles.colMenuCols}>
            <span>{t("lore.collections.menu.colFilter")}</span>
            <span style={{ flex: 1 }} />
            {scope !== null && (
              <span className={styles.colMenuScopeCount}>
                {t("lore.collections.scope.candidates", { n: candidates })}
              </span>
            )}
            <span className={styles.colMenuColScope}>{t("lore.collections.menu.colScope")}</span>
          </div>

          <div className={styles.colMenuList}>
            {/* 「全部」行 */}
            <div className={`${styles.colRow} ${filter === null ? styles.colRowOn : ""}`}>
              <button
                type="button"
                className={styles.colRowMain}
                onClick={() => onFilter(null)}
              >
                <span className={styles.colRowName}>{t("lore.collections.all")}</span>
                <span className={styles.colRowCount}>{total}</span>
              </button>
              <div className={styles.colRowScopeAll}>
                {scope === null ? (
                  <span className={styles.colRowScopeUnset}>{t("lore.collections.menu.unlimited")}</span>
                ) : (
                  <button
                    type="button"
                    className={styles.colRowClearScope}
                    onClick={() => onScope(null)}
                  >
                    {t("lore.collections.menu.clearScope")}
                  </button>
                )}
              </div>
            </div>

            {query.trim() && filtered.length === 0 && (
              <div className={styles.colMenuEmpty}>{t("lore.collections.menu.noMatch")}</div>
            )}

            {filtered.map((row) => {
              const filteredOn = filter === row.name;
              const scoped = scopeHas(scope, row.name);
              const isRenaming = renaming === row.name;
              const moreOpen = subMenu?.name === row.name;

              return (
                <div
                  key={row.name}
                  className={`${styles.colRow} ${filteredOn ? styles.colRowOn : ""} ${moreOpen ? styles.colRowMenuOpen : ""}`}
                >
                  {isRenaming ? (
                    <input
                      className={styles.colRowRenameInput}
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (ime.isComposing(e)) return;
                        if (e.key === "Enter") commitRename();
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          e.nativeEvent.stopImmediatePropagation();
                          escCancelRef.current = true;
                          setRenaming(null);
                        }
                      }}
                      {...ime.imeProps}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        className={styles.colRowMain}
                        onClick={() => onFilter(row.name)}
                      >
                        <span className={styles.colRowName} title={row.name}>{row.name}</span>
                        <span className={styles.colRowCount}>{row.count}</span>
                      </button>

                      <button
                        type="button"
                        className={styles.colRowMore}
                        aria-label={t("lore.detail.moreActions", { defaultValue: "更多操作" })}
                        disabled={busy}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                          setSubMenu({ x: r.right + 4, y: r.top, name: row.name });
                        }}
                      >
                        <MoreHorizontal size={13} strokeWidth={1.8} />
                      </button>

                      <button
                        type="button"
                        className={styles.colRowScopeBtn}
                        role="checkbox"
                        aria-checked={scoped}
                        aria-label={`${row.name} · ${t("lore.collections.menu.colScope")}`}
                        onClick={() => onScope(toggleScope(scope, row.name))}
                      >
                        <span className={`${styles.dot} ${scoped ? styles.dotOn : ""}`}>
                          {scoped ? "✓" : ""}
                        </span>
                      </button>
                    </>
                  )}
                </div>
              );
            })}

            <div className={styles.menuDivider} />

            {/* 「未归集」行 */}
            {(() => {
              const scoped = scopeHas(scope, UNGROUPED);
              return (
                <div className={`${styles.colRow} ${filter === UNGROUPED ? styles.colRowOn : ""}`}>
                  <button
                    type="button"
                    className={styles.colRowMain}
                    onClick={() => onFilter(UNGROUPED)}
                  >
                    <span className={`${styles.colRowName} ${styles.rowNameGhost}`}>
                      {t("lore.collections.ungrouped")}
                    </span>
                    <span className={styles.colRowCount}>{unfiled}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.colRowScopeBtn}
                    role="checkbox"
                    aria-checked={scoped}
                    aria-label={`${t("lore.collections.ungrouped")} · ${t("lore.collections.menu.colScope")}`}
                    onClick={() => onScope(toggleScope(scope, UNGROUPED))}
                  >
                    <span className={`${styles.dot} ${scoped ? styles.dotDashedOn : styles.dotDashed}`}>
                      {scoped ? "✓" : ""}
                    </span>
                  </button>
                </div>
              );
            })()}
          </div>

          {(canSyncFilterToScope || canFilterInScope) && (
            <div className={styles.colMenuQuick}>
              {canSyncFilterToScope && (
                <button
                  type="button"
                  className={styles.colMenuQuickBtn}
                  onClick={() => onScope([filter])}
                >
                  {t("lore.collections.menu.useFilterAsScope", { name: filter })}
                </button>
              )}
              {canFilterInScope && (
                <button
                  type="button"
                  className={styles.colMenuQuickBtn}
                  onClick={() => onFilter(IN_SCOPE_FILTER)}
                >
                  {t("lore.collections.menu.viewInScope")}
                </button>
              )}
            </div>
          )}

          {error && <div className={styles.colMenuError}>{error}</div>}

          <div className={styles.colMenuCreate}>
            <input
              className={styles.colMenuCreateInput}
              value={draft}
              disabled={busy}
              placeholder={t("lore.collections.assign.newPlaceholder")}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (ime.isComposing(e)) return;
                if (e.key === "Enter") commitCreate();
                if (e.key === "Escape") {
                  if (draft || error) {
                    e.stopPropagation();
                    e.nativeEvent.stopImmediatePropagation();
                    setDraft("");
                    setError(null);
                  }
                }
              }}
              {...ime.imeProps}
            />
            <button
              type="button"
              className={styles.colMenuCreateBtn}
              disabled={busy || !draft.trim()}
              onClick={commitCreate}
            >
              {t("lore.collections.menu.add")}
            </button>
          </div>
        </div>,
        document.body,
      )}
      {subMenu && (
        <ContextMenu
          x={subMenu.x}
          y={subMenu.y}
          items={subMenuItems(subMenu.name)}
          onClose={() => setSubMenu(null)}
        />
      )}
    </>
  );
}
