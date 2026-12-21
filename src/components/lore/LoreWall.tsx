import { usePresentationExport } from "./usePresentationExport";
import { SchemaMergePanel } from "./SchemaMergePanel";
import type { SchemaChoices } from "../../lib/profile/transferSchema";
import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useTranslation } from "react-i18next";
import {
  Bookmark, Search, Sparkles, Plus, Camera, BookOpen, Pencil, FolderOpen, RotateCw, Trash2,
  FileDown, FileUp, MoreHorizontal, AlertTriangle, Layers, Pin, ImageOff, NotebookPen,
  NotebookText, CheckSquare, X, LayoutGrid, Table2,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useLoreStore } from "../../stores/loreStore";
import { EMPTY_BOOKMARKS, useBookmarkStore } from "../../stores/bookmarkStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import {
  applyLoreImport,
  cancelLoreImport,
  collectionViews,
  entityCollections,
  exportLoreBundle,
  indexCategories,
  inScope,
  loadPinnedLore,
  passesFilter,
  pinnedEntityDirs,
  relocationTargets,
  sameCollection,
  savePinnedLore,
  scopeHas,
  clearEntityAvatar,
  setEntityAvatar,
  slugifyEntityId,
  stageLoreImport,
  uniqueEntityId,
  UNGROUPED,
  type CategoryId,
  type ConflictStrategy,
  type IndexedCategory,
  type LoreEntity,
  type StagedLoreImport,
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
import { categoryLabel, defaultCategoryId, findCategory, loreCategories } from "../../lib/profile";
import { useAppStore } from "../../stores/appStore";
import { useAgentStore } from "../../stores/agentStore";
import { useImageThumbnails } from "./useImageDataUrl";
import { useImeGuard } from "../../lib/ime";
import { LoreGenerator } from "./LoreGenerator";
import { NewEntryTabs, type NewEntryMode } from "./ai/NewEntryTabs";
import { LoreDetail } from "./LoreDetail";
import { SyncPresence } from "./SyncPresence";
import { useSyncStore, WALL_RECHECK_COOLDOWN_MS } from "../../stores/syncStore";
import { ContextMenu, type ContextMenuEntry } from "../common/ContextMenu";
import { ModalShell } from "../common/ModalShell";
import { fillLayer, pushBackdrop, pushForward, springScreen, useMotionPreset } from "../../lib/motion";
import styles from "./LoreWall.module.css";

