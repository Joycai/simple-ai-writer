import { create } from "zustand";
import { authorizeProjectRoot, chooseAuthorizedProjectFolder } from "../lib/projectAuthorization";
import { requiresFileAuthorization } from "../lib/distribution";
import {
  openProjectFolder,
  registerProjectRoot,
  scaffoldProject,
  readDirRecursive,
  getDb,
  resetDb,
  type FileNode,
} from "../lib/project";
import { ancestorsOf } from "../lib/fs/selection";
import { useMemo } from "react";
import {
  appTerms,
  builtinProfile,
  loadProfileFile,
  parseCategoryList,
  parseFacetSlots,
  type CategoryExtensions,
  type FacetSlot,
  resetActiveWorkspace,
  resolveWorkspace,
  saveProfileFile,
  setActiveWorkspace,
  DEFAULT_DOC_MODEL,
  DEFAULT_SECTION_LABELS,
  NOVEL_PROFILE,
  loreCategoryIds,
  suggestCategoryId,
  type DocModel,
  type ProfileCategory,
  type ResolvedTerms,
  type ResolvedWorkspace,
  type SectionId,
  type WorkspaceProfile,
} from "../lib/profile";
import { isChapterFile, moveInSpineOnDisk, normalizeChapterFileName } from "../lib/context/outline";
import { moveMemory } from "../lib/context/memory";
import type { LoreOrganizer } from "../lib/agent/registry";
import {
  fileEntities,
  normalizeCollections,
  refileCollection,
  // 起别名，因为 store 上有同名的 action：`renameCollection(list, …)` 这种写法在
  // action 体内读起来像递归调用自己，而它其实是那个纯函数。
  removeCollection as removeFromList,
  renameCollection as renameInList,
  renameScope,
  sameCollection,
  scopeHas,
  scopeWithout,
  type LoreEntity,
  type LoreEntityAddress,
} from "../lib/lore";
import { copyPath, fileExists, makeDir, removeDir, removeFile, renamePath, statPath, writeFile } from "../lib/fs/fileio";
import { projectFilesFromTree, type ProjectFile } from "../lib/fs/images";
import { baseNameOf, resolveCopyTarget, type TransferMode } from "../lib/fs/moveCopy";
import { collapseAllMap, expandAllMap } from "../lib/fs/selection";
import { copyDocumentAssets, discardDocumentAssets, moveDocumentAssets, relinkAssetGroup } from "../lib/image/assets";
import { baseName, isSamePath, isStrictDescendant, projectRelative } from "../lib/paths";
import { acquireProjectLock, focusExistingInstance, releaseProjectLock } from "../lib/instance";
import { useLoreStore } from "./loreStore";
import { useEditorStore } from "./editorStore";
import { useAppStore, viewNeedsProject, type MainView } from "./appStore";
import { useComposerStore } from "./composerStore";

/**
 * Persist any unsaved editor/lore edits and cancel their pending autosave timers.
 *
 * Exported because anything that reads the project *off disk* — closing it,
 * switching projects, taking a backup — needs the in-memory edits down first,
 * and each caller re-deriving "which stores might be dirty" is how one of them
 * ends up missing the lore panel.
 */
export async function flushDirtyDocuments(): Promise<void> {
  const editor = useEditorStore.getState();
  if (editor.saveTimer) clearTimeout(editor.saveTimer);
  if (editor.isDirty && editor.filePath) await editor.saveNow();

  const lore = useLoreStore.getState();
  if (lore.saveTimer) clearTimeout(lore.saveTimer);
  if (lore.isDirty && lore.selectedEntity && lore.selectedFile) await lore.saveNow();
}

/**
 * What the chat side does around a project switch. Passed in by
 * `stores/projectLifecycle.ts` rather than imported: agentStore reads this
 * store, so importing it back closed a cycle (docs/feature/code-structure-plan.md
 * P4). Required, not optional, so a caller that skips the coordinator fails to
 * compile instead of silently switching without asking.
 */
export interface ProjectSwitchHooks {
  /** Asked before leaving the open project; false cancels. `name` is null when closing. */
  confirmLeave: (name: string | null) => Promise<boolean>;
  /** Once the switch can no longer fail: restore the new project's chats (null = closed). */
  onSwitched: (projectPath: string | null) => Promise<void>;
}

/**
 * How `openProject` ended. Callers that care are rare — the launch-argument
 * path in App.tsx closes its fresh window on `"focused-existing"`, the way
 * `code <folder>` hands off to the window that already has the folder.
 */
export type OpenProjectOutcome = "opened" | "cancelled" | "focused-existing";

/**
 * The advisory multi-instance guard: claim the workspace, and when a live
 * sibling process already holds it, resolve it the VS Code way — bring that
 * window forward and back out of this open. Only when the holder cannot be
 * reached (a crashed instance's recycled PID, a pre-focus-channel lock, a
 * lock from another machine) does it fall back to asking the author. Lock
 * machinery that *fails* counts as claimed (see lib/instance): the guard is a
 * courtesy, the project opening is the point.
 */
async function claimWorkspace(target: string): Promise<"claimed" | "focused-existing" | "declined"> {
  const lock = await acquireProjectLock(target);
  if (lock.status !== "held") return "claimed";
  if (await focusExistingInstance(target)) return "focused-existing";
  // Lazy, like agentStore's import above: the dialog plugin and i18n are only
  // needed on this rare path, and vitest's store tests never reach it.
  const [{ ask }, { default: i18n }] = await Promise.all([
    import("@tauri-apps/plugin-dialog"),
    import("../i18n"),
  ]);
  const proceed = await ask(
    i18n.t("project.lockHeldBody", { name: baseName(target) || target, pid: lock.pid }),
    {
      title: i18n.t("project.lockHeldTitle"),
      kind: "warning",
      okLabel: i18n.t("project.lockOpenAnyway"),
      cancelLabel: i18n.t("project.lockCancel"),
    },
  );
  if (!proceed) return "declined";
  await acquireProjectLock(target, true);
  return "claimed";
}

