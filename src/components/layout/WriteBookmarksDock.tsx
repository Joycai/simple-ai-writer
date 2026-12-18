import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsRight,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Layers,
  Pin,
  PinOff,
  Plus,
  Search,
  Tag,
  X,
} from "lucide-react";
import { readFacetBodies, type LoreEntity } from "../../lib/lore";
import { toPosixPath } from "../../lib/paths";
import { categoryLabel, findCategory } from "../../lib/profile";
import { useAppStore } from "../../stores/appStore";
import { EMPTY_BOOKMARKS, useBookmarkStore } from "../../stores/bookmarkStore";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore } from "../../stores/projectStore";
import { categoryColor } from "../lore/catColor";
import { hasOpenModal } from "../common/ModalShell";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import styles from "./WriteBookmarksDock.module.css";

interface Props {
  referencedEntities: readonly LoreEntity[];
  narrow?: boolean;
}

function projectStorageKey(projectPath: string | null): string {
  return projectPath ? toPosixPath(projectPath).replace(/\/+$/, "") : "";
}

export function WriteBookmarksDock({ referencedEntities, narrow = false }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const projectPath = useProjectStore((s) => s.projectPath);
  useProjectStore((s) => s.workspace);
  const index = useLoreStore((s) => s.index);
  const openDetail = useLoreStore((s) => s.openDetail);
  const setMainView = useAppStore((s) => s.setMainView);

  const open = useBookmarkStore((s) => s.open);
  const layout = useBookmarkStore((s) => s.layout);
  const activeDirPath = useBookmarkStore((s) => s.activeDirPath);
  const key = projectStorageKey(projectPath);
  const pinnedPaths = useBookmarkStore((s) => (key ? (s.byProject[key] ?? EMPTY_BOOKMARKS) : EMPTY_BOOKMARKS));
  const ensureLoaded = useBookmarkStore((s) => s.ensureLoaded);
  const setOpen = useBookmarkStore((s) => s.setOpen);
  const setLayout = useBookmarkStore((s) => s.setLayout);
  const setActiveDirPath = useBookmarkStore((s) => s.setActiveDirPath);
  const toggleBookmark = useBookmarkStore((s) => s.toggleBookmark);
  const clearBookmarks = useBookmarkStore((s) => s.clearBookmarks);

  const [searchQuery, setSearchQuery] = useState("");
  const [stackCollapsed, setStackCollapsed] = useState<Record<string, boolean>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [bodiesByEntity, setBodiesByEntity] = useState<Record<string, Record<string, string | null>>>({});
  const searchInputRef = useRef<HTMLInputElement>(null);
  const loadedOrInFlightRef = useRef<Set<string>>(new Set());
  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    loadedOrInFlightRef.current.clear();
    setSearchQuery("");
    setStackCollapsed({});
    setRevealed({});
    setBodiesByEntity({});
    if (projectPath) ensureLoaded(projectPath);
  }, [projectPath, ensureLoaded]);

  const allEntities = useMemo(() => Object.values(index).flat(), [index]);
  const entityMap = useMemo(() => {
    const map = new Map<string, LoreEntity>();
    for (const e of allEntities) map.set(e.dirPath, e);
    return map;
  }, [allEntities]);

  const pinnedEntries = useMemo(
    () => pinnedPaths.map((p) => entityMap.get(p)).filter((e): e is LoreEntity => !!e),
    [pinnedPaths, entityMap],
  );

  const activeEntry = useMemo(
    () => (activeDirPath ? pinnedEntries.find((e) => e.dirPath === activeDirPath) : null) ?? pinnedEntries[0] ?? null,
    [activeDirPath, pinnedEntries],
  );

  // Escape closes the floating overlay on narrow viewports so it never traps focus.
  useEffect(() => {
    if (!open || !narrow) return;
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (hasOpenModal() || useAppStore.getState().showCommandPalette || useAppStore.getState().showSettings) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, narrow, setOpen]);

  // Lazy-read facet bodies only for pinned entries that are actually mounted.
  useEffect(() => {
    if (!open) return;
    const targets = layout === "tabs" ? (activeEntry ? [activeEntry] : []) : pinnedEntries;
    const epoch = epochRef.current;
    for (const entry of targets) {
      const cacheKey = `${entry.dirPath}:${entry.facets.length}`;
      if (loadedOrInFlightRef.current.has(cacheKey)) continue;
      loadedOrInFlightRef.current.add(cacheKey);
      void readFacetBodies(entry)
        .then((map) => {
          if (!mountedRef.current || epochRef.current !== epoch) {
            loadedOrInFlightRef.current.delete(cacheKey);
            return;
          }
          const record: Record<string, string | null> = {};
          map.forEach((v, k) => { record[k] = v; });
          setBodiesByEntity((prev) => ({ ...prev, [cacheKey]: record }));
        })
        .catch(() => {
          loadedOrInFlightRef.current.delete(cacheKey);
        });
    }
  }, [open, layout, activeEntry, pinnedEntries]);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return allEntities
      .filter(
        (e) =>
          e.name.toLowerCase().includes(q) ||
          e.aliases.some((a) => a.toLowerCase().includes(q)) ||
          e.summary.toLowerCase().includes(q) ||
          e.facets.some(
            (f) => f.title.toLowerCase().includes(q) || f.keys.some((k) => k.toLowerCase().includes(q)),
          ),
      )
      .slice(0, 12);
  }, [allEntities, searchQuery]);

  const unpinnedDocRefs = useMemo(() => {
    const pinnedSet = new Set(pinnedPaths);
    return referencedEntities.filter((e) => !pinnedSet.has(e.dirPath));
  }, [referencedEntities, pinnedPaths]);

  if (!projectPath) return null;

  const openEntryInKnowledge = (entry: LoreEntity) => {
    openDetail(entry.dirPath);
    setMainView("lore-wall");
  };

  const labelForCategory = (catId: string) => {
    const cat = findCategory(catId);
    return cat ? categoryLabel(cat, isZh) : catId;
  };

  const modeLabel = (mode: "auto" | "always" | "manual") =>
    mode === "always"
      ? t("writeBookmarks.modeAlways")
      : mode === "manual"
        ? t("writeBookmarks.modeManual")
        : t("writeBookmarks.modeAuto");

  const renderCardBody = (entry: LoreEntity) => {
    const cacheKey = `${entry.dirPath}:${entry.facets.length}`;
    const bodyMap = bodiesByEntity[cacheKey];
    const color = categoryColor(entry.category);

    return (
      <div className={styles.cardBody}>
        <div className={styles.cardMeta}>
          <span className={styles.catTag}>
            <span className={styles.catDot} style={{ background: color }} />
            <span>{labelForCategory(entry.category)}</span>
          </span>
          {entry.aliases.slice(0, 3).map((alias) => (
            <span key={alias} className={styles.metaChip}>
              <Tag size={9} />
              <span>{alias}</span>
            </span>
          ))}
        </div>

        {entry.summary && <p className={styles.summary}>{entry.summary}</p>}

        {entry.facets.length > 0 && (
          <div className={styles.facets}>
            {entry.facets.map((f) => {
              const revealKey = `${entry.dirPath}:${f.file}`;
              const isRevealed = !!revealed[revealKey];
              const facetText = bodyMap ? bodyMap[f.file] : null;
              return (
                <div key={f.file} className={styles.facetRow}>
                  <div className={styles.facetHead}>
                    <strong>{f.title}</strong>
                    <div className={styles.facetBadges}>
                      {(f.imageIds?.length ?? 0) > 0 && (
                        <span className={styles.metaChip} title={t("writeBookmarks.linkedImages")}>
                          <ImageIcon size={9} />
                          <span>{f.imageIds!.length}</span>
                        </span>
                      )}
                      <span className={styles.metaChip}>{modeLabel(f.mode)}</span>
                    </div>
                  </div>
                  {f.hidden && (
                    <button
                      type="button"
                      className={styles.revealBtn}
                      aria-expanded={isRevealed}
                      onClick={() => setRevealed((prev) => ({ ...prev, [revealKey]: !prev[revealKey] }))}
                    >
                      {isRevealed ? <EyeOff size={12} /> : <Eye size={12} />}
                      <span>
                        {isRevealed ? t("writeBookmarks.hideSecret") : t("writeBookmarks.revealSecret")}
                      </span>
                    </button>
                  )}
                  {(!f.hidden || isRevealed) && (
                    <p className={styles.facetBody}>
                      {facetText === null || facetText === undefined
                        ? t("common.loading")
                        : facetText.trim() || t("writeBookmarks.emptyFacet")}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className={styles.cardFoot}>
          <button
            type="button"
            className={styles.textLink}
            onClick={() => openEntryInKnowledge(entry)}
          >
            <span>{t("writeBookmarks.openInKb")}</span>
            <ArrowUpRight size={11} />
          </button>
          <button
            type="button"
            className={styles.ghostXs}
            onClick={() => toggleBookmark(projectPath, entry.dirPath)}
          >
            <PinOff size={11} />
            <span>{t("writeBookmarks.unpin")}</span>
          </button>
        </div>
      </div>
    );
  };

  if (!open) {
    return (
      <div className={styles.slot}>
        <aside className={styles.rail} aria-label={t("writeBookmarks.railLabel")}>
          <button
            type="button"
            className={styles.railSearchBtn}
            title={t("writeBookmarks.expandSearch")}
            aria-label={t("writeBookmarks.expandSearch")}
            onClick={() => {
              setOpen(true);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }}
          >
            <Bookmark size={15} />
          </button>
          <div className={styles.railList}>
            {pinnedEntries.length === 0 ? (
              <button
                type="button"
                className={`${styles.railTab} ${styles.railTabEmpty}`}
                title={t("writeBookmarks.pinPrompt")}
                onClick={() => setOpen(true)}
              >
                <Plus size={11} />
                <span>{t("writeBookmarks.railEmpty")}</span>
              </button>
            ) : (
              pinnedEntries.map((entry) => {
                const selected = activeEntry?.dirPath === entry.dirPath;
                return (
                  <button
                    key={entry.dirPath}
                    type="button"
                    className={`${styles.railTab} ${selected ? styles.railTabActive : ""}`}
                    title={entry.name}
                    onClick={() => {
                      setActiveDirPath(entry.dirPath);
                      setOpen(true);
                    }}
                  >
                    <span
                      className={styles.catDot}
                      style={{ background: categoryColor(entry.category) }}
                    />
                    <span className={styles.railTabText}>{entry.name}</span>
                  </button>
                );
              })
            )}
          </div>
        </aside>
      </div>
    );
  }

  return (
    <div className={`${styles.slot} ${!narrow ? styles.slotOpen : ""}`}>
      {narrow && <div className={styles.floatingBackdrop} onClick={() => setOpen(false)} />}
      <aside
        className={`${styles.dock} ${narrow ? styles.dockFloating : styles.dockStatic}`}
        aria-label={t("writeBookmarks.title")}
      >
        <div className={styles.dockHead}>
          <div className={styles.dockTitleGroup}>
            <Bookmark size={13} className={styles.accentIcon} />
            <strong>{t("writeBookmarks.title")}</strong>
          </div>
          <div className={styles.dockHeadRight}>
            <div className={styles.modeSwitch} role="group" aria-label={t("writeBookmarks.layoutMode")}>
              <button
                type="button"
                className={`${styles.modeBtn} ${layout === "tabs" ? styles.modeBtnActive : ""}`}
                onClick={() => setLayout("tabs")}
              >
                {t("writeBookmarks.layoutTabs")}
              </button>
              <button
                type="button"
                className={`${styles.modeBtn} ${layout === "stack" ? styles.modeBtnActive : ""}`}
                onClick={() => setLayout("stack")}
              >
                <Layers size={11} />
                <span>{t("writeBookmarks.layoutStack")}</span>
              </button>
            </div>
            <button
              type="button"
              className={styles.iconBtn}
              title={t("writeBookmarks.collapse")}
              aria-label={t("writeBookmarks.collapse")}
              onClick={() => setOpen(false)}
            >
              <ChevronsRight size={14} />
            </button>
          </div>
        </div>

        <div className={styles.searchBox}>
          <label className={styles.searchInputWrap}>
            <Search size={12} className={styles.mutedIcon} />
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder={t("writeBookmarks.searchPlaceholder")}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className={styles.clearSearchBtn}
                aria-label={t("writeBookmarks.clearSearch")}
                onClick={() => setSearchQuery("")}
              >
                <X size={11} />
              </button>
            )}
          </label>

          {searchQuery.trim() ? (
            <div className={styles.searchResults}>
              {searchResults.length === 0 ? (
                <span className={styles.emptySearchText}>{t("writeBookmarks.noSearchMatches")}</span>
              ) : (
                searchResults.map((entry) => {
                  const pinned = pinnedPaths.includes(entry.dirPath);
                  return (
                    <div key={entry.dirPath} className={styles.searchRow}>
                      <span
                        className={styles.catDot}
                        style={{ background: categoryColor(entry.category) }}
                      />
                      <div className={styles.searchInfo}>
                        <strong>{entry.name}</strong>
                        <small>{entry.summary || labelForCategory(entry.category)}</small>
                      </div>
                      <button
                        type="button"
                        className={`${styles.pinActionBtn} ${pinned ? styles.pinActionBtnOn : ""}`}
                        onClick={() => toggleBookmark(projectPath, entry.dirPath)}
                      >
                        {pinned ? <Check size={11} /> : <Pin size={11} />}
                        <span>{pinned ? t("writeBookmarks.pinned") : t("writeBookmarks.pin")}</span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
            unpinnedDocRefs.length > 0 && (
              <div className={styles.quickRefs}>
                <span className={styles.quickRefsLabel}>{t("writeBookmarks.mentionedHere")}</span>
                {unpinnedDocRefs.map((entry) => (
                  <button
                    key={entry.dirPath}
                    type="button"
                    className={styles.quickPill}
                    onClick={() => {
                      toggleBookmark(projectPath, entry.dirPath);
                      setActiveDirPath(entry.dirPath);
                    }}
                  >
                    <Plus size={10} />
                    <span>{entry.name}</span>
                  </button>
                ))}
              </div>
            )
          )}
        </div>

        {pinnedEntries.length === 0 ? (
          <div className={styles.emptyState}>
            <Bookmark size={20} className={styles.mutedIcon} />
            <strong>{t("writeBookmarks.emptyTitle")}</strong>
            <p>{t("writeBookmarks.emptyDesc")}</p>
          </div>
        ) : layout === "tabs" ? (
          <>
            <div className={styles.tabsRow} role="tablist" aria-label={t("writeBookmarks.pinnedTabs")}>
              {pinnedEntries.map((entry) => {
                const selected = activeEntry?.dirPath === entry.dirPath;
                return (
                  <div
                    key={entry.dirPath}
                    className={`${styles.tabChip} ${selected ? styles.tabChipActive : ""}`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={styles.tabChipBtn}
                      onClick={() => setActiveDirPath(entry.dirPath)}
                    >
                      <span
                        className={styles.catDot}
                        style={{ background: categoryColor(entry.category) }}
                      />
                      <span>{entry.name}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.tabChipClose}
                      aria-label={t("writeBookmarks.removeNamed", { name: entry.name })}
                      onClick={() => toggleBookmark(projectPath, entry.dirPath)}
                    >
                      <X size={10} />
                    </button>
                  </div>
                );
              })}
            </div>
            <div className={styles.scrollBody}>
              {activeEntry && (
                <article className={`${styles.card} ${styles.cardSingle}`}>
                  <header className={styles.cardHeadSingle}>
                    <div className={styles.cardTitlePair}>
                      <Pin size={12} className={styles.accentIcon} />
                      <strong>{activeEntry.name}</strong>
                    </div>
                    <span className={styles.facetCount}>
                      {t("writeBookmarks.facetCount", { count: activeEntry.facets.length })}
                    </span>
                  </header>
                  {renderCardBody(activeEntry)}
                </article>
              )}
            </div>
          </>
        ) : (
          <div className={styles.scrollBody}>
            <div className={styles.stackList}>
              {pinnedEntries.map((entry) => {
                const collapsed = !!stackCollapsed[entry.dirPath];
                return (
                  <article key={entry.dirPath} className={styles.card}>
                    <div className={styles.cardHead}>
                      <button
                        type="button"
                        className={styles.cardToggle}
                        aria-expanded={!collapsed}
                        onClick={() =>
                          setStackCollapsed((prev) => ({
                            ...prev,
                            [entry.dirPath]: !prev[entry.dirPath],
                          }))
                        }
                      >
                        {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <span
                          className={styles.catDot}
                          style={{ background: categoryColor(entry.category) }}
                        />
                        <strong>{entry.name}</strong>
                        <small>{t("writeBookmarks.facetCount", { count: entry.facets.length })}</small>
                      </button>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        aria-label={t("writeBookmarks.removeNamed", { name: entry.name })}
                        onClick={() => toggleBookmark(projectPath, entry.dirPath)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                    {!collapsed && renderCardBody(entry)}
                  </article>
                );
              })}
            </div>
          </div>
        )}

        {pinnedEntries.length > 1 && (
          <footer className={styles.dockFoot}>
            <span className={styles.footCount}>
              {t("writeBookmarks.pinnedTotal", { count: pinnedEntries.length })}
            </span>
            <button
              type="button"
              className={styles.ghostXs}
              onClick={() => clearBookmarks(projectPath)}
            >
              {t("writeBookmarks.clearAll")}
            </button>
          </footer>
        )}
      </aside>
    </div>
  );
}