import { categoryColor } from "./catColor";
import { baseName, isSamePath, toPosixPath } from "../../lib/paths";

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

  const [selectMode, setSelectMode] = useState(false);
  const manualSelectRef = useRef(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  /** ⇧ 连选的锚点：上一次「非连选」点中的那一张。 */
  const anchorRef = useRef<string | null>(null);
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
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const gridRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "table">("grid");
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
  const [importStaged, setImportStaged] = useState<StagedLoreImport | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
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

  const filtered = useMemo(() => {
    let list = collectionFilteredEntities;
    if (filter !== "all") list = list.filter((e) => e.category === filter);
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (e) =>
          e.name.toLowerCase().includes(q) ||
          e.aliases.some((a) => a.toLowerCase().includes(q)) ||
          e.summary.toLowerCase().includes(q),
      );
    }
    return list;
  }, [collectionFilteredEntities, filter, search]);

  const totalRelations = 0; // future

  const selectedEntities = useMemo(
    () => allEntities.filter((e) => selected.has(e.dirPath)),
    [allEntities, selected],
  );

  const exitSelect = useCallback(() => {
    manualSelectRef.current = false;
    setSelectMode(false);
    setSelected(new Set());
    anchorRef.current = null;
  }, []);

  const toggleManualSelect = () => {
    if (selectMode) {
      exitSelect();
    } else {
      manualSelectRef.current = true;
      setSelectMode(true);
    }
  };

  const hasOverlay = Boolean(
    assign || catMove || openMenu || manageModal || menu || catMenu ||
    newMode || showNewCategory || slotsCategory || deleteCat || importStaged,
  );

  useEffect(() => {
    if (!selectMode || hasOverlay) return;
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") exitSelect(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectMode, hasOverlay, exitSelect]);

  const toggleSelect = (entity: LoreEntity, ev: React.MouseEvent) => {
    const next = new Set(selected);
    if (ev.shiftKey && anchorRef.current) {
      const order = filtered.map((e) => e.dirPath);
      const a = order.indexOf(anchorRef.current);
      const b = order.indexOf(entity.dirPath);
      if (a >= 0 && b >= 0) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(order[i]);
        setSelected(next);
        setSelectMode(true);
        return;
      }
    }
    if (next.has(entity.dirPath)) next.delete(entity.dirPath);
    else next.add(entity.dirPath);
    anchorRef.current = entity.dirPath;
    setSelected(next);
    if (next.size === 0 && !manualSelectRef.current) {
      setSelectMode(false);
      anchorRef.current = null;
    } else {
      setSelectMode(true);
    }
  };

  const openAssign = (ev: React.MouseEvent, mode: AssignMode, entities?: LoreEntity[]) => {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    setAssign({
      mode,
      anchor: { x: r.left, y: r.top - 8, above: true },
      entities: entities ?? selectedEntities,
    });
  };

  const commitAssign = async (entities: LoreEntity[], add: string[], remove: string[]) => {
    try {
      await fileIntoCollections(entities, add, remove);
    } catch (e) {
      console.warn("[lore] filing failed:", e);
    }
  };

  const moveSelectedToCategory = async (
    category: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ moved: number; failed: number }> => {
    if (!projectPath || selectedEntities.length === 0) return { moved: 0, failed: 0 };
    const targets = selectedEntities;
    try {
      const { moves, failed } = await moveToCategory(projectPath, targets, category, onProgress);
      if (moves.length > 0) {
        const byFrom = new Map(moves.map((m) => [m.from, m.to]));
        setSelected((cur) => new Set([...cur].map((p) => byFrom.get(p) ?? p)));
        anchorRef.current = anchorRef.current
          ? (byFrom.get(anchorRef.current) ?? anchorRef.current)
          : null;
      }
      if (failed.length > 0) console.warn("[lore] category move: not moved:", failed);
      return { moved: moves.length, failed: failed.length };
    } catch (e) {
      console.warn("[lore] category move failed:", e);
      return { moved: 0, failed: targets.length };
    }
  };

  const handleBatchDelete = async () => {
    if (!projectPath || selectedEntities.length === 0) return;
    if (!window.confirm(t("lore.collections.select.deleteConfirm", { n: selectedEntities.length }))) return;
    await deleteEntities(projectPath, selectedEntities);
    exitSelect();
  };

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

  const onGridPointerDown = (ev: React.PointerEvent) => {
    if (ev.button !== 0) return;
    if ((ev.target as HTMLElement).closest("[data-lore-card]")) return;
    const start = { x: ev.clientX, y: ev.clientY };
    let moved = false;
    const onMove = (m: PointerEvent) => {
      if (!moved && Math.abs(m.clientX - start.x) + Math.abs(m.clientY - start.y) < 6) return;
      moved = true;
      const rect = { x0: Math.min(start.x, m.clientX), y0: Math.min(start.y, m.clientY), x1: Math.max(start.x, m.clientX), y1: Math.max(start.y, m.clientY) };
      setMarquee(rect);
      const hit = new Set<string>();
      for (const [dir, el] of cardRefs.current) {
        const b = el.getBoundingClientRect();
        if (b.right >= rect.x0 && b.left <= rect.x1 && b.bottom >= rect.y0 && b.top <= rect.y1) hit.add(dir);
      }
      setSelectMode(hit.size > 0 || manualSelectRef.current);
      setSelected(hit);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setMarquee(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleDeleteEntity = async (e: LoreEntity) => {
    if (!projectPath) return;
    if (!window.confirm(t("lore.panel.deleteConfirm", { name: e.name }))) return;
    await deleteEntity(projectPath, e);
    if (selected.has(e.dirPath)) {
      const next = new Set(selected);
      next.delete(e.dirPath);
      setSelected(next);
      if (next.size === 0 && !manualSelectRef.current) {
        setSelectMode(false);
        anchorRef.current = null;
      }
    }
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

  const handleExport = async (entries?: LoreEntity[]) => {
    if (!projectPath || transferBusy) return;
    setTransferBusy(true);
    try {
      const saved = await exportLoreBundle(projectPath, entries?.map((e) => e.dirPath), (dependencies) => {
        const shown = dependencies.slice(0, 12).map((d) =>
          `${d.source.slice(0, 180)} → ${d.target.slice(0, 180)}`).join("\n");
        return window.confirm(t("lore.transfer.dependencyWarning", {
          count: dependencies.length, details: shown,
          more: dependencies.length > 12 ? t("lore.transfer.dependenciesMore", { count: dependencies.length - 12 }) : "",
        }));
      });
      if (saved) revealItemInDir(saved).catch((e) => {
        console.error("[LoreWall] reveal exported bundle failed:", e);
        window.alert(`${t("lore.transfer.exportedTo", { path: saved })}\n${t("fileTree.revealFailed", { name: baseName(saved) })} ${e instanceof Error ? e.message : String(e)}`);
      });
    } catch (err) {
      window.alert(`${t("lore.transfer.exportFailed", { kb: terms.kb })}\n${err}`);
    } finally {
      setTransferBusy(false);
    }
  };

  const handleImport = async () => {
    if (!projectPath || transferBusy) return;
    setTransferBusy(true);
    try {
      const staged = await stageLoreImport(projectPath);
      if (staged) setImportStaged(staged);
    } catch (err) {
      const empty = err instanceof Error && err.message === "empty-bundle";
      window.alert(empty
        ? t("lore.transfer.emptyBundle", { kb: terms.kb })
        : `${t("lore.transfer.importFailed", { kb: terms.kb })}\n${err}`);
    } finally {
      setTransferBusy(false);
    }
  };

  const handleApplyImport = async (strategy: ConflictStrategy, choices: SchemaChoices) => {
    if (!projectPath || !importStaged) return;
    try {
      const summary = await applyLoreImport(projectPath, importStaged, strategy, choices);
      await useProjectStore.getState().reloadCategoryDefinitions(projectPath);
      setImportStaged(null);
      await scanProject(projectPath);
      useLoreStore.getState().markMutated();
      let msg = t("lore.transfer.importDone", { imported: summary.imported, skipped: summary.skipped });
      if (summary.hiddenCategories.length > 0) {
        msg += `\n${t("lore.transfer.hiddenCategories", { categories: summary.hiddenCategories.join(", ") })}`;
      }
      window.alert(msg);
    } catch (err) {
      setImportStaged(null);
      await useProjectStore.getState().reloadCategoryDefinitions(projectPath);
      await scanProject(projectPath);
      useLoreStore.getState().markMutated();
      window.alert(`${t("lore.transfer.importFailed", { kb: terms.kb })}\n${err}`);
    }
  };

  const transferItems = (): ContextMenuEntry[] => {
    const disabled = !projectPath || transferBusy;
    return [
      { kind: "item", icon: <FileDown size={13} />, label: t("lore.transfer.export"),
        disabled, action: () => void handleExport() },
      { kind: "item", icon: <FileUp size={13} />, label: t("lore.transfer.import"),
        disabled, action: () => void handleImport() },
    ];
  };

  const refreshItem = (): ContextMenuEntry => ({
    kind: "item", icon: <RotateCw size={13} />, label: t("fileTree.refresh"),
    disabled: !projectPath,
    action: () => { if (projectPath) void scanProject(projectPath); },
  });

  const buildMenuItems = (m: { entity: LoreEntity | null; header?: boolean }): ContextMenuEntry[] => {
    const e = m.entity;
    if (m.header) {
      const items: ContextMenuEntry[] = [
        { kind: "item", icon: <Sparkles size={13} />, label: t("lore.newEntry.ai", { defaultValue: "AI 提取" }),
          action: () => setNewMode("ai") },
        { kind: "divider" },
        ...transferItems(),
        { kind: "divider" },
        refreshItem(),
      ];
      if (projectPath && !useSyncStore.getState().binding) {
        items.push({ kind: "divider" }, {
          kind: "item",
          label: t("sync.wBind"),
          action: () => useAppStore.getState().openProjectConfig("sync"),
        });
      }
      return items;
    }
    if (!e) {
      return [
        { kind: "item", icon: <Plus size={13} />, label: t("lore.panel.newEntry"),
          action: () => setNewMode("manual") },
        { kind: "item", icon: <Sparkles size={13} />, label: t("lore.newEntry.ai", { defaultValue: "AI 提取" }),
          action: () => setNewMode("ai") },
        { kind: "divider" },
        ...transferItems(),
        { kind: "divider" },
        refreshItem(),
      ];
    }
    return [
      { kind: "item", icon: <BookOpen size={13} />, label: t("fileTree.open"),
        action: () => openDetail(e.dirPath) },
      { kind: "item", icon: <Pencil size={13} />, label: t("lore.detail.edit", { defaultValue: "编辑" }),
        action: () => openDetail(e.dirPath, true) },
      { kind: "item", icon: <Bookmark size={13} />,
        label: pinnedBookmarks.includes(e.dirPath) ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite"),
        action: () => { if (projectPath) toggleBookmark(projectPath, e.dirPath); } },
      { kind: "item", icon: <FileDown size={13} />, label: t("lore.transfer.export"),
        disabled: !projectPath || transferBusy, action: () => void handleExport([e]) },
      ...presentationItems(e, transferBusy),
      { kind: "item", icon: <Camera size={13} />, label: t("lore.wall.changeAvatar", { defaultValue: "更换头像" }),
        action: () => void handleAvatarPick(e) },
      ...(e.avatarPath
        ? [{
            kind: "item" as const,
            icon: <ImageOff size={13} />,
            label: t("lore.wall.removeAvatar"),
            action: () => void handleAvatarRemove(e),
          }]
        : []),
      { kind: "divider" },
      { kind: "item", icon: <Layers size={13} />, label: t("lore.collections.assign.menuLabel"),
        action: () => setAssign({
          mode: "single",
          anchor: { x: menu?.x ?? 0, y: (menu?.y ?? 0) + 4 },
          entities: [e],
        }) },
      ...(scope !== null && !inScope(e, scope)
        ? [{
            kind: "item" as const,
            icon: <Pin size={13} />,
            label: t("lore.collections.assign.makeVisible"),
            action: () => {
              const cur = loadPinnedLore(projectPath);
              if (!cur.some((p) => isSamePath(p, e.dirPath))) savePinnedLore(projectPath, [...cur, e.dirPath]);
              setPinRev((n) => n + 1);
            },
          }]
        : []),
      { kind: "divider" },
      { kind: "item", icon: <FolderOpen size={13} />, label: t("lore.panel.showInBrowser"),
        action: () => {
          revealItemInDir(e.dirPath).catch((err) => {
            console.error("[LoreWall] reveal failed:", err);
            window.alert(`${t("fileTree.revealFailed", { name: e.name })} ${err instanceof Error ? err.message : String(err)}`);
          });
        } },
      { kind: "item", icon: <Trash2 size={13} />, label: t("lore.panel.deleteEntity"), danger: true,
        action: () => void handleDeleteEntity(e) },
    ];
  };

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
                  <div
                    ref={gridRef}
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
                            {filtered.map((e) => {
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
                            })}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div key={scope ? scope.join("│") : "all"} className={styles.grid}>
                      {filtered.map((e) => {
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
                      })}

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

function NewEntryModal({
  initialCategory,
  onClose,
  onModeChange,
  onCreate,
}: {
  initialCategory: CategoryId;
  onClose: () => void;
  onModeChange: (mode: NewEntryMode) => void;
  onCreate: (category: CategoryId, name: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const [category, setCategory] = useState<CategoryId>(() =>
    findCategory(initialCategory) ? initialCategory : defaultCategoryId(),
  );
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const ime = useImeGuard();
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onClose)();

  const handleSubmit = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await onCreate(category, name);
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell overlayClassName={styles.modalBackdrop} onClose={onClose} isDirty={name.trim().length > 0} closeOnBackdrop={false} closeRef={shellCloseRef}>
      <div className={styles.modal}>
        <div className={styles.modalHeader}>
          <div className={styles.modalEyebrow}>{isZh ? "新建条目" : "NEW ENTRY"}</div>
          <div className={styles.modalTitle}>{t("lore.panel.newEntry")}</div>
        </div>

        <div className={styles.modalBody}>
          <NewEntryTabs value="manual" onChange={onModeChange} />
          <label className={styles.modalLabel}>{isZh ? "分类" : "Category"}</label>
          <div className={styles.modalCats}>
            {loreCategories().map((cat) => (
              <span
                key={cat.id}
                className={`${styles.chip} ${category === cat.id ? styles.chipActive : ""}`}
                onClick={() => setCategory(cat.id)}
              >
                <span className={styles.chipDot} style={{ background: categoryColor(cat.id) }} />
                {categoryLabel(cat, isZh)}
              </span>
            ))}
          </div>

          <label className={styles.modalLabel}>{isZh ? "名称" : "Name"}</label>
          <input
            className={styles.modalInput}
            placeholder={t("lore.form.namePlaceholder", { defaultValue: isZh ? "条目名称" : "Entry name" })}
            value={name}
            onChange={(e) => setName(e.target.value)}
            {...ime.imeProps}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !ime.isComposing(e)) void handleSubmit();
            }}
            autoFocus
          />
        </div>

        <div className={styles.modalActions}>
          <button className={styles.btnSecondary} onClick={requestClose}>
            {t("lore.form.cancel", { defaultValue: isZh ? "取消" : "Cancel" })}
          </button>
          <button
            className={styles.btnPrimary}
            onClick={handleSubmit}
            disabled={!name.trim() || saving}
          >
            {saving
              ? t("lore.form.creating", { defaultValue: isZh ? "创建中…" : "Creating…" })
              : t("lore.form.create", { defaultValue: isZh ? "创建" : "Create" })}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

function LoreImportModal({
  staged,
  onCancel,
  onApply,
}: {
  staged: StagedLoreImport;
  onCancel: () => void;
  onApply: (strategy: ConflictStrategy, choices: SchemaChoices) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = useTerms();
  const [choices, setChoices] = useState<SchemaChoices>({});
  const [strategy, setStrategy] = useState<ConflictStrategy>("skip");
  const [applying, setApplying] = useState(false);
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onCancel)();

  const conflicts = staged.entities.filter((e) => e.conflicts);
  const strategies: { value: ConflictStrategy; label: string }[] = [
    { value: "skip", label: t("lore.transfer.strategySkip") },
    { value: "overwrite", label: t("lore.transfer.strategyOverwrite") },
    { value: "keepBoth", label: t("lore.transfer.strategyKeepBoth") },
  ];

  const handleApply = async () => {
    if (applying) return;
    setApplying(true);
    try {
      await onApply(strategy, choices);
    } finally {
      setApplying(false);
    }
  };

  return (
    <ModalShell overlayClassName={styles.modalBackdrop} onClose={onCancel} closeOnBackdrop={false} closeOnEscape={!applying} closeRef={shellCloseRef}>
      <div className={styles.modal}>
        <div className={styles.modalHeader}>
          <div className={styles.modalEyebrow}>{isZh ? `导入${terms.kb}` : "IMPORT"}</div>
          <div className={styles.modalTitle}>{t("lore.transfer.import")}</div>
        </div>

        <div className={styles.modalBody}>
          <div style={{ font: "400 12.5px/1.7 var(--font-sans)", color: "var(--color-text-secondary)" }}>
            {t("lore.transfer.stagedSummary", { count: staged.entities.length })}
            {staged.manifest?.profileId && (
              <> · {t("lore.transfer.sourceProfile", { profile: staged.manifest.profileId })}</>
            )}
          </div>

          {staged.schema && <SchemaMergePanel {...staged.schema} choices={choices} onChange={setChoices} disabled={applying} />}
          {conflicts.length > 0 && (
            <>
              <div style={{
                display: "flex", alignItems: "center", gap: 6, marginTop: 10,
                font: "500 12px/1.5 var(--font-sans)", color: "var(--color-amber, #b45309)",
              }}>
                <AlertTriangle size={13} />
                {t("lore.transfer.conflictCount", { count: conflicts.length })}
              </div>
              <div style={{ font: "400 12px/1.6 var(--font-sans)", color: "var(--color-text-muted)", marginTop: 4 }}>
                {conflicts.slice(0, 8).map((e) => e.name).join("、")}
                {conflicts.length > 8 && ` …(+${conflicts.length - 8})`}
              </div>

              <label className={styles.modalLabel}>{t("lore.transfer.strategyLabel")}</label>
              <div className={styles.modalCats}>
                {strategies.map((s) => (
                  <span
                    key={s.value}
                    className={`${styles.chip} ${strategy === s.value ? styles.chipActive : ""}`}
                    onClick={() => setStrategy(s.value)}
                  >
                    {s.label}
                  </span>
                ))}
              </div>
              {strategy === "overwrite" && (
                <div style={{ font: "400 12px/1.6 var(--font-sans)", color: "var(--color-text-muted)", marginTop: 6 }}>
                  {t("lore.transfer.strategyOverwriteHint")}
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.modalActions}>
          <button className={styles.btnSecondary} onClick={requestClose} disabled={applying}>
            {t("lore.form.cancel", { defaultValue: isZh ? "取消" : "Cancel" })}
          </button>
          <button className={styles.btnPrimary} onClick={handleApply} disabled={applying}>
            {applying ? t("lore.transfer.importing") : t("lore.transfer.importConfirm")}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