/** Reset the in-memory editor + lore state so stale content can't leak across projects. */
function resetDocuments(): void {
  useEditorStore.setState({ content: "", filePath: null, headings: [], isDirty: false, saveTimer: null });
  useLoreStore.setState({ index: {}, selectedEntity: null, selectedFile: null, fileContent: "", isDirty: false, saveTimer: null });
}

/** `path` as the file tree spells it (case can differ on a case-insensitive disk). */
function treeSpelling(nodes: FileNode[], path: string): string {
  for (const n of nodes) {
    if (isSamePath(n.path, path)) return n.path;
    if (n.children && isStrictDescendant(n.path, path)) return treeSpelling(n.children, path);
  }
  return path;
}

/** The workspace with no project open: the novel pack, alone. */
const DEFAULT_WORKSPACE = resolveWorkspace([NOVEL_PROFILE]);

interface ProjectState {
  projectPath: string | null;
  /**
   * The merged view of every enabled pack plus the project's user-defined
   * categories. Mirrors the `lib/profile/active` singleton, which is what
   * non-React code reads; this copy exists so components re-render when the
   * selection changes. **This store is the only writer of both**: keeping
   * them in sync anywhere else would let the UI and the prompt disagree about
   * which packs are in force.
   */
  reloadCategoryDefinitions: (projectPath: string) => Promise<void>;
  workspace: ResolvedWorkspace;
  /**
   * The hand-written packs the project's profile.json carries (usually none).
   * Held so `setPacks` can resolve their ids and `saveProfileFile` can write
   * them back — dropping them on save would delete the author's own pack.
   */
  customPacks: WorkspaceProfile[];
  /**
   * The project's user-defined knowledge-base categories, as stored in
   * profile.json. The merged view (`workspace.categories`) already contains
   * them; this is the editable source list `setCustomCategories` works from.
   */
  customCategories: ProfileCategory[];
  /** Project additions to pack/app categories; retained while their category is unavailable. */
  categoryExtensions: CategoryExtensions;
  /** Replace only author-owned facet slots, never built-in or image slots. */
  setCategorySlots: (categoryId: string, slots: FacetSlot[]) => Promise<void>;
  /**
   * The project's declared knowledge-base **collections**, in profile.json
   * order (see lib/lore/collections).
   *
   * Declaration only. What is actually filed where lives on the entries, so
   * `collectionViews(loreIndex, collections)` is the merged view every surface
   * renders — this list contributes the order and the ones that are still
   * empty. Same split as `customCategories` vs `workspace.categories`.
   */
  collections: string[];
  activeFilePath: string | null;
  fileTree: FileNode[];
  /**
   * The project the current `fileTree` was listed for — null until the first
   * listing lands. An empty tree is then a real empty workspace, not "not
   * listed yet" (the library's empty state needs the difference).
   */
  treeFor: string | null;
  /**
   * Which sidebar folders the author has explicitly opened or closed, keyed by
   * path. Lives here rather than in FileTree's nodes because the sidebar's tab
   * transition remounts the tree — local state would collapse every folder on
   * each visit to another tab. Absent key = the node's default (see FileTree).
   */
  expandedDirs: Record<string, boolean>;
  /**
   * The entries the author cut or copied from the sidebar, waiting for a
   * paste. Lives here for the same reason `expandedDirs` does — the sidebar's
   * tab transition remounts the tree, and a clipboard that emptied itself
   * whenever the author looked at the lore tab would be worse than not having
   * one. A **list**, because the sidebar selection is one: a clipboard that
   * held a single entry would quietly drop the rest of a multi-selection cut.
   */
  clipboard: { entries: { path: string; isDir: boolean }[]; mode: TransferMode } | null;
  isLoading: boolean;

  /** Call through `stores/projectLifecycle.ts`, which supplies the chat side's hooks. */
  openProject: (path: string | undefined, hooks: ProjectSwitchHooks) => Promise<OpenProjectOutcome>;
  /** Call through `stores/projectLifecycle.ts`, which supplies the chat side's hooks. */
  closeProject: (hooks: ProjectSwitchHooks) => Promise<void>;
  refreshFileTree: () => Promise<void>;
  /**
   * Change the open project's pack selection: persist it, scaffold any new
   * category folders, and rescan. Non-destructive — a disabled pack's folders
   * and the entities in them stay on disk, so re-enabling it restores them
   * (they are simply not scanned while the pack is disabled). Ids resolve
   * against the project's custom packs first, then the built-ins.
   */
  setPacks: (enabledIds: string[]) => Promise<void>;
  /**
   * Replace the project's user-defined knowledge-base categories: persist,
   * scaffold new folders, rescan. Same non-destructive contract as `setPacks`
   * — removing a category only hides its directory, never deletes it.
   */
  setCustomCategories: (categories: ProfileCategory[]) => Promise<void>;
  /**
   * Replace the project's declared collections: persist to profile.json and,
   * when a collection was renamed or removed, rewrite the membership of every
   * entry that carried it.
   *
   * Rewriting membership is the price of the id being the name itself, which
   * is what keeps `collections: ["小说A"]` readable in the frontmatter the
   * author edits by hand (see lib/lore/collections). Removing a collection
   * **never deletes an entry** — it only unfiles it.
   */
  setCollections: (next: string[]) => Promise<void>;
  /**
   * File entries into / out of collections. Any name that is not declared yet is
   * declared first, so 「新建集合并归入」 is one action rather than two the author
   * has to remember to do in order.
   *
   * 这三条都交回**真的改过的条目地址**：索引已经按它精确刷新过了，而 agent 那一侧
   * 还要拿同一份名单回灌一次运行快照（见 `agent/organizeTools`）。
   */
  fileIntoCollections: (
    entities: readonly LoreEntity[],
    add: readonly string[],
    remove: readonly string[],
  ) => Promise<LoreEntityAddress[]>;
  /** Rename a collection: the declaration and every member entry's frontmatter. */
  renameCollection: (from: string, to: string) => Promise<LoreEntityAddress[]>;
  /**
   * Delete a collection: drop the declaration and unfile every member.
   * **No entry is ever deleted** — they become 未归集 (or keep their other
   * collections, since membership is a list).
   */
  deleteCollection: (name: string) => Promise<LoreEntityAddress[]>;

