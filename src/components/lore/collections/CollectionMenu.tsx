/**
 * 单列「集合筛选」下拉菜单（LoreWall 筛选行弹出）。
 *
 * 专注于视图浏览筛选（单选、点击即切并关闭）与集合快捷管理，
 * 外壳、间距、悬停与选中态严格对齐全站 Select / ContextMenu 与主题令牌。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, MoreHorizontal, Pencil, Search, Sparkles, Trash2 } from "lucide-react";
import {
  UNGROUPED,
  collectionViews,
  loreEntityCount,
  sameCollection,
  scopeLoreIndex,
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
  inScopeCount,
  anchor,
  onFilter,
  onSetOnlyScope,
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
  inScopeCount?: number;
  anchor: ScopeMenuAnchor;
  onFilter: (next: WallCollectionFilter) => void;
  onSetOnlyScope: (name: string) => void;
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
  const effectiveInScope = inScopeCount ?? loreEntityCount(scopeLoreIndex(index, scope));

  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subMenu, setSubMenu] = useState<{ x: number; y: number; name: string } | null>(null);

  const ref = useRef<HTMLDivElement>(null);
  const escCancelRef = useRef(false);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean } | null>(null);
  const ime = useImeGuard();

  const needsFilter = views.length > SEARCH_AFTER;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? views.filter((v) => v.name.toLowerCase().includes(q)) : views;
  }, [views, query]);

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
  }, [anchor.x, anchor.y, anchor.above, filtered.length, creating, error]);

  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      if (subMenu || busy) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.("[data-context-menu]") || target?.closest?.("[data-lore-menu-trigger]")) return;
      if (!ref.current?.contains(target)) onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (subMenu || renaming !== null || creating || busy) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, subMenu, renaming, creating, busy]);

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
      setCreating(false);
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
      icon: <Sparkles size={13} />,
      label: t("lore.collections.menu.onlyScope"),
      action: () => {
        onSetOnlyScope(name);
        onClose();
      },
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

  const pickFilter = (next: WallCollectionFilter) => {
    onFilter(next);
    onClose();
  };

  return (
    <>
      {createPortal(
        <div
          ref={ref}
          className={`${styles.ddMenu} ${pos?.up ? styles.ddMenuUp : ""}`}
          style={{
            width: 260,
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
          role="listbox"
          aria-label={t("lore.collections.eyebrow")}
        >
          {needsFilter && (
            <div className={styles.ddSearch}>
              <Search size={12} className={styles.ddSearchIcon} strokeWidth={1.8} />
              <input
                className={styles.ddSearchInput}
                autoFocus
                value={query}
                placeholder={t("lore.collections.scope.filter")}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          <div className={`${styles.ddList} with-scrollbar`}>
            {/* 「全部」 */}
            <div className={`${styles.ddRowWrap} ${filter === null ? styles.ddRowActive : ""}`}>
              <button
                type="button"
                className={styles.ddRowMain}
                disabled={busy}
                role="option"
                aria-selected={filter === null}
                onClick={() => pickFilter(null)}
              >
                <span className={styles.ddRowCheck}>
                  {filter === null && <Check size={12} strokeWidth={2.2} />}
                </span>
                <span className={styles.ddRowName}>{t("lore.collections.all")}</span>
              </button>
              <div className={styles.ddRowTail}>
                <span className={styles.ddRowCountStatic}>{total}</span>
              </div>
            </div>

            {/* 取材范围生效时，快捷只看范围内 */}
            {scope !== null && (
              <div className={`${styles.ddRowWrap} ${filter === IN_SCOPE_FILTER ? styles.ddRowActive : ""}`}>
                <button
                  type="button"
                  className={styles.ddRowMain}
                  disabled={busy}
                  role="option"
                  aria-selected={filter === IN_SCOPE_FILTER}
                  onClick={() => pickFilter(IN_SCOPE_FILTER)}
                >
                  <span className={styles.ddRowCheck}>
                    {filter === IN_SCOPE_FILTER && <Check size={12} strokeWidth={2.2} />}
                  </span>
                  <span className={styles.ddRowName}>{t("lore.collections.menu.inScopeChip")}</span>
                </button>
                <div className={styles.ddRowTail}>
                  <span className={styles.ddRowCountStatic}>{effectiveInScope}</span>
                </div>
              </div>
            )}

            {views.length > 0 && <div className={styles.ddDivider} />}

            {query.trim() && filtered.length === 0 && (
              <div className={styles.ddEmpty}>{t("lore.collections.menu.noMatch")}</div>
            )}

            {filtered.map((row) => {
              const active = filter === row.name;
              const isRenaming = renaming === row.name;
              const moreOpen = subMenu?.name === row.name;

              return (
                <div
                  key={row.name}
                  className={`${styles.ddRowWrap} ${active ? styles.ddRowActive : ""} ${moreOpen ? styles.ddRowOpen : ""}`}
                >
                  {isRenaming ? (
                    <input
                      className={styles.ddRenameInput}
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
                        className={styles.ddRowMain}
                        disabled={busy}
                        role="option"
                        aria-selected={active}
                        onClick={() => pickFilter(row.name)}
                      >
                        <span className={styles.ddRowCheck}>
                          {active && <Check size={12} strokeWidth={2.2} />}
                        </span>
                        <span className={styles.ddRowName} title={row.name}>{row.name}</span>
                      </button>

                      <div className={styles.ddRowTail}>
                        <span className={styles.ddRowCount}>{row.count}</span>
                        <button
                          type="button"
                          className={styles.ddRowMore}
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
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>

          {/* 吸底固定的「未归集」行 */}
          <div className={styles.ddPinned}>
            <div className={`${styles.ddRowWrap} ${filter === UNGROUPED ? styles.ddRowActive : ""}`}>
              <button
                type="button"
                className={styles.ddRowMain}
                disabled={busy}
                role="option"
                aria-selected={filter === UNGROUPED}
                onClick={() => pickFilter(UNGROUPED)}
              >
                <span className={styles.ddRowCheck}>
                  {filter === UNGROUPED && <Check size={12} strokeWidth={2.2} />}
                </span>
                <span className={`${styles.ddRowName} ${styles.ddRowGhost}`}>
                  {t("lore.collections.ungrouped")}
                </span>
              </button>
              <div className={styles.ddRowTail}>
                <span className={styles.ddRowCountStatic}>{unfiled}</span>
              </div>
            </div>
          </div>

          {error && <div className={styles.ddError}>{error}</div>}

          <div className={styles.ddFoot}>
            {creating ? (
              <div className={styles.ddCreateRow}>
                <input
                  className={styles.ddCreateInput}
                  autoFocus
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
                      e.stopPropagation();
                      e.nativeEvent.stopImmediatePropagation();
                      setCreating(false);
                      setDraft("");
                      setError(null);
                    }
                  }}
                  {...ime.imeProps}
                />
                <button
                  type="button"
                  className={styles.ddCreateBtn}
                  disabled={busy || !draft.trim()}
                  onClick={commitCreate}
                >
                  {t("lore.collections.menu.add")}
                </button>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.ddFootAccent}
                  onClick={() => setCreating(true)}
                >
                  {t("lore.collections.menu.newCollection")}
                </button>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className={styles.ddFootMuted}
                  onClick={() => {
                    onManage();
                    onClose();
                  }}
                >
                  {t("lore.collections.menu.manage")}
                </button>
              </>
            )}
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
