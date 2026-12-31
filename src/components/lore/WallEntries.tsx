import { WallRows } from "./WallRows";
import { useTranslation } from "react-i18next";
import { Bookmark, Plus, Camera, Pin } from "lucide-react";
import { useLoreStore } from "../../stores/loreStore";
import { useTerms } from "../../stores/projectStore";
import { entityCollections, inScope, scopeHas, type LoreEntity } from "../../lib/lore";
import { type WallCollectionFilter } from "./collections/CollectionMenu";
import cs from "./collections/collections.module.css";
import { categoryLabel, findCategory } from "../../lib/profile";
import { type NewEntryMode } from "./ai/NewEntryTabs";
import styles from "./LoreWall.module.css";
import { categoryColor } from "./catColor";

interface WallEntriesProps {
  view: {
    viewMode: "grid" | "table";
    grid: HTMLDivElement | null;
    setGrid: React.Dispatch<React.SetStateAction<HTMLDivElement | null>>;
    filtered: LoreEntity[];
    allEntities: LoreEntity[];
  };
  selection: {
    selectMode: boolean;
    selected: Set<string>;
    toggleSelect: (entity: LoreEntity, ev: React.MouseEvent) => void;
    cardRefs: React.RefObject<Map<string, HTMLElement>>;
    onGridPointerDown: (ev: React.PointerEvent) => void;
    marquee: { x0: number; y0: number; x1: number; y1: number; } | null;
  };
  actions: {
    setMenu: React.Dispatch<React.SetStateAction<{ x: number; y: number; entity: LoreEntity | null; header?: boolean; } | null>>;
    setNewMode: React.Dispatch<React.SetStateAction<NewEntryMode | null>>;
    openDetail: (dirPath: string | null, editing?: boolean) => void;
    setSearch: React.Dispatch<React.SetStateAction<string>>;
    setFilter: React.Dispatch<React.SetStateAction<string>>;
    setColFilter: React.Dispatch<React.SetStateAction<WallCollectionFilter>>;
  };
  bookmarks: {
    projectPath: string | null;
    pinnedBookmarks: readonly string[];
    toggleBookmark: (projectPath: string, dirPath: string) => void;
  };
  scopeInfo: {
    isOut: (e: LoreEntity) => boolean;
    scope: ReturnType<typeof useLoreStore.getState>["scope"];
    pinnedDirs: Set<string>;
  };
  avatars: {
    handleAvatarPick: (entity: LoreEntity) => Promise<void>;
    avatarThumbs: Record<string, string>;
  };
}

