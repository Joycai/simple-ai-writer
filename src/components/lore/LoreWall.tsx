import { wallSearch } from "../../lib/lore/wallSearch";
import { usePresentationExport } from "./usePresentationExport";
import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useTranslation } from "react-i18next";
import {
  Search,
  Sparkles,
  Plus,
  FolderOpen,
  Trash2,
  FileDown,
  MoreHorizontal,
  Layers,
  NotebookPen,
  NotebookText,
  CheckSquare,
  X,
  LayoutGrid,
  Table2,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useLoreStore } from "../../stores/loreStore";
import { EMPTY_BOOKMARKS, useBookmarkStore } from "../../stores/bookmarkStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import {
  cancelLoreImport,
  collectionViews,
  indexCategories,
  inScope,
  loadPinnedLore,
  passesFilter,
  pinnedEntityDirs,
  relocationTargets,
  sameCollection,
  clearEntityAvatar,
  setEntityAvatar,
  slugifyEntityId,
  uniqueEntityId,
  UNGROUPED,
  type CategoryId,
  type IndexedCategory,
  type LoreEntity,
} from "../../lib/lore";
import { CollectionMenu, IN_SCOPE_FILTER, type WallCollectionFilter } from "./collections/CollectionMenu";
import { CollectionAssignMenu, type AssignMode } from "./collections/CollectionAssignMenu";
import { CategoryMoveMenu } from "./CategoryMoveMenu";
import { CategorySlotsModal } from "./CategorySlotsModal";
import { CategoryDeleteModal, type CategoryDeleteChoice } from "./CategoryDeleteModal";
import { CollectionsManageModal } from "./collections/CollectionsManageModal";
import { ScopeBand, ScopeButton, ScopeMenu, type ScopeMenuAnchor } from "./collections/ScopePicker";
import cs from "./collections/collections.module.css";
import { IMAGE_EXTENSIONS, readImageBytes } from "../../lib/fs/images";
import { categoryLabel, defaultCategoryId, findCategory } from "../../lib/profile";
import { useAppStore } from "../../stores/appStore";
import { useAgentStore } from "../../stores/agentStore";
import { useImageThumbnails } from "./useImageDataUrl";
import { LoreGenerator } from "./LoreGenerator";
import { type NewEntryMode } from "./ai/NewEntryTabs";
import { LoreDetail } from "./LoreDetail";
import { SyncPresence } from "./SyncPresence";
import { useSyncStore, WALL_RECHECK_COOLDOWN_MS } from "../../stores/syncStore";
import { ContextMenu, type ContextMenuEntry } from "../common/ContextMenu";
import { fillLayer, pushBackdrop, pushForward, springScreen, useMotionPreset } from "../../lib/motion";
import styles from "./LoreWall.module.css";
import { categoryColor } from "./catColor";
import { toPosixPath } from "../../lib/paths";
import { useWallTransfer } from "./useWallTransfer";
import { useWallSelection } from "./useWallSelection";
import { wallMenu } from "./wallMenu";
import { NewEntryModal, LoreImportModal } from "./wallModals";
import { WallEntries } from "./WallEntries";