  /**
   * Create a file (or folder) under `parentDir` and return its absolute path.
   * Bare filenames get `.md`. Refuses to overwrite an existing entry.
   */
  createEntry: (
    parentDir: string,
    name: string,
    type: "file" | "folder",
    content?: string,
  ) => Promise<string>;
  /**
   * Move or rename a file/folder, keeping the open document pointed at it and
   * the book spine (order, 在写, library members) pointed at its new path.
   */
  moveEntry: (from: string, to: string) => Promise<void>;
  /**
   * Bumped whenever `.ai-writer/outline.json` was rewritten — by `moveEntry`,
   * the AI panel's 加入文库, or a library-view save. The library view and the
   * AI panel reload the spine on change (the library skips its own stale reads).
   */
  spineRev: number;
  /** `outline.json` was rewritten — whoever shows the library, reload it. */
  spineChanged: () => void;
  relinkAssets: (groupPath: string, docPath: string) => Promise<void>;
  /**
   * Copy a file/folder into `destDir` and return the new path. Unlike a move,
   * a name collision is not an error — the copy is numbered (`稿 (1).md`), so
   * duplicating an entry into its own folder works. `newName` names the copy
   * (default: the source's name); a copied document's illustration folder is
   * duplicated alongside it, links rewritten, so the copy owns its pictures.
   */
  copyEntry: (from: string, destDir: string, isDir: boolean, newName?: string) => Promise<string>;
  /**
   * Delete a file or folder. With `backup`, the entry is snapshotted into
   * `.ai-writer/backups/` first; returns the backup path, or null when none
   * was taken. Callers that offer no undo of their own should pass it.
   */
  deleteEntry: (
    path: string,
    isDir: boolean,
    opts?: { backup?: boolean },
  ) => Promise<string | null>;

  setActiveFilePath: (path: string | null) => void;
  setClipboard: (
    entry: { entries: { path: string; isDir: boolean }[]; mode: TransferMode } | null,
  ) => void;
  setDirExpanded: (path: string, open: boolean) => void;
  /**
   * Close every folder in the tree — the sidebar's 「全部折叠」.
   *
   * One `set`, not a loop over `setDirExpanded`: each of those builds a fresh
   * `expandedDirs`, and FileTree subscribes to the whole object, so N folders
   * would be N re-renders of the entire tree. Why it has to write an explicit
   * `false` for each folder rather than clear the table is in `collapseAllMap`.
   */
  collapseAllDirs: () => void;
  /** Open every folder — the same button once everything is already closed. */
  expandAllDirs: () => void;
  /**
   * Restore a whole expansion map, for the 折叠 confirmation bar's 撤销. Takes
   * the snapshot wholesale rather than diffing: what the author wants back is
   * the tree they were looking at, and a key that has since been touched by
   * hand is part of that picture too.
   */
  setExpandedDirs: (dirs: Record<string, boolean>) => void;
  /**
   * 定位一个文档（「定位当前文档」，也是树外打开即定位）：一次 `set` 展开它的祖先
   * 链，并留一条请求让树把那一行滚进视野、选中。展开在这里做而滚动在树里做，是因为
   * 展开改的是 store 的状态，树卸载着（侧栏在别的标签页）也该生效；滚动要 DOM，
   * 只有树能做——它挂回来时按 `seq` 兑现卸载期间到达的那条。
   */
  revealPath: (path: string) => void;
  /** 最近一次 `revealPath`；`seq` 单调递增，树按它判断「这条我处理过没有」。 */
  revealRequest: { path: string; seq: number } | null;
  /**
   * 打开的图片的原始像素尺寸——顶栏在图片这一类里唯一有的读数（设计稿 01e 屏
   * 1d-3）。由 `ImagePreview` 在 `img.onload` 时报上来：它手里已经有解好的那张
   * 图，顶栏自己再解一次等于把一张 12MB 的图读两遍。
   *
   * 带着 `path` 一起存，读的一方比对当前文件后再显示——和 `WritingFocus` 防的是
   * 同一件事：一张图的尺寸绝不能挂在另一张图的名字下面。
   */
  imageSize: { path: string; width: number; height: number } | null;
  setImageSize: (size: { path: string; width: number; height: number } | null) => void;
}

/**
 * 交给 agent 运行的**重整能力**（`ToolContext.organize`）。
 *
 * 方法体只是转交给下面那四条 store 动作——UI 走的也是它们。agent 层不能反向 import
 * store，所以由调用方在这里注入，和 `resolveSubAgent` 同一种做法。
 *
 * `collections` 写成 getter 而不是一个数组快照：`ToolContext` 是一次运行的快照，
 * 模型刚用 manage_collection 建的集合，下一句 file_lore_entries 就要能查到它存在。
 * 存成数组的话那次查询会说「没有这个集合」，而错误信息还会理直气壮地把刚建好的
 * 那个漏在列表外。
 */