export function WallEntries({
  view: { viewMode, grid, setGrid, filtered, allEntities },
  selection: { selectMode, selected, toggleSelect, cardRefs, onGridPointerDown, marquee },
  actions: { setMenu, setNewMode, openDetail, setSearch, setFilter, setColFilter },
  bookmarks: { projectPath, pinnedBookmarks, toggleBookmark },
  scopeInfo: { isOut, scope, pinnedDirs },
  avatars: { handleAvatarPick, avatarThumbs },
}: WallEntriesProps) {
  const { t, i18n } = useTranslation();
  const terms = useTerms();
  const isZh = i18n.language.startsWith("zh");
  return (
    <>
      <div
        ref={setGrid}
        className={`${styles.gridWrap} ${selectMode ? styles.gridWrapSelecting : ""} with-scrollbar`}
        onPointerDown={viewMode === "grid" ? onGridPointerDown : undefined}
        onContextMenu={(ev) => {
          ev.preventDefault();
          setMenu({ x: ev.clientX, y: ev.clientY, entity: null });
        }}
      >
        {filtered.length === 0 ? (
          <div className={styles.empty}>
            {allEntities.length === 0 ? (
              t("lore.wallEmpty", {
                defaultValue: "{{kb}}为空 — 用 AI 提取或新建条目开始积累",
                kb: terms.kb,
              })
            ) : (
              <>
                <span>
                  {t("lore.wallNoMatch", { defaultValue: "未找到匹配的{{entry}}", entry: terms.entry })}
                </span>
                <button
                  type="button"
                  className={styles.emptyReset}
                  onClick={() => {
                    setSearch("");
                    setFilter("all");
                    setColFilter(null);
                  }}
                >
                  {t("lore.collections.clearFilters")}
                </button>
              </>
            )}
          </div>
        ) : viewMode === "table" ? (
          <div className={styles.tableCard}>
            <table className={styles.table}>
              <thead>
                <tr>
                  {selectMode && <th className={styles.tableCheckCol} />}
                  <th>{t("lore.wall.colName")}</th>
                  <th>{t("lore.wall.colCategory")}</th>
                  <th>{t("lore.wall.colSummary")}</th>
                  <th>{t("lore.wall.colCollections")}</th>
                  <th className={styles.tableNumCol}>{t("lore.wall.colFacets")}</th>
                  <th className={styles.tableActionCol}>{t("lore.wall.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                <WallRows entries={filtered} viewport={grid} table>{(e) => {
                  const cat = findCategory(e.category);
                  const cols = entityCollections(e);
                  const out = isOut(e);
                  const isSelected = selected.has(e.dirPath);
                  const isPinnedBm = pinnedBookmarks.includes(e.dirPath);
                  return (
                    <tr
                      key={e.dirPath}
                      className={`${styles.tableRow} ${out ? styles.tableRowOut : ""} ${isSelected ? styles.tableRowSelected : ""}`}
                      onClick={(ev) => {
                        if (selectMode || ev.shiftKey) { toggleSelect(e, ev); return; }
                        openDetail(e.dirPath);
                      }}
                      onContextMenu={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        setMenu({ x: ev.clientX, y: ev.clientY, entity: e });
                      }}
                    >
                      {selectMode && (
                        <td className={styles.tableCheckCol}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            aria-label={t("lore.collections.assign.checkHint")}
                            onClick={(ev) => ev.stopPropagation()}
                            onChange={() => toggleSelect(e, { shiftKey: false } as React.MouseEvent)}
                          />
                        </td>
                      )}
                      <td>
                        <div className={styles.tableNameCell}>
                          <span className={styles.sideDot} style={{ background: categoryColor(e.category) }} />
                          <span className={styles.tableName}>{e.name}</span>
                          {out && (
                            <span className={styles.tableOutBadge}>
                              {t("lore.collections.scope.outShort", { defaultValue: "范围外" })}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>{cat ? categoryLabel(cat, isZh) : e.category}</td>
                      <td className={styles.tableSummary}>{e.summary || "—"}</td>
                      <td>
                        <div className={styles.tableCols}>
                          {cols.slice(0, 2).map((c) => (
                            <span key={c} className={styles.tableColTag}>{c}</span>
                          ))}
                          {cols.length > 2 && <span className={styles.tableColMore}>+{cols.length - 2}</span>}
                        </div>
                      </td>
                      <td className={styles.tableNumCol}>{e.facets.length}</td>
                      <td className={styles.tableActionCol} onClick={(ev) => ev.stopPropagation()}>
                        <button
                          type="button"
                          className={`${styles.tableActionBtn} ${isPinnedBm ? styles.tableActionActive : ""}`}
                          title={isPinnedBm ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite")}
                          aria-label={isPinnedBm ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite")}
                          onClick={() => { if (projectPath) toggleBookmark(projectPath, e.dirPath); }}
                        >
                          <Bookmark size={13} strokeWidth={1.8} />
                        </button>
                      </td>
                    </tr>
                  );
                }}</WallRows>
              </tbody>
            </table>
          </div>
        ) : (
          <div key={scope ? scope.join("│") : "all"} className={styles.grid}>
          <WallRows entries={filtered} viewport={grid}>{(e) => {
            const cat = findCategory(e.category);
            const cols = entityCollections(e);
            const out = isOut(e);
            const pinnedOverFence =
              scope !== null && !inScope(e, scope) && pinnedDirs.has(e.dirPath);
            const isSelected = selected.has(e.dirPath);
            const isPinnedBm = pinnedBookmarks.includes(e.dirPath);

            if (out) {
              return (
                <div
                  key={e.dirPath}
                  data-lore-card
                  ref={(el) => { if (el) cardRefs.current.set(e.dirPath, el); else cardRefs.current.delete(e.dirPath); }}
                  className={`${cs.flip} ${cs.cardHost} ${isSelected ? styles.cardSelected : ""}`}
                  onClick={(ev) => {
                    if (selectMode || ev.shiftKey) { toggleSelect(e, ev); return; }
                    openDetail(e.dirPath);
                  }}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    setMenu({ x: ev.clientX, y: ev.clientY, entity: e });
                  }}
                >
                  <div className={cs.flipTop}>
                    <div className={cs.flipName}>{e.name}</div>
                    <button
                      type="button"
                      className={`${cs.cardCheck} ${selectMode ? cs.cardCheckVisible : ""} ${isSelected ? cs.cardCheckOn : ""}`}
                      aria-label={t("lore.collections.assign.checkHint")}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        toggleSelect(e, ev);
                      }}
                    >
                      {isSelected ? "✓" : ""}
                    </button>
                  </div>
                  <div className={cs.flipMeta}>
                    {t("lore.collections.scope.cardOut", {
                      name: cols.length > 0 ? cols.join(" · ") : t("lore.collections.ungrouped"),
                    })}
                  </div>
                </div>
              );
            }

            return (
              <div
                key={e.dirPath}
                data-lore-card
                ref={(el) => { if (el) cardRefs.current.set(e.dirPath, el); else cardRefs.current.delete(e.dirPath); }}
                className={`${styles.card} ${cs.cardHost} ${pinnedOverFence ? styles.cardPinned : ""} ${isSelected ? styles.cardSelected : ""}`}
                onClick={(ev) => {
                  if (selectMode || ev.shiftKey) { toggleSelect(e, ev); return; }
                  openDetail(e.dirPath);
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  setMenu({ x: ev.clientX, y: ev.clientY, entity: e });
                }}
              >
                <div className={styles.cardBody}>
                  {pinnedOverFence && (
                    <div className={cs.pinnedBadgeRow}>
                      <span className={cs.pinnedBadge}>{t("lore.collections.scope.pinned")}</span>
                      <span className={cs.pinnedNote}>{t("lore.collections.scope.pinnedNote")}</span>
                    </div>
                  )}

                  <div className={styles.cardTop}>
                    <span className={styles.cardLabel}>
                      {cat ? categoryLabel(cat, isZh) : e.category}
                    </span>
                    <div className={styles.cardTopActions}>
                      {!selectMode && (
                        <button
                          type="button"
                          className={`${styles.cardPinBtn} ${isPinnedBm ? styles.cardPinBtnActive : ""}`}
                          aria-pressed={isPinnedBm}
                          title={isPinnedBm ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite")}
                          aria-label={isPinnedBm ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite")}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (projectPath) toggleBookmark(projectPath, e.dirPath);
                          }}
                        >
                          <Pin size={13} strokeWidth={1.8} fill={isPinnedBm ? "currentColor" : "none"} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${cs.cardCheck} ${selectMode ? cs.cardCheckVisible : ""} ${isSelected ? cs.cardCheckOn : ""}`}
                        aria-label={t("lore.collections.assign.checkHint")}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          toggleSelect(e, ev);
                        }}
                      >
                        {isSelected ? "✓" : ""}
                      </button>
                    </div>
                  </div>
                  <div className={styles.cardHeader}>
                    <div
                      className={styles.cardAvatarWrap}
                      onClick={(ev) => { ev.stopPropagation(); handleAvatarPick(e); }}
                      title={t("lore.wall.changeAvatar", { defaultValue: "更换头像" })}
                    >
                      {e.avatarPath && avatarThumbs[e.avatarPath] ? (
                        <img
                          src={avatarThumbs[e.avatarPath]}
                          alt={e.name}
                          className={styles.cardAvatarImg}
                        />
                      ) : (
                        <div
                          className={styles.cardAvatar}
                          style={{ background: categoryColor(e.category) }}
                        >
                          {e.name.charAt(0)}
                        </div>
                      )}
                      <div className={styles.cardAvatarOverlay}>
                        <Camera size={14} strokeWidth={1.8} />
                      </div>
                    </div>
                    <div>
                      <div className={styles.cardName}>{e.name}</div>
                      {e.aliases.length > 0 && (
                        <div className={styles.cardMeta}>
                          {t("lore.detail.fieldAliases", { defaultValue: "别名" })}：{e.aliases.slice(0, 3).join(" · ")}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className={styles.cardSummary}>
                    {e.summary || "—"}
                  </div>
                  {e.facets.length > 0 && (
                    <div className={styles.cardTags}>
                      {e.facets.slice(0, 3).map((f) => (
                        <span key={f.file} className={styles.cardTag}>◈ {f.title}</span>
                      ))}
                      {e.facets.length > 3 && (
                        <span className={styles.cardTagMore}>+{e.facets.length - 3}</span>
                      )}
                    </div>
                  )}
                  <div className={styles.cardFoot}>
                    {t("lore.wall.cardCounts", {
                      facets: e.facets.length,
                      images: e.images.length,
                      defaultValue: `${e.facets.length} 特征 · ${e.images.length} 配图`,
                    })}
                  </div>
                  {cols.length > 0 && (
                    <div className={cs.cardCols}>
                      {cols.slice(0, 2).map((name) => {
                        const tagClass = scope === null
                          ? cs.cardColTag
                          : scopeHas(scope, name)
                            ? `${cs.cardColTag} ${cs.cardColTagIn}`
                            : `${cs.cardColTag} ${cs.cardColTagOut}`;
                        return (
                          <span key={name} className={tagClass} title={name}>
                            {name}
                          </span>
                        );
                      })}
                      {cols.length > 2 && (
                        <span className={cs.cardColMore} title={cols.slice(2).join(" · ")}>
                          +{cols.length - 2}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          }}</WallRows>

          {/* + new card */}
          <div className={styles.newCard} onClick={() => setNewMode("manual")}>
            <Plus size={22} color="var(--color-sienna)" strokeWidth={1.6} />
            <div className={styles.newCardLabel}>{t("lore.panel.newEntry")}</div>
            <div className={styles.newCardHint}>{isZh ? "手填或从手稿提取" : "Fill in, or extract from the manuscript"}</div>
          </div>
        </div>
      )}

      {marquee && (
        <div
          className={cs.marquee}
          style={{
            left: marquee.x0,
            top: marquee.y0,
            width: marquee.x1 - marquee.x0,
            height: marquee.y1 - marquee.y0,
          }}
        >
          <span className={cs.marqueeNote}>{t("lore.collections.select.marquee")}</span>
        </div>
      )}
                      </div>
    </>
  );
}