export function LoreWall() {
  const presentationItems = usePresentationExport();
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const {
    index, scanProject, refreshEntity, createNewEntity, deleteEntity, deleteEntities,
    moveToCategory, detailPath, detailEditing, openDetail,
  } = useLoreStore();
  const scope = useLoreStore((s) => s.scope);
  const setScope = useLoreStore((s) => s.setScope);
  const loadCategoryNote = useLoreStore((s) => s.loadCategoryNote);
  const { projectPath } = useProjectStore();
  const collections = useProjectStore((s) => s.collections);
  const fileIntoCollections = useProjectStore((s) => s.fileIntoCollections);
  const customCategories = useProjectStore((s) => s.customCategories);
  const setCustomCategories = useProjectStore((s) => s.setCustomCategories);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const terms = useTerms();
  const bookmarkKey = projectPath ? toPosixPath(projectPath).replace(/\/+$/, "") : "";
  const pinnedBookmarks = useBookmarkStore((s) => (bookmarkKey ? (s.byProject[bookmarkKey] ?? EMPTY_BOOKMARKS) : EMPTY_BOOKMARKS));
  const ensureBookmarks = useBookmarkStore((s) => s.ensureLoaded);
  const toggleBookmark = useBookmarkStore((s) => s.toggleBookmark);
  useEffect(() => {
    if (projectPath) ensureBookmarks(projectPath);
  }, [projectPath, ensureBookmarks]);

  // Entering the wall re-reads disk. There is no filesystem watcher, and this
  // component is unmounted on every view switch, so it otherwise renders
  // whatever index the store happens to hold.
  useEffect(() => {
    if (projectPath) void scanProject(projectPath);
  }, [projectPath, scanProject]);

  // Entering the Knowledge Base page is the trigger for sync checks (with a
  // >30s cooldown when already fresh). Lives here rather than inside
  // SyncPresence so it runs even on cold start or with the sidebar collapsed.
  useEffect(() => {
    if (!projectPath) return;
    void useSyncStore.getState().ensureReady(projectPath, {
      minIntervalMs: WALL_RECHECK_COOLDOWN_MS,
      silent: true,
      retryOnError: true,
    });
  }, [projectPath]);

  const [filter, setFilter] = useState<string>("all");
  const cachedNote = useLoreStore((s) => (filter === "all" ? null : s.categoryNotes[filter]));
  const categoryNote = cachedNote ?? null;
  useEffect(() => {
    if (filter !== "all" && projectPath && cachedNote === undefined) void loadCategoryNote(projectPath, filter);
  }, [filter, projectPath, cachedNote, loadCategoryNote]);

  const [colFilter, setColFilter] = useState<WallCollectionFilter>(null);
  useEffect(() => {
    if (scope === null && colFilter === IN_SCOPE_FILTER) setColFilter(null);
  }, [scope, colFilter]);

  const [openMenu, setOpenMenu] = useState<{
    kind: "filter" | "scope";
    source: "filter" | "scope" | "band";
    anchor: ScopeMenuAnchor;
  } | null>(null);
  const toggleMenu = (
    kind: "filter" | "scope",
    source: "filter" | "scope" | "band",
    anchor: ScopeMenuAnchor,
  ) => {
    setOpenMenu((cur) => (cur?.source === source ? null : { kind, source, anchor }));
  };
  const [assign, setAssign] = useState<
    { mode: AssignMode; anchor: { x: number; y: number; above?: boolean }; entities: LoreEntity[] } | null
  >(null);
  const [catMove, setCatMove] = useState<{ x: number; y: number; above?: boolean } | null>(null);
  const [slotsCategory, setSlotsCategory] = useState<string | null>(null);
  const [catMenu, setCatMenu] = useState<{ x: number; y: number; cat: IndexedCategory } | null>(null);
  const [deleteCat, setDeleteCat] = useState<IndexedCategory | null>(null);
  const [manageModal, setManageModal] = useState<{ initialDelete?: string | null } | null>(null);

  const [grid, setGrid] = useState<HTMLDivElement | null>(null);
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "table">("grid");
  useEffect(() => { if (grid) grid.scrollTop = 0; }, [grid, viewMode, search, filter, colFilter]);
  const [showNewCategory, setShowNewCategory] = useState(false);
  const [newMode, setNewMode] = useState<NewEntryMode | null>(null);
  const pendingExtract = useLoreStore((s) => s.pendingExtract);
  const takePendingExtract = useLoreStore((s) => s.takePendingExtract);
  const [extractSeed, setExtractSeed] = useState<string | null>(null);
  useEffect(() => {
    if (pendingExtract === null) return;
    setExtractSeed(takePendingExtract());
    setNewMode("ai");
  }, [pendingExtract, takePendingExtract]);

  const [menu, setMenu] = useState<
    { x: number; y: number; entity: LoreEntity | null; header?: boolean } | null
  >(null);
  const { importStaged, transferBusy, handleExport, handleImport, setImportStaged,
    handleApplyImport } = useWallTransfer({
    projectPath, t, terms, scanProject,
  });
  const [avatarBusy, setAvatarBusy] = useState<string | null>(null);
  const detailLeaveGuardRef = useRef<((proceed: () => void) => void) | null>(null);

  const detailEntity = useMemo<LoreEntity | null>(() => {
    if (!detailPath) return null;
    return Object.values(index).flat().find((e) => e.dirPath === detailPath) ?? null;
  }, [detailPath, index]);

  const runOutsideDetail = (fn: () => void) => {
    if (detailEntity && detailLeaveGuardRef.current) {
      detailLeaveGuardRef.current(fn);
    } else {
      fn();
    }
  };

  const avatarPaths = useMemo(
    () =>
      Object.values(index)
        .flat()
        .map((e) => e.avatarPath)
        .filter((p): p is string => !!p),
    [index],
  );
  const avatarThumbs = useImageThumbnails(avatarPaths);

  const handleAvatarPick = async (entity: LoreEntity) => {
    if (!projectPath || avatarBusy) return;
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "Images", extensions: [...IMAGE_EXTENSIONS] }],
    });
    if (typeof picked !== "string") return;
    setAvatarBusy(entity.id);
    try {
      const { bytes, ext } = await readImageBytes(picked);
      await setEntityAvatar(entity.dirPath, bytes, ext);
      await refreshEntity(projectPath, entity);
    } finally {
      setAvatarBusy(null);
    }
  };

  const handleAvatarRemove = async (entity: LoreEntity) => {
    if (!projectPath || avatarBusy) return;
    setAvatarBusy(entity.id);
    try {
      await clearEntityAvatar(entity.dirPath);
      await refreshEntity(projectPath, entity);
    } finally {
      setAvatarBusy(null);
    }
  };

  const cats = useMemo(() => indexCategories(index), [index]);

  const allEntities = useMemo(() => {
    const flat: LoreEntity[] = [];
    for (const cat of cats) {
      for (const e of (index[cat.id] ?? [])) flat.push(e);
    }
    return flat;
  }, [cats, index]);

  const collectionList = useMemo(
    () => collectionViews(index, collections),
    [index, collections],
  );

  const [pinRev, setPinRev] = useState(0);
  const pinnedDirs = useMemo(
    () => pinnedEntityDirs(loadPinnedLore(projectPath), allEntities),
    [projectPath, allEntities, pinRev],
  );

  const isOut = useCallback(
    (e: LoreEntity) => scope !== null && !inScope(e, scope) && !pinnedDirs.has(e.dirPath),
    [scope, pinnedDirs],
  );

  // 先按集合轴筛选，分类芯片计数随之动态更新
  const collectionFilteredEntities = useMemo(() => {
    if (colFilter === IN_SCOPE_FILTER) {
      return allEntities.filter((e) => !isOut(e));
    }
    return allEntities.filter((e) => passesFilter(e, colFilter));
  }, [allEntities, colFilter, isOut]);

  const counts = useMemo(() => {
    const out: Record<string, number> = { all: collectionFilteredEntities.length };
    for (const cat of cats) out[cat.id] = 0;
    for (const e of collectionFilteredEntities) {
      out[e.category] = (out[e.category] ?? 0) + 1;
    }
    return out;
  }, [collectionFilteredEntities, cats]);

  const searchWall = useMemo(() => wallSearch(collectionFilteredEntities), [collectionFilteredEntities]);
  const filtered = useMemo(() => searchWall(search, filter), [searchWall, search, filter]);

  const totalRelations = 0; // future

  const hasOverlay = Boolean(
    assign || catMove || openMenu || manageModal || menu || catMenu ||
    newMode || showNewCategory || slotsCategory || deleteCat || importStaged,
  );

  const { handleDeleteEntity, selected, selectMode, toggleManualSelect, onGridPointerDown,
    toggleSelect, cardRefs, marquee, selectedEntities, setSelected, anchorRef, openAssign,
    handleBatchDelete, exitSelect, commitAssign, moveSelectedToCategory } = useWallSelection({
    allEntities, hasOverlay, filtered, setAssign, fileIntoCollections, projectPath,
    moveToCategory, t, deleteEntities, deleteEntity,
  });

  const isUserCategory = (id: string) => customCategories.some((c) => c.id === id);

  const handleCategoryDelete = async (cat: IndexedCategory, choice: CategoryDeleteChoice) => {
    if (!projectPath) return;
    if (choice.kind === "move") {
      const inCat = index[cat.id] ?? [];
      const { failed } = await moveToCategory(projectPath, inCat, choice.target);
      if (failed.length > 0) {
        throw new Error(t("lore.categoryMove.failed", { list: failed.join("、") }));
      }
    }
    if (!cat.orphan) {
      await setCustomCategories(customCategories.filter((c) => c.id !== cat.id));
    }
    if (filter === cat.id) setFilter("all");
  };

  const categoryMenuItems = (cat: IndexedCategory): ContextMenuEntry[] => {
    const n = counts[cat.id] ?? 0;
    const describe: ContextMenuEntry = {
      kind: "item", icon: <NotebookPen size={13} />, label: t("lore.categoryNote.menu"),
      action: () => {
        setCatMenu(null);
        useAppStore.getState().setShowAiDrawer(true, "chat");
        void useAgentStore.getState().sendChat(
          t("lore.categoryNote.prompt", { label: isZh ? cat.labelZh : cat.labelEn, id: cat.id, kb: terms.kb }),
        );
      },
    };
    if (cat.orphan) {
      return [
        describe,
        { kind: "divider" },
        { kind: "item", icon: <FolderOpen size={13} />, label: t("lore.categoryDelete.menuEmpty", { n }),
          action: () => setDeleteCat(cat) },
      ];
    }
    const manageSlots: ContextMenuEntry = {
      kind: "item", icon: <Plus size={13} />, label: t("lore.slotEditor.title"),
      action: () => { setCatMenu(null); setSlotsCategory(cat.id); },
    };
    if (!isUserCategory(cat.id)) {
      return [
        describe, manageSlots,
        { kind: "divider" },
        { kind: "item", icon: <Trash2 size={13} />, label: t("lore.categoryDelete.menu"),
          hint: t("lore.categoryDelete.menuFromPack"), disabled: true, action: () => {} },
      ];
    }
    return [
      describe, manageSlots,
      { kind: "divider" },
      { kind: "item", icon: <Trash2 size={13} />, danger: true, label: t("lore.categoryDelete.menu"),
        action: () => setDeleteCat(cat) },
    ];
  };

  const handleRenameCollection = async (from: string, to: string) => {
    await useProjectStore.getState().renameCollection(from, to);
    if (
      typeof colFilter === "string" &&
      colFilter !== UNGROUPED &&
      colFilter !== IN_SCOPE_FILTER &&
      sameCollection(colFilter, from)
    ) {
      setColFilter(to);
    }
  };

  const handleDeleteCollection = async (name: string) => {
    await useProjectStore.getState().deleteCollection(name);
    if (
      typeof colFilter === "string" &&
      colFilter !== UNGROUPED &&
      colFilter !== IN_SCOPE_FILTER &&
      sameCollection(colFilter, name)
    ) {
      setColFilter(null);
    }
  };

  const { buildMenuItems } = wallMenu({
    project: { projectPath, t, scanProject, scope, setPinRev },
    transfer: { transferBusy, handleExport, handleImport, presentationItems },
    entry: { setNewMode, openDetail, handleDeleteEntity, handleAvatarPick, handleAvatarRemove },
    actions: { menu, setAssign, pinnedBookmarks, toggleBookmark },
  });

  const inScopeCount = useMemo(
    () => (scope === null ? allEntities.length : allEntities.filter((e) => !isOut(e)).length),
    [allEntities, scope, isOut],
  );

  const syncScopeFromFilter = useMemo(() => {
    if (
      typeof colFilter !== "string" ||
      colFilter === UNGROUPED ||
      colFilter === IN_SCOPE_FILTER
    ) {
      return null;
    }
    if (scope && scope.length === 1 && sameCollection(scope[0], colFilter)) {
      return null;
    }
    return colFilter;
  }, [colFilter, scope]);

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((e) => selected.has(e.dirPath));

  const forwardVariants = useMotionPreset(pushForward);
  const backdropVariants = useMotionPreset(pushBackdrop);

  const activeCategoryObj = filter === "all" ? null : cats.find((c) => c.id === filter) ?? null;
  const colLabel = colFilter === UNGROUPED
    ? t("lore.collections.ungrouped")
    : colFilter === IN_SCOPE_FILTER
      ? t("lore.collections.scope.inScope", { defaultValue: "范围内" })
      : colFilter;
  const toolbarHeading = [activeCategoryObj ? categoryLabel(activeCategoryObj, isZh) : null, colLabel]
    .filter(Boolean)
    .join(" · ") || t("lore.wall.allEntries", { entries: terms.entries, defaultValue: `全部${terms.entries}` });

  return (
    <div className={styles.shell}>
      {newMode === "ai" && (
        <LoreGenerator
          initialDescription={extractSeed ?? undefined}
          onClose={() => { setNewMode(null); setExtractSeed(null); }}
          onModeChange={setNewMode}
        />
      )}
      {showNewCategory && (
        <CategorySlotsModal
          onClose={() => setShowNewCategory(false)}
          onSaved={(id) => runOutsideDetail(() => { setFilter(id); openDetail(null); })}
        />
      )}
      {slotsCategory && <CategorySlotsModal categoryId={slotsCategory} onClose={() => setSlotsCategory(null)} />}

      {newMode === "manual" && (
        <NewEntryModal
          initialCategory={filter !== "all" && findCategory(filter) ? (filter as CategoryId) : defaultCategoryId()}
          onClose={() => setNewMode(null)}
          onModeChange={setNewMode}
          onCreate={async (category, name) => {
            if (!projectPath) return;
            const baseId = slugifyEntityId(name);
            const id = await uniqueEntityId(projectPath, category, baseId);
            await createNewEntity(projectPath, category, id, name.trim());
            setNewMode(null);
            const created = useLoreStore.getState().index[category]?.find((e) => e.id === id);
            if (created) openDetail(created.dirPath);
          }}
        />
      )}

      {!sidebarCollapsed && (
        <aside className={styles.sideRail} aria-label={terms.kb}>
          <div className={`${styles.sideScroll} with-scrollbar`}>
            <div className={styles.sideSection}>
              <div className={styles.sideLabelRow}>
                <span className={styles.sideLabel}>{t("lore.wall.categoriesTitle")}</span>
                <div className={styles.sideMiniGroup}>
                  <button
                    type="button"
                    className={styles.sideMiniBtn}
                    disabled={activeCategoryObj?.orphan === true}
                    onClick={() => {
                      if (activeCategoryObj?.orphan) return;
                      setSlotsCategory(filter !== "all" && findCategory(filter) ? filter : defaultCategoryId());
                    }}
                    title={t("lore.slot.manageAction", { defaultValue: "配置特征槽位" })}
                  >
                    <NotebookPen size={12} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    className={styles.sideMiniBtn}
                    onClick={() => setShowNewCategory(true)}
                    title={t("lore.newCategory.hint", { defaultValue: isZh ? "新建一个知识库分类" : "Create a knowledge-base category" })}
                  >
                    <Plus size={12} strokeWidth={2} />
                  </button>
                </div>
              </div>

              <button
                type="button"
                aria-pressed={filter === "all" && !detailEntity}
                className={`${styles.sideItem} ${filter === "all" ? styles.sideItemActive : ""}`}
                onClick={() => runOutsideDetail(() => { setFilter("all"); if (detailEntity) openDetail(null); })}
              >
                <span className={styles.sideItemText}>{t("lore.wall.allEntries", { entries: terms.entries, defaultValue: `全部${terms.entries}` })}</span>
                <span className={styles.sideItemCount}>{counts.all}</span>
              </button>

              {cats.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={filter === cat.id && !detailEntity}
                  className={`${styles.sideItem} ${filter === cat.id ? styles.sideItemActive : ""}`}
                  onClick={() => runOutsideDetail(() => { setFilter(cat.id); if (detailEntity) openDetail(null); })}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    setCatMenu({ x: ev.clientX, y: ev.clientY, cat });
                  }}
                  title={cat.orphan
                    ? (isZh
                        ? "这个分类来自未启用的能力包 · 条目完好，只是不能在这里新建 · 右键可把条目搬走"
                        : "From a pack that isn't enabled — entries are intact, but nothing new can be created here. Right-click to move them out")
                    : t("lore.categoryDelete.chipHint")}
                >
                  <span className={styles.sideDot} style={{ background: categoryColor(cat.id) }} />
                  <span className={styles.sideItemText}>{categoryLabel(cat, isZh)}</span>
                  <span className={styles.sideItemCount}>{counts[cat.id] ?? 0}</span>
                </button>
              ))}
            </div>

            <div className={styles.sideSection}>
              <div className={styles.sideLabelRow}>
                <span className={styles.sideLabel}>{t("lore.wall.collectionsTitle")}</span>
                <button
                  type="button"
                  data-lore-menu-trigger
                  className={styles.sideMiniBtn}
                  aria-expanded={openMenu?.kind === "filter"}
                  title={t("lore.wall.manageCollections")}
                  onClick={(ev) => {
                    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                    toggleMenu("filter", "filter", { x: r.left, y: r.bottom + 4 });
                  }}
                >
                  <Layers size={12} strokeWidth={1.8} />
                </button>
              </div>

              <button
                type="button"
                aria-pressed={colFilter === null}
                className={`${styles.sideItem} ${colFilter === null ? styles.sideItemActive : ""}`}
                onClick={() => runOutsideDetail(() => { setColFilter(null); if (detailEntity) openDetail(null); })}
              >
                <span className={styles.sideItemText}>{t("lore.wall.allCollections")}</span>
              </button>

              {collectionList.map((col) => {
                const active = colFilter === col.name;
                return (
                  <button
                    key={col.name}
                    type="button"
                    aria-pressed={active}
                    className={`${styles.sideItem} ${active ? styles.sideItemActive : ""}`}
                    onClick={() => runOutsideDetail(() => { setColFilter(active ? null : col.name); if (detailEntity) openDetail(null); })}
                  >
                    <span className={styles.sideItemText}>{col.name}</span>
                    <span className={styles.sideItemCount}>{col.count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.sideFoot}>
            <ScopeButton
              scope={scope}
              open={openMenu?.kind === "scope" && openMenu.source === "scope"}
              onOpen={(anchor) => toggleMenu("scope", "scope", anchor)}
            />
            {projectPath && <SyncPresence />}
          </div>
        </aside>
      )}

      <div className={styles.stageWrap}>
      <AnimatePresence initial={false}>
        {detailEntity ? (
          <motion.div
            key="detail"
            variants={forwardVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            transition={springScreen}
            style={fillLayer}
          >
            <LoreDetail
              key={detailEntity.dirPath}
              entity={detailEntity}
              initialEditing={detailEditing}
              leaveGuardRef={detailLeaveGuardRef}
              onBack={() => openDetail(null)}
            />
          </motion.div>
        ) : (
          <motion.div
            key="grid"
            variants={backdropVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            transition={springScreen}
            style={fillLayer}
          >
            <div className={styles.mainCol}>
                <div className={styles.toolbar}>
                  <div className={styles.toolbarTitleGroup}>
                    <h1 className={styles.toolbarHeading} title={toolbarHeading}>{toolbarHeading}</h1>
                    <span className={styles.toolbarSub}>
                      {scope !== null
                        ? t("lore.collections.wallStatsScoped", {
                            entries: allEntities.length,
                            inScope: allEntities.length - allEntities.filter(isOut).length,
                          })
                        : collectionList.length > 0
                          ? t("lore.collections.wallStats", {
                              entries: filtered.length,
                              collections: collectionList.length,
                            })
                          : t("lore.wallStats", {
                              defaultValue: "{{n}} 条 · {{r}} 关系",
                              n: filtered.length,
                              r: totalRelations,
                              entries: terms.entries,
                            })}
                    </span>
                  </div>

                  <div className={styles.search}>
                    <Search size={13} color="var(--color-text-muted)" strokeWidth={1.7} />
                    <input
                      className={styles.searchInput}
                      placeholder={t("lore.collections.wallFilterPlaceholder", { entries: terms.entries })}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    {search && (
                      <button
                        type="button"
                        className={styles.searchClear}
                        aria-label={t("common.clear", { defaultValue: isZh ? "清空" : "Clear" })}
                        onClick={() => setSearch("")}
                      >
                        <X size={12} strokeWidth={1.8} />
                      </button>
                    )}
                  </div>

                  <span className={styles.spacer} />

                  <div className={styles.viewSeg} role="group" aria-label={t("lore.read.modeSwitch")}>
                    <button
                      type="button"
                      className={`${styles.viewSegBtn} ${viewMode === "grid" ? styles.viewSegBtnActive : ""}`}
                      aria-pressed={viewMode === "grid"}
                      onClick={() => setViewMode("grid")}
                      title={t("lore.wall.viewGrid")}
                    >
                      <LayoutGrid size={13} strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      className={`${styles.viewSegBtn} ${viewMode === "table" ? styles.viewSegBtnActive : ""}`}
                      aria-pressed={viewMode === "table"}
                      onClick={() => setViewMode("table")}
                      title={t("lore.wall.viewTable")}
                    >
                      <Table2 size={13} strokeWidth={1.8} />
                    </button>
                  </div>

                  <button
                    type="button"
                    aria-pressed={selectMode}
                    className={`${styles.batchToggle} ${selectMode ? styles.batchToggleActive : ""}`}
                    onClick={toggleManualSelect}
                  >
                    <CheckSquare size={12} strokeWidth={1.8} />
                    <span>{t("lore.collections.select.toggle")}</span>
                  </button>

                  <button
                    type="button"
                    className={styles.btnGhostText}
                    onClick={() => setNewMode("ai")}
                    title={t("lore.panel.aiGenerate", { defaultValue: "AI 提取条目" })}
                  >
                    <Sparkles size={13} strokeWidth={1.8} className={styles.accentIcon} />
                    <span>{t("lore.panel.aiGenerate", { defaultValue: "AI 提取" })}</span>
                  </button>

                  <button type="button" className={styles.btnPrimary} onClick={() => setNewMode("manual")}>
                    <Plus size={13} strokeWidth={2.2} />
                    <span>{t("lore.panel.newEntry")}</span>
                  </button>

                  <button
                    type="button"
                    className={styles.btnGhost}
                    onClick={(ev) => {
                      const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                      setMenu({ x: r.left, y: r.bottom + 4, entity: null, header: true });
                    }}
                    title={t("lore.detail.moreActions", { defaultValue: "更多操作" })}
                  >
                    <MoreHorizontal size={14} strokeWidth={1.9} />
                  </button>
                </div>

                {categoryNote && (
                  <div className={styles.categoryNote} title={categoryNote}>
                    <NotebookText size={13} strokeWidth={1.8} className={styles.categoryNoteIcon} />
                    <span className={styles.categoryNoteText}>{categoryNote}</span>
                    <span className={styles.categoryNoteMore}>{t("lore.categoryNote.hint")}</span>
                  </div>
                )}

                {scope !== null && (
                  <ScopeBand
                    index={index}
                    scope={scope}
                    onlyInScope={colFilter === IN_SCOPE_FILTER}
                    onToggleOnlyInScope={() =>
                      setColFilter((cur) => (cur === IN_SCOPE_FILTER ? null : IN_SCOPE_FILTER))
                    }
                    onSwitch={(anchor) => toggleMenu("scope", "band", anchor)}
                    onReset={() => setScope(projectPath, null)}
                  />
                )}

                <div className={styles.gridArea}>
                  <WallEntries
                    view={{ viewMode, grid, setGrid, filtered, allEntities }}
                    selection={{ selectMode, selected, toggleSelect, cardRefs, onGridPointerDown, marquee }}
                    actions={{ setMenu, setNewMode, openDetail, setSearch, setFilter, setColFilter }}
                    bookmarks={{ projectPath, pinnedBookmarks, toggleBookmark }}
                    scopeInfo={{ isOut, scope, pinnedDirs }}
                    avatars={{ handleAvatarPick, avatarThumbs }}
                  />

                {selectMode && (
                  <div className={cs.floatingBar}>
                    <span className={cs.floatingCount}>
                      {t("lore.collections.select.selected", { n: selectedEntities.length })}
                    </span>
                    <button
                      type="button"
                      className={cs.floatingBtnLink}
                      disabled={filtered.length === 0}
                      onClick={() => {
                        setSelected(
                          allFilteredSelected ? new Set() : new Set(filtered.map((e) => e.dirPath)),
                        );
                        anchorRef.current = null;
                      }}
                    >
                      {allFilteredSelected
                        ? t("lore.collections.select.unselectAll")
                        : t("lore.collections.select.selectAllShort")}
                    </button>
                    <span className={cs.floatingSep} />
                    <button
                      type="button"
                      className={cs.floatingBtn}
                      disabled={selectedEntities.length === 0}
                      onClick={(ev) => openAssign(ev, "batch")}
                    >
                      <Layers size={12} strokeWidth={1.8} />
                      {t("lore.collections.select.collectionsMenu")}
                    </button>
                    <button
                      type="button"
                      className={cs.floatingBtn}
                      disabled={selectedEntities.length === 0}
                      onClick={(ev) => {
                        const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                        setCatMove({ x: r.left, y: r.top - 8, above: true });
                      }}
                    >
                      <FolderOpen size={12} strokeWidth={1.8} />
                      {t("lore.categoryMove.cta")}
                    </button>
                    <button
                      type="button"
                      className={cs.floatingBtn}
                      disabled={selectedEntities.length === 0 || transferBusy || !projectPath}
                      onClick={() => void handleExport(selectedEntities)}
                    >
                      <FileDown size={12} strokeWidth={1.8} />
                      {t("lore.collections.select.exportShort")}
                    </button>
                    <button
                      type="button"
                      className={`${cs.floatingBtn} ${cs.floatingBtnDanger}`}
                      disabled={selectedEntities.length === 0 || !projectPath}
                      onClick={() => void handleBatchDelete()}
                    >
                      <Trash2 size={12} strokeWidth={1.8} />
                      {t("lore.collections.select.deleteShort")}
                    </button>
                    <span className={cs.floatingSep} />
                    <button
                      type="button"
                      className={cs.floatingClose}
                      aria-label={t("lore.collections.select.cancel")}
                      title={t("lore.collections.select.cancel")}
                      onClick={exitSelect}
                    >
                      <X size={14} strokeWidth={1.8} />
                    </button>
                  </div>
                )}
                </div>
              </div>
          </motion.div>
        )}
      </AnimatePresence>
      </div>

      {openMenu?.kind === "filter" && (
        <CollectionMenu
          index={index}
          declared={collections}
          filter={colFilter}
          scope={scope}
          inScopeCount={inScopeCount}
          anchor={openMenu.anchor}
          onFilter={(next) => runOutsideDetail(() => { setColFilter(next); if (detailEntity) openDetail(null); })}
          onSetOnlyScope={(name) => setScope(projectPath, [name])}
          onCreate={(name) => useProjectStore.getState().setCollections([...collections, name])}
          onRename={handleRenameCollection}
          onRequestDelete={(name) => setManageModal({ initialDelete: name })}
          onManage={() => setManageModal({})}
          onClose={() => setOpenMenu(null)}
        />
      )}

      {openMenu?.kind === "scope" && (
        <ScopeMenu
          index={index}
          declared={collections}
          scope={scope}
          anchor={openMenu.anchor}
          syncLabel={
            syncScopeFromFilter
              ? t("lore.collections.scope.syncFromFilter", { name: syncScopeFromFilter })
              : undefined
          }
          onSyncFromFilter={
            syncScopeFromFilter ? () => setScope(projectPath, [syncScopeFromFilter]) : undefined
          }
          onPick={(next) => setScope(projectPath, next)}
          onClose={() => setOpenMenu(null)}
        />
      )}

      {assign && (
        <CollectionAssignMenu
          index={index}
          declared={collections}
          entities={assign.entities}
          mode={assign.mode}
          anchor={assign.anchor}
          onCommit={(add, remove) => void commitAssign(assign.entities, add, remove)}
          onClose={() => setAssign(null)}
        />
      )}

      {catMove && (
        <CategoryMoveMenu
          entities={selectedEntities}
          anchor={catMove}
          onPick={moveSelectedToCategory}
          onNewCategory={() => setShowNewCategory(true)}
          onClose={() => setCatMove(null)}
        />
      )}

      {catMenu && (
        <ContextMenu
          x={catMenu.x}
          y={catMenu.y}
          items={categoryMenuItems(catMenu.cat)}
          onClose={() => setCatMenu(null)}
        />
      )}

      {deleteCat && (
        <CategoryDeleteModal
          categoryId={deleteCat.id}
          label={categoryLabel(deleteCat, isZh)}
          entities={index[deleteCat.id] ?? []}
          targets={relocationTargets(deleteCat.id)}
          orphan={deleteCat.orphan}
          onConfirm={(choice) => handleCategoryDelete(deleteCat, choice)}
          onClose={() => setDeleteCat(null)}
        />
      )}

      {manageModal && (
        <CollectionsManageModal
          index={index}
          declared={collections}
          scope={scope}
          initialDelete={manageModal.initialDelete}
          onClose={() => setManageModal(null)}
          onReorder={(next) => useProjectStore.getState().setCollections(next)}
          onCreate={(name) => useProjectStore.getState().setCollections([...collections, name])}
          onRename={handleRenameCollection}
          onDelete={handleDeleteCollection}
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu)}
          onClose={() => setMenu(null)}
        />
      )}

      {importStaged && (
        <LoreImportModal
          staged={importStaged}
          onCancel={() => {
            void cancelLoreImport(importStaged.tempDir);
            setImportStaged(null);
          }}
          onApply={handleApplyImport}
        />
      )}
    </div>
  );
}