export function loreOrganizer(): LoreOrganizer {
  const st = () => useProjectStore.getState();
  return {
    get collections() {
      return st().collections;
    },
    createCollection: async (name) => {
      await st().setCollections([...st().collections, name]);
    },
    renameCollection: (from, to) => st().renameCollection(from, to),
    deleteCollection: (name) => st().deleteCollection(name),
    file: async (dirPaths, add, remove) => {
      const index = useLoreStore.getState().index;
      const byDir = new Map<string, LoreEntity>();
      for (const list of Object.values(index)) for (const e of list ?? []) byDir.set(e.dirPath, e);
      const entities = dirPaths
        .map((d) => byDir.get(d))
        .filter((e): e is LoreEntity => !!e);
      return st().fileIntoCollections(entities, add, remove);
    },
    createCategory: async (label) => {
      // 和知识库墙的「新建分类」同一条路：作者给标签，文件夹 id 推导出来，
      // 于是这个工具永远不必向模型解释文件夹名的规则。
      const id = suggestCategoryId(label, loreCategoryIds());
      await st().setCustomCategories([
        ...st().customCategories,
        { id, labelZh: label, labelEn: label },
      ]);
      return id;
    },
    get userCategories() {
      return st().customCategories.map((c) => c.id);
    },
    // 和设置 → 工作区的改名同一条路（WorkspacePane.handleRename）：只换标签，
    // `id` 原样留着。id 就是文件夹名，所以磁盘上什么都没动。
    renameCategory: async (id, label) => {
      await st().setCustomCategories(
        st().customCategories.map((c) => (c.id === id ? { ...c, labelZh: label, labelEn: label } : c)),
      );
    },
    // 同墙上分类右键的「删除」：摘掉声明，文件夹留在原地。工具那一侧已经先确认
    // 过它是空的，所以这里不会有条目退化成孤儿。
    deleteCategory: async (id) => {
      await st().setCustomCategories(st().customCategories.filter((c) => c.id !== id));
    },
  };
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  projectPath: null,
  reloadCategoryDefinitions: async (projectPath) => {
    const selection = await loadProfileFile(projectPath);
    if (get().projectPath !== projectPath || !selection) return;
    const workspace = resolveWorkspace(selection.enabled, selection.customCategories, selection.categoryExtensions);
    setActiveWorkspace(workspace);
    set({ workspace, customCategories: selection.customCategories, categoryExtensions: selection.categoryExtensions ?? {}, customPacks: selection.customPacks, collections: selection.collections });
  },
  workspace: DEFAULT_WORKSPACE,
  customPacks: [],
  customCategories: [],
  categoryExtensions: {},
  collections: [],
  activeFilePath: null,
  fileTree: [],
  treeFor: null,
  spineRev: 0,
  spineChanged: () => set((s) => ({ spineRev: s.spineRev + 1 })),
  expandedDirs: {},
  revealRequest: null,
  clipboard: null,
  isLoading: false,

  openProject: async (path, hooks) => {
    // `path` is passed when reopening from the recent-projects list; otherwise prompt.
    const target = typeof path === "string"
      ? (requiresFileAuthorization() ? await authorizeProjectRoot(path) : path)
      : await (requiresFileAuthorization() ? chooseAuthorizedProjectFolder() : openProjectFolder());
    if (!target) return "cancelled";

    // Conversations generating, queued or waiting in the project being left
    // would be stopped by the switch. Single-conversation days never asked —
    // the author could see the one run; with several on background tabs they
    // may not remember, so ask once, listing them (设计稿 02b 屏 1j). Idle
    // everywhere resolves true without a dialog.
    if (!isSamePath(get().projectPath, target)) {
      const leave = await hooks.confirmLeave(baseName(target) || target);
      if (!leave) return "cancelled";
    }

    // Persist unsaved edits from the currently open project before switching away.
    await flushDirtyDocuments();

    set({ isLoading: true });
    // Whether this open claims a workspace it didn't already hold — reopening
    // the current project must neither re-warn nor release its own lock.
    const previous = get().projectPath;
    const freshClaim = !previous || !isSamePath(previous, target);
    try {
      // Store paths were authorized/resolved before the switch. Direct builds
      // retain marker registration here and their existing error behavior.
      if (typeof path === "string" && !requiresFileAuthorization()) await registerProjectRoot(target);
      // The multi-instance guard, after registration (the lock commands are
      // scope-checked) and before anything is torn down: a handed-off or
      // declined open leaves the previous project exactly as it was.
      if (freshClaim) {
        const claim = await claimWorkspace(target);
        if (claim === "focused-existing") return "focused-existing";
        if (claim === "declined") return "cancelled";
      }
      // Resolve the pack selection before the scaffold, which creates the
      // folders it names — but don't *activate* it until the open can no
      // longer fail. Activating early would leave the still-open previous
      // project reading the failed project's categories.
      const selection = await loadProfileFile(target);
      const workspace = selection
        ? resolveWorkspace(selection.enabled, selection.customCategories, selection.categoryExtensions)
        : DEFAULT_WORKSPACE;
      if (workspace.issues.length > 0) {
        console.warn(`[profile] ${target} merge problems:\n  - ${workspace.issues.join("\n  - ")}`);
      }
      await scaffoldProject(target, workspace.categories.map((c) => c.id));
      resetDb();
      resetDocuments();
      await getDb(target);
      setActiveWorkspace(workspace);
      set({ projectPath: target, workspace, customPacks: selection?.customPacks ?? [], customCategories: selection?.customCategories ?? [], categoryExtensions: selection?.categoryExtensions ?? {}, collections: selection?.collections ?? [], activeFilePath: null, fileTree: [], treeFor: null, expandedDirs: {}, clipboard: null });
      useEditorStore.getState().setDocCounts(0, 0);
      await get().refreshFileTree();
      await useLoreStore.getState().scanProject(target);
      const app = useAppStore.getState();
      app.addRecentProject(target);
      if (requiresFileAuthorization() && typeof path === "string" && !isSamePath(path, target)) {
        // Transfer the pin only after a successful open; a cancelled/failed
        // authorization keeps the original history and all user files intact.
        if (app.pinnedProjects.some((p) => isSamePath(p, path))) app.pinProject(target);
        app.removeRecentProject(path);
      }
      // Only now that the switch cannot fail: hand the previous workspace's
      // lock back, so a sibling instance opening it warns no longer.
      if (previous && freshClaim) void releaseProjectLock(previous);
      // Chat sessions are project-scoped: drop the previous project's from
      // view and restore this one's newest.
      await hooks.onSwitched(target);
      useComposerStore.getState().resetAll();
      return "opened";
    } catch (err) {
      // The claim on a project that failed to open would otherwise linger
      // until exit, warning a sibling about a window that isn't there.
      // Harmless if never acquired — release only removes our own lock. The
      // projectPath check covers a throw from the post-switch steps above:
      // by then the project *is* open here, and its claim must stand.
      if (freshClaim && !isSamePath(get().projectPath, target)) void releaseProjectLock(target);
      // A recent path that no longer opens (moved/deleted) should drop out of the list.
      if (typeof path === "string" && !requiresFileAuthorization()) useAppStore.getState().removeRecentProject(path);
      throw err;
    } finally {
      set({ isLoading: false });
    }
  },

  closeProject: async (hooks) => {
    const closing = get().projectPath;
    // Same question as openProject's, for the same reason.
    if (!(await hooks.confirmLeave(null))) return;
    await flushDirtyDocuments();
    resetDocuments();
    await hooks.onSwitched(null);
    useComposerStore.getState().resetAll();
    resetDb();
    // Back to the default workspace: with no project open, anything that reads
    // the active workspace must not still see the closed project's categories.
    resetActiveWorkspace();
    set({ projectPath: null, workspace: DEFAULT_WORKSPACE, customPacks: [], customCategories: [], categoryExtensions: {}, collections: [], activeFilePath: null, fileTree: [], treeFor: null, expandedDirs: {}, clipboard: null });
    useEditorStore.getState().setDocCounts(0, 0);
    if (closing) void releaseProjectLock(closing);
  },

  setPacks: async (enabledIds) => {
    const { projectPath, workspace, customPacks, customCategories } = get();
    if (!projectPath) throw new Error("Open a project before changing its packs.");

    // A project's own pack beats the built-in of the same id — the same
    // "file overrides built-in" contract profile.json has always had.
    const resolvePack = (id: string): WorkspaceProfile => {
      const pack = customPacks.find((p) => p.id === id) ?? builtinProfile(id);
      if (!pack) throw new Error(`Unknown pack "${id}".`); // UI passes known ids; loud beats silent
      return pack;
    };
    const enabled: WorkspaceProfile[] = [];
    for (const id of enabledIds) {
      if (enabled.some((p) => p.id === id)) continue;
      enabled.push(resolvePack(id));
    }

    const next = resolveWorkspace(enabled, customCategories, get().categoryExtensions);
    if (next.issues.length > 0) {
      console.warn(`[profile] merge problems:\n  - ${next.issues.join("\n  - ")}`);
    }
    // Same selection in the same order — nothing to do (the "clicked the
    // current card" case, like the old same-profile check).
    if (
      next.enabled.length === workspace.enabled.length &&
      next.enabled.every((p, i) => p.id === workspace.enabled[i].id)
    ) {
      return;
    }

    // Persist first: if writing profile.json fails, nothing else has moved and
    // the next open still resolves the previous selection.
    await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions, enabled: next.enabled, customPacks, customCategories, collections: get().collections, issues: [] });
    setActiveWorkspace(next);
    set({ workspace: next });
    await scaffoldProject(projectPath, next.categories.map((c) => c.id));
    await get().refreshFileTree();
    // The lore index is keyed by category, so it is entirely stale now.
    await useLoreStore.getState().scanProject(projectPath);
  },

  setCategorySlots: async (categoryId, slots) => {
    const { projectPath, workspace, customCategories, categoryExtensions, customPacks, collections } = get();
    if (!projectPath) throw new Error("Open a project before changing slots.");
    const key = categoryId.toLowerCase();
    const category = workspace.categories.find((c) => c.id.toLowerCase() === key);
    if (!category) throw new Error("This category is no longer available.");
    const issues: string[] = [];
    const cleaned = parseFacetSlots(slots, issues);
    if (issues.length) throw new Error(issues.join("\n"));
    const own = customCategories.find((c) => c.id.toLowerCase() === key);
    const inherited = resolveWorkspace(workspace.enabled).categories.find((c) => c.id.toLowerCase() === key)?.slots ?? [];
    if (cleaned.some((slot) => inherited.some((base) => base.id.toLowerCase() === slot.id.toLowerCase()))) {
      throw new Error("A custom slot cannot replace a built-in slot.");
    }
    if (own) {
      await get().setCustomCategories(customCategories.map((c) => {
        if (c !== own) return c;
        const { slots: _previous, ...rest } = c;
        return cleaned.length ? { ...rest, slots: cleaned } : rest;
      }));
      return;
    }
    const nextExtensions = { ...categoryExtensions };
    if (cleaned.length) Object.defineProperty(nextExtensions, key, { value: { slots: cleaned }, enumerable: true, configurable: true, writable: true });
    else delete nextExtensions[key];
    if (JSON.stringify(nextExtensions) === JSON.stringify(categoryExtensions)) return;
    await saveProfileFile(projectPath, { enabled: workspace.enabled, customPacks, customCategories, collections, categoryExtensions: nextExtensions, issues: [] });
    const next = resolveWorkspace(workspace.enabled, customCategories, nextExtensions);
    setActiveWorkspace(next);
    set({ categoryExtensions: nextExtensions, workspace: next });
  },

  setCustomCategories: async (categories) => {
    const { projectPath, workspace, customPacks, customCategories } = get();
    if (!projectPath) throw new Error("Open a project before changing its categories.");

    // Run the list through the same validator profile.json goes through, so a
    // bad id from the UI fails here rather than surviving until the next open.
    const issues: string[] = [];
    const cleaned = parseCategoryList(categories, issues);
    if (issues.length > 0) {
      throw new Error(`Invalid categories:\n  - ${issues.join("\n  - ")}`);
    }
    if (JSON.stringify(cleaned) === JSON.stringify(customCategories)) return;

    const sameDirectories = cleaned.length === customCategories.length &&
      cleaned.every((c) => customCategories.some((previous) => previous.id === c.id));
    const next = resolveWorkspace(workspace.enabled, cleaned, get().categoryExtensions);
    // Persist first, same contract as setPacks.
    await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions, enabled: workspace.enabled, customPacks, customCategories: cleaned, collections: get().collections, issues: [] });
    setActiveWorkspace(next);
    set({ workspace: next, customCategories: cleaned });
    // A schema/label edit only changes the resolved view. No entity or folder
    // changed, so scanning can only disturb an open draft or fail after saving.
    if (sameDirectories) return;
    await scaffoldProject(projectPath, next.categories.map((c) => c.id));
    await get().refreshFileTree();
    // A removed category hides its entities; an added one may reveal parked
    // ones — either way the index is stale.
    await useLoreStore.getState().scanProject(projectPath);
  },

  setCollections: async (next) => {
    const { projectPath, workspace, customPacks, customCategories, collections } = get();
    if (!projectPath) throw new Error("Open a project before changing its collections.");
    const cleaned = normalizeCollections(next);
    if (cleaned.length === collections.length && cleaned.every((c, i) => c === collections[i])) return;
    // Declaration only — nothing on disk moves. A collection dropped from this
    // list but still named by some entry keeps working; it just stops carrying
    // an author-chosen position (see collectionViews). Unfiling is
    // `deleteCollection`, which is a different intent and says so.
    await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
      enabled: workspace.enabled, customPacks, customCategories, collections: cleaned, issues: [],
    });
    set({ collections: cleaned });
  },

  fileIntoCollections: async (entities, add, remove) => {
    const { projectPath, workspace, customPacks, customCategories, collections } = get();
    if (!projectPath) throw new Error("Open a project before filing entries.");
    if (entities.length === 0 || (add.length === 0 && remove.length === 0)) return [];

    // 先补声明再写条目：声明只贡献顺序与空集合，但少了它，作者刚建的集合会在管理
    // 面板里缺席，而它明明已经有成员了。
    const fresh = add.filter((name) => !collections.some((c) => sameCollection(c, name)));
    if (fresh.length > 0) {
      const next = normalizeCollections([...collections, ...fresh]);
      await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
        enabled: workspace.enabled, customPacks, customCategories, collections: next, issues: [],
      });
      set({ collections: next });
    }

    // 只重读真的改过的那几条：归集改的是 frontmatter 上一个字段，条目全都留在
    // 自己的文件夹里，没有任何东西会出现或消失。全量重扫在几百条目的项目上是上千
    // 次 IPC，而归一次集常常只动一条。
    const touched = await fileEntities(projectPath, entities, add, remove);
    await useLoreStore.getState().refreshEntities(projectPath, touched);
    return touched;
  },

  renameCollection: async (from, to) => {
    const { projectPath, workspace, customPacks, customCategories, collections } = get();
    if (!projectPath) throw new Error("Open a project before changing its collections.");
    const target = to.trim();
    if (!target || sameCollection(from, target)) return [];

    const loreStore = useLoreStore.getState();
    const touched = await refileCollection(projectPath, loreStore.index, from, target);
    const next = renameInList(collections, from, target);
    await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
      enabled: workspace.enabled, customPacks, customCategories, collections: next, issues: [],
    });
    set({ collections: next });
    // 取材范围里含旧名字就跟着改名，其余成员不动——不跟的话围栏会指向一个不再存在
    // 的集合，而那个状态下这一摊 AI 一条设定也看不见，且界面上没有任何地方说得出为什么。
    if (scopeHas(loreStore.scope, from)) {
      loreStore.setScope(projectPath, renameScope(loreStore.scope, from, target));
    }
    // 改名重写的是成员条目的 frontmatter，`refileCollection` 刚把名单交回来——
    // 非成员一个字节都没变，没有理由陪着一起重扫。
    await useLoreStore.getState().refreshEntities(projectPath, touched);
    return touched;
  },

  deleteCollection: async (name) => {
    const { projectPath, workspace, customPacks, customCategories, collections } = get();
    if (!projectPath) throw new Error("Open a project before changing its collections.");

    const loreStore = useLoreStore.getState();
    const touched = await refileCollection(projectPath, loreStore.index, name, null);
    const next = removeFromList(collections, name);
    await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
      enabled: workspace.enabled, customPacks, customCategories, collections: next, issues: [],
    });
    set({ collections: next });
    // 只把被删的这个成员移出范围，其余成员留着——删一摊不该把作者立着的整道围栏放平。
    if (scopeHas(loreStore.scope, name)) {
      loreStore.setScope(projectPath, scopeWithout(loreStore.scope, name));
    }
    // 同 renameCollection：删一摊只摘掉成员条目上的那个字段。
    await useLoreStore.getState().refreshEntities(projectPath, touched);
    return touched;
  },

  refreshFileTree: async () => {
    const { projectPath } = get();
    if (!projectPath) return;
    try {
      const tree = await readDirRecursive(projectPath);
      set({ fileTree: tree, treeFor: projectPath });
    } catch {
      set({ fileTree: [], treeFor: projectPath });
    }
  },

  // ── File mutations ────────────────────────────────────────────────────────
  // Shared by the sidebar's context menu and the agent's approved proposals.
  // The filesystem call is the easy half; the editor bookkeeping around it is
  // what must not be reimplemented per call site (see each action).

  createEntry: async (parentDir, name, type, content = "") => {
    const finalName = type === "folder" ? name.trim() : normalizeChapterFileName(name);
    if (!finalName) throw new Error("A name is required.");
    const path = `${parentDir}/${finalName}`;

    // writeFile truncates, so an unchecked "new chapter" with an existing name
    // silently empties that chapter — unrecoverable, and the reason this guard
    // lives here rather than in either caller.
    if (await fileExists(path)) throw new Error(`"${finalName}" already exists here.`);

    if (type === "folder") await makeDir(path);
    else await writeFile(path, content); // creates parent dirs on the Rust side

    await get().refreshFileTree();
    return path;
  },

  moveEntry: async (from, to) => {
    if (from === to) return;
    // fs::rename silently replaces an existing destination file on Windows.
    if (await fileExists(to)) throw new Error("Something already exists at the destination.");
    // Moving a folder into its own subtree would strand it.
    if (isStrictDescendant(from, to)) throw new Error("Cannot move a folder into itself.");

    const editor = useEditorStore.getState();
    const editorAffected =
      isSamePath(editor.filePath, from) || (!!editor.filePath && isStrictDescendant(from, editor.filePath));
    // Flush first: after the rename the editor still points at the old path,
    // and a pending autosave would recreate the file where it used to be.
    if (editorAffected && editor.isDirty) await editor.saveNow();

    await renamePath(from, to);
    // The illustration folder is named after the document and the links in it
    // are relative, so it has to travel too. Before `activeFilePath` changes:
    // that is what makes the editor reload the file, and it should reload the
    // rewritten text rather than the version pointing at the old folder.
    await moveDocumentAssets(from, to);

    // The spine keys by relPath; without this a rename in the sidebar silently
    // loses the document's place, its 在写 mark and its library membership.
    // Never fails the move — the file is already where the author put it.
    // `from` is taken in the tree's spelling: an agent path may differ in case
    // from the file on a case-insensitive disk, and the spine holds the tree's.
    const { projectPath, fileTree } = get();
    const fromRel = projectPath ? projectRelative(projectPath, treeSpelling(fileTree, from)) : null;
    const toRel = projectPath ? projectRelative(projectPath, to) : null;
    let spineMoved = false;
    if (projectPath && fromRel && toRel) {
      try {
        const isChapter = !(await statPath(to))?.isDir && isChapterFile(baseName(to));
        spineMoved = await moveInSpineOnDisk(projectPath, fromRel, toRel, isChapter);
        if (isChapter) await moveMemory(projectPath, fromRel, toRel);
      } catch (e) {
        console.error("[project] rewriting the book spine after a move failed:", e);
      }
    }

    const { activeFilePath } = get();
    if (isSamePath(activeFilePath, from)) {
      set({ activeFilePath: to });
    } else if (activeFilePath && isStrictDescendant(from, activeFilePath)) {
      set({ activeFilePath: to + activeFilePath.slice(from.length) });
    }
    await get().refreshFileTree();
    // After the refresh, so a view reloading on it sees the moved tree too.
    if (spineMoved) get().spineChanged();
  },

  /**
   * Re-attach a stray `assets/<group>/` to one of the documents beside it —
   * the repair behind the file tree's ⚠ on an orphaned group.
   *
   * Lives here rather than in the component because of the editor: the repair
   * rewrites the document **on disk** while the very same file may be open
   * with unsaved edits, and a pending autosave would put the old links back
   * two seconds later. Flush first, reload after — the same pair `moveEntry`
   * makes, except that here the path does not change, so nothing else would
   * cause the buffer to be re-read.
   */
  relinkAssets: async (groupPath, docPath) => {
    const editor = useEditorStore.getState();
    const open = isSamePath(editor.filePath, docPath);
    if (open && editor.isDirty) await editor.saveNow();
    try {
      await relinkAssetGroup(groupPath, docPath);
    } finally {
      if (open) await editor.loadFile(docPath);
      await get().refreshFileTree();
    }
  },

  copyEntry: async (from, destDir, isDir, newName) => {
    if (isStrictDescendant(from, destDir) || isSamePath(from, destDir)) {
      throw new Error("Cannot copy a folder into itself.");
    }
    // Flush before copying, or the copy captures the last-saved text rather
    // than what is on screen — silently, since nothing else about the copy
    // looks wrong.
    const editor = useEditorStore.getState();
    const editorAffected =
      isSamePath(editor.filePath, from) || (!!editor.filePath && isStrictDescendant(from, editor.filePath));
    if (editorAffected && editor.isDirty) await editor.saveNow();

    const to = await resolveCopyTarget(destDir, newName?.trim() || baseNameOf(from), isDir, fileExists);
    await copyPath(from, to);
    // The copy owns its pictures from the start — sharing the original's
    // asset folder would make deleting the original delete the copy's images.
    if (!isDir) await copyDocumentAssets(from, to);
    await get().refreshFileTree();
    return to;
  },

  deleteEntry: async (path, isDir, opts) => {
    const { projectPath, activeFilePath } = get();
    const affected =
      isSamePath(activeFilePath, path) || (!!activeFilePath && isStrictDescendant(path, activeFilePath));
    if (affected) {
      // Drop editor state *before* removing, or a pending autosave resurrects
      // the file moments after it is deleted.
      const editor = useEditorStore.getState();
      if (editor.saveTimer) clearTimeout(editor.saveTimer);
      useEditorStore.setState({ content: "", filePath: null, headings: [], isDirty: false, saveTimer: null });
      set({ activeFilePath: null });
    }

    let backupPath: string | null = null;
    try {
      if (opts?.backup && projectPath) {
        // Move rather than copy, for folders and files alike: one rename both
        // backs the entry up and removes it, so there is no half-deleted
        // state, and it is byte-exact whatever the entry holds. The old
        // file branch copied through backupFile, whose text-only IPC fails on
        // a picture — and a failed backup must abort the delete, so images
        // would have become undeletable the moment the sidebar started
        // backing up.
        const backupRoot = `${projectPath}/.ai-writer/backups`;
        await makeDir(backupRoot);
        const flat = baseName(path) || "entry";
        backupPath = `${backupRoot}/deleted-${Date.now()}-${flat}`;
        await renamePath(path, backupPath);
        // The document's pictures go beside the backup, so a restore brings
        // back a document whose image links still resolve.
        if (!isDir) await discardDocumentAssets(path, backupPath);
        return backupPath;
      }
      if (isDir) {
        await removeDir(path);
      } else {
        await removeFile(path);
        // Otherwise the document's pictures stay on disk attached to nothing,
        // still visible in the tree.
        await discardDocumentAssets(path, null);
      }
    } finally {
      await get().refreshFileTree();
    }
    return backupPath;
  },

  setActiveFilePath: (path) => set({ activeFilePath: path }),

  setClipboard: (entry) => set({ clipboard: entry }),

  setDirExpanded: (path, open) =>
    set((s) => ({ expandedDirs: { ...s.expandedDirs, [path]: open } })),

  collapseAllDirs: () =>
    set((s) => ({ expandedDirs: { ...s.expandedDirs, ...collapseAllMap(s.fileTree) } })),

  expandAllDirs: () =>
    set((s) => ({ expandedDirs: { ...s.expandedDirs, ...expandAllMap(s.fileTree) } })),

  setExpandedDirs: (dirs) => set({ expandedDirs: dirs }),

  revealPath: (path) =>
    set((s) => {
      const chain = ancestorsOf(s.fileTree, path);
      const closed = chain.filter((dir) => s.expandedDirs[dir] !== true);
      const seq = (s.revealRequest?.seq ?? 0) + 1;
      if (closed.length === 0) return { revealRequest: { path, seq } };
      const next = { ...s.expandedDirs };
      for (const dir of closed) next[dir] = true;
      return { expandedDirs: next, revealRequest: { path, seq } };
    }),
  imageSize: null,
  setImageSize: (size) => set({ imageSize: size }),
}));

/**
 * The document model — app-level and all-on since packs became additive.
 * Kept as a hook (rather than deleting the seam) so components stay wired for
 * a future per-project setting; today it never changes, so it subscribes to
 * nothing.
 */
export function useDocModel(): DocModel {
  return DEFAULT_DOC_MODEL;
}

/**
 * The app vocabulary in the active language — what a component calls a
 * document, a folder of them, the knowledge base. Uniform across projects
 * (知识库/文档/分组/条目); only the language varies. Memoised so consumers can
 * use the object in dependency arrays without re-firing every render.
 */
export function useTerms(): ResolvedTerms {
  const language = useAppStore((s) => s.language);
  return useMemo(() => appTerms(language === "zh-CN"), [language]);
}

/**
 * The project's `@`-pickable files, derived from the tree the sidebar shows.
 *
 * A hook rather than a per-surface scan: the chat composer and the three lore
 * modals all need the same list, and each keeping its own copy is what made a
 * file added after the project opened invisible to `@` (see
 * `projectFilesFromTree`). Recomputed only when the tree object changes —
 * `refreshFileTree` sets a fresh array, so identity is the right trigger.
 */
export function useProjectFiles(): ProjectFile[] {
  const fileTree = useProjectStore((s) => s.fileTree);
  return useMemo(() => projectFilesFromTree(fileTree), [fileTree]);
}

/**
 * The 【…】 label for one prompt block, for UI copy that *mentions* a block
 * (e.g. "【知识库】最多占用…"). App-level neutral wording — pack overrides
 * apply only inside a pack task's own prompt, which UI copy is not.
 */
export function useSectionLabel(id: SectionId): string {
  return DEFAULT_SECTION_LABELS[id];
}

/**
 * The main view to actually render, which is not always the stored one.
 *
 * Two fallbacks live here. The **project gate** (`viewNeedsProject`) is the
 * load-bearing one: the knowledge base and the library are a folder's data, so
 * before one is open there is nothing for either to show and the editor — with
 * its recents list — is the only place to be. It applies to every way a view
 * can be reached, including the ones with no button behind them (a citation
 * click, a step Back into a closed project). The **spine fallback** below it
 * used to matter when a profile could turn the ordered spine off; the doc model
 * is always all-on now, so it is a pass-through that keeps the seam intact.
 *
 * Every consumer must go through here, not `appStore.mainView`: App renders the
 * space panel off the effective view while the top navigation bar (TitleBar)
 * highlights off it, and the two disagreeing shows up as a rendered space whose
 * tab isn't lit. App also writes the effective view back, so a bounced view
 * can't sit in the store waiting for the next folder to open onto it.
 */
export function useMainView(): MainView {
  const mainView = useAppStore((s) => s.mainView);
  const roleplayEnabled = useAppStore((s) => s.roleplayEnabled);
  const projectPath = useProjectStore((s) => s.projectPath);
  if (!projectPath && viewNeedsProject(mainView)) return "editor";
  if (mainView === "roleplay" && !roleplayEnabled) return "editor";
  return mainView;
}
