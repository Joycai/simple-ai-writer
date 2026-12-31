import {
  useState,
  useRef,
  useEffect,
  useMemo,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Scissors, Copy, MoreHorizontal, Crosshair, X, Plus, Search } from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { type ProjectFile } from "../../lib/fs/images";
import { useGoogleSlidesFileWorkflow } from "./GoogleSlidesBars";
import { FOLDER_NOTE_FILE, folderNoteTemplate, isFolderNoteFile } from "../../lib/fs/folderNote";
import { baseNameOf, parentDirOf } from "../../lib/fs/moveCopy";
import { allRows, expandAllMap, flattenVisible, pruneNested, pruneSelection } from "../../lib/fs/selection";
import { orphanedAssetGroups, pictureFolders, relinkCandidates } from "../../lib/fs/rowMeta";
import { insertAtCursor } from "../../lib/editor/format";
import { imageMarkdown } from "../../lib/image/assets";
import { baseName } from "../../lib/import";
import { useImeGuard } from "../../lib/ime";
import { subAgentModel } from "../../lib/agent/subagentModel";
import { mentionToken } from "../../lib/agent/mentionText";
import { useAiStore } from "../../stores/aiStore";
import { relativePathFrom } from "../../lib/paths";
import { comboLabel, matchesCombo } from "../../lib/shortcuts";
import { attachProjectFile, attachedKey } from "../../lib/lore/aiTask";
import { useAppStore } from "../../stores/appStore";
import { chatComposerOf, useComposerStore } from "../../stores/composerStore";
import { useAgentStore } from "../../stores/agentStore";
import { useEditorStore } from "../../stores/editorStore";
import { whenFocusSettles } from "../../stores/openDocument";
import { ownsProject, revealProjectResult } from "../../stores/projectSession";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import type { FileNode } from "../../lib/project";
import { ContextMenu } from "../common/ContextMenu";
import { GroupToolsModal, type GroupToolsTab } from "./GroupToolsModal";
import styles from "./FileTree.module.css";
import { type TransferSource, TreeCtx, CreateInput, TreeNode } from "./treeRows";
import { useTreeDocuments } from "./useTreeDocuments";
import { useTreeNavigation } from "./useTreeNavigation";
import { useTreeTransfers } from "./useTreeTransfers";
import { treeMenus } from "./treeMenus";
import { COMBO_NEW_GROUP, COMBO_NEW_DOC, COMBO_COLLAPSE_ALL, COMBO_REVEAL_DOC } from "./treeShortcuts";

/** How long 「已折叠 N 个分组」 stays before it fades out on its own. */
const NOTICE_MS = 4000;

// ── Footer counters ───────────────────────────────────────────────────────────

function filterTreeNodes(nodes: FileNode[], query: string): FileNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const walk = (list: FileNode[]): FileNode[] => {
    const out: FileNode[] = [];
    for (const node of list) {
      const hit = node.name.toLowerCase().includes(q);
      if (node.is_dir) {
        if (hit) {
          out.push(node);
        } else {
          const kids = node.children ? walk(node.children) : [];
          if (kids.length > 0) out.push({ ...node, children: kids });
        }
      } else if (hit) {
        out.push(node);
      }
    }
    return out;
  };
  return walk(nodes);
}

// ── Context menu ──────────────────────────────────────────────────────────────

interface CtxMenuState { x: number; y: number; node: FileNode | null }

// ── Main FileTree ─────────────────────────────────────────────────────────────

export function FileTree(props: { headerTabs?: ReactNode } = {}) {
  const session = useProjectStore(s => s.projectSession);
  // Pending confirmations, notices and busy flags belong to this open only.
  return <ProjectFileTree key={session} projectSession={session} {...props} />;
}

function ProjectFileTree({ headerTabs, projectSession }: { headerTabs?: ReactNode; projectSession: number }) {
  const { t, i18n } = useTranslation();
  const terms = useTerms();
  const [filterQuery, setFilterQuery] = useState("");
  const fileTree = useProjectStore((s) => s.fileTree);
  const expandedDirs = useProjectStore((s) => s.expandedDirs);
  const projectPath = useProjectStore((s) => s.projectPath);
  const session = { projectPath, projectSession };
  const current = () => ownsProject(session, useProjectStore.getState());
  const revealResult = (path: string) => revealProjectResult(session, useProjectStore.getState, path);
  const refreshFileTree = useProjectStore((s) => s.refreshFileTree);
  const activeFilePath = useProjectStore((s) => s.activeFilePath);
  const setActiveFilePath = useProjectStore((s) => s.setActiveFilePath);
  const revealPath = useProjectStore((s) => s.revealPath);
  const revealRequest = useProjectStore((s) => s.revealRequest);
  const createEntry = useProjectStore((s) => s.createEntry);
  const moveEntry = useProjectStore((s) => s.moveEntry);
  const relinkAssets = useProjectStore((s) => s.relinkAssets);
  const copyEntry = useProjectStore((s) => s.copyEntry);
  const deleteEntry = useProjectStore((s) => s.deleteEntry);
  const clipboard = useProjectStore((s) => s.clipboard);
  const setClipboard = useProjectStore((s) => s.setClipboard);

  const [creatingIn, setCreatingIn] = useState<string | null>(null);
  const [creatingType, setCreatingType] = useState<"file" | "folder">("file");
  const [createError, setCreateError] = useState<string | null>(null);
  const [menu, setMenu] = useState<CtxMenuState | null>(null);
  const [overflowAt, setOverflowAt] = useState<{ x: number; y: number } | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);

  const [transferError, setTransferError] = useState<string | null>(null);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ text: string; undo?: () => void } | null>(null);
  const [deleteAsk, setDeleteAsk] = useState<{ targets: TransferSource[]; afterPath: string; text: string } | null>(null);
  const [relinkAsk, setRelinkAsk] = useState<{ groupPath: string; candidates: FileNode[] } | null>(null);
  const [groupTools, setGroupTools] = useState<{
    volumeRel: string;
    volumeName: string;
    initialTab: GroupToolsTab;
  } | null>(null);
  const { busy, handleImport, handlePreviewHtml, handleOpenExternal, handleConvert,
    handleExportPptx, askTranscribe, importing, handleTranscribe, transcribeAsk,
    setTranscribeAsk } = useTreeDocuments({
    current, session, t, setTransferError, setNotice, projectPath, revealResult,
    refreshFileTree,
  });
  const googleSlides = useGoogleSlidesFileWorkflow({
    onNotice: (text) => setNotice({ text }),
    onError: (text) => setTransferError(text),
  });
  const anyBusy = busy !== null || googleSlides.busyPath !== null;
  // 转写的入口是否可用：Beta 开着且子代理里绑了一个转写模型。Beta 关 = 菜单项不存在；
  // Beta 开但没绑 = 禁用并指路（设计稿 02f 屏 1c ②）。
  const aiModels = useAiStore((st) => st.models);
  const aiProviders = useAiStore((st) => st.providers);
  const modelGroups = useAiStore((st) => st.modelGroups);
  const subAgents = useAiStore((st) => st.subAgents);
  const asrModel = subAgentModel("asr", aiModels, subAgents, aiProviders, modelGroups);

  const treeRef = useRef<HTMLDivElement>(null);
  const filterIme = useImeGuard();

  // Every row of the tree, and the subset currently on screen. The first
  // answers "what does this selected path point at"; the second is what a
  // shift-range walks, since a range must not reach into a collapsed folder.
  const filterActive = filterQuery.trim().length > 0;
  const visibleTree = useMemo(
    () => filterTreeNodes(fileTree, filterQuery),
    [fileTree, filterQuery],
  );
  const everyRow = useMemo(() => allRows(fileTree), [fileTree]);
  const visibleRows = useMemo(
    () => flattenVisible(visibleTree, filterActive ? expandAllMap(visibleTree) : expandedDirs),
    [visibleTree, filterActive, expandedDirs],
  );
  const visiblePaths = useMemo(() => new Set(visibleRows.map((r) => r.path)), [visibleRows]);

  // 分组行右列的篇数, one walk for the whole tree. Each directory row counting
  // its own subtree on every render was O(nodes × depth) per tree render.
  const docCounts = useMemo(() => {
    const counts = new Map<string, number>();
    const walk = (node: FileNode): number => {
      let n = 0;
      for (const child of node.children ?? []) {
        if (child.is_dir) n += walk(child);
        // The folder's own note is labelled 说明 on its row, not counted as a 篇.
        else if (/\.md$/i.test(child.name) && !isFolderNoteFile(child.name)) n++;
      }
      counts.set(node.path, n);
      return n;
    };
    for (const node of fileTree) if (node.is_dir) walk(node);
    return counts;
  }, [fileTree]);

  const orphanAssets = useMemo(() => orphanedAssetGroups(fileTree), [fileTree]);

  // 只装图片的目录，同样一次自底向上的走查（判据在 rowMeta，不散进这里）。
  const pictureDirs = useMemo(() => pictureFolders(fileTree), [fileTree]);

  // A selection outlives the gesture that acted on it — a move rewrites every
  // selected path, a delete removes them — so anything no longer on disk has
  // to drop out before it can widen the *next* gesture.
  useEffect(() => {
    setSelected((prev) => {
      const next = pruneSelection(prev, everyRow);
      return next.size === prev.size ? prev : next;
    });
  }, [everyRow]);

  // Opening a document from anywhere else (command palette, outline, a link,
  // back/forward) reveals it — 树外打开即定位: expand down to it, scroll it into
  // view and move the selection with it, so the sidebar never shows one file
  // open and a different one selected. The tree's own opens write the path to
  // `treeOpenedRef` first and skip this: that row was just clicked, it is on
  // screen already. The ref starts at the mounted value, so switching sidebar
  // tabs does not re-centre the current document.
  const treeOpenedRef = useRef<string | null>(activeFilePath);
  useEffect(() => {
    if (!activeFilePath) return;
    if (treeOpenedRef.current === activeFilePath) return;
    revealPath(activeFilePath);
  }, [activeFilePath, revealPath]);

  // 「已折叠 N 个分组」 says its piece and goes. No layout animation: it is the
  // one thing on screen that must not move the tree it is describing.
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(id);
  }, [notice]);

  /** The selected rows, in tree order, as transfer sources. */
  const selectedSources = (): TransferSource[] =>
    everyRow.filter((r) => selected.has(r.path)).map((r) => ({ path: r.path, isDir: r.isDir }));

  /**
   * Whether 插入到当前位置 has anywhere to insert *into*: a markdown document
   * open in a live editor, which is where the cursor is. EditorArea swaps the
   * CodeEditor out for an image preview or a load notice, and `editorView` is
   * null for exactly those — so it answers the question on its own.
   */
  const openDocPath = useEditorStore((s) => s.filePath);
  const hasLiveEditor = useEditorStore((s) => s.editorView !== null);
  const canInsertIntoDoc = hasLiveEditor && !!openDocPath && /\.md$/i.test(openDocPath);

  const { setAnchor, clearSelection, hasAnyFolder, toggleCollapseAll, revealCurrent, anyOpenDir,
    onRowClick, currentAway } = useTreeNavigation({
    tree: { fileTree, expandedDirs, everyRow, visibleRows, visiblePaths, treeRef },
    focus: { activeFilePath, setActiveFilePath, treeOpenedRef, renamingPath, revealPath,
      revealRequest },
    selection: { selected, setSelected, setNotice, t },
  });

  const { pasteTargetOf, pasteInto, onDragStart, endDrag, onDragOverDir, onDragLeaveDir,
    onDropInDir, draggingPaths, dragOverDir, springPath, onDragOverTree, onDragLeaveTree,
    onDropInTree } = useTreeTransfers({
    selection: { selected, selectedSources, setSelected, setAnchor },
    transfer: { copyEntry, moveEntry, projectPath, clipboard, setClipboard },
    feedback: { setTransferError, t },
  });

  /**
   * 工具栏的「新建」落在**当前选中的分组**（选中的是文档就落在它的分组里，什么都
   * 没选就落在项目根）—— 行上那对 hover 按钮因此不是唯一入口，也不是最快入口，可以
   * 整对删除，右列的篇数于是再也不用给它们让位。
   */
  const createTarget = (): string | null => {
    const one = [...selected][selected.size - 1];
    const row = one ? everyRow.find((r) => r.path === one) : null;
    if (row) return row.isDir ? row.path : parentDirOf(row.path);
    return projectPath;
  };

  const startCreate = (parentPath: string, type: "file" | "folder") => {
    setCreatingIn(parentPath);
    setCreatingType(type);
    setCreateError(null);
  };

  const startCreateHere = (type: "file" | "folder") => {
    const dest = createTarget();
    if (dest) startCreate(dest, type);
  };

  const cancelCreate = () => {
    setCreatingIn(null);
    setCreateError(null);
  };

  const confirmCreate = async (name: string) => {
    if (!creatingIn) return;
    try {
      const path = await createEntry(creatingIn, name, creatingType);
      if (creatingType === "file") setActiveFilePath(path);
      setSelected(new Set([path]));
      setAnchor(path);
      cancelCreate();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    }
  };

  const startRename = (node: FileNode) => {
    setMenu(null);
    setRenamingPath(node.path);
    setRenameError(null);
  };

  const cancelRename = () => {
    setRenamingPath(null);
    setRenameError(null);
  };

  const confirmRename = async (node: FileNode, rawName: string) => {
    const name = rawName.trim();
    if (!name || name === node.name) { cancelRename(); return; }
    try {
      await moveEntry(node.path, `${parentDirOf(node.path)}/${name}`);
      cancelRename();
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * 删除：确认条就地展开在选区最后一行下面，不弹模态（应用惯例）。
   *
   * With `backup` — the sidebar offers no undo of its own, and the agent's
   * deletes have always been snapshotted; the author's own hand deserves at
   * least the safety net the model gets. The confirm copy says the snapshot is
   * restorable, so 确认 is informed rather than a leap.
   */
  const askDelete = (targets: readonly TransferSource[]) => {
    setMenu(null);
    if (targets.length === 0) return;
    // Tree order, so the bar lands under the *last* row it would remove.
    const ordered = everyRow.filter((r) => targets.some((tg) => tg.path === r.path));
    const last = ordered[ordered.length - 1]?.path ?? targets[targets.length - 1].path;
    const dirs = targets.filter((tg) => tg.isDir).length;
    const text = targets.length > 1
      ? t("fileTree.deleteManyAsk", { count: targets.length })
      : t(dirs > 0 ? "fileTree.deleteFolderAsk" : "fileTree.deleteAsk", { name: baseNameOf(targets[0].path) });
    setDeleteAsk({ targets: [...targets], afterPath: last, text });
  };

  const confirmDelete = async () => {
    const targets = deleteAsk?.targets ?? [];
    setDeleteAsk(null);
    for (const target of pruneNested(targets)) {
      try {
        await deleteEntry(target.path, target.isDir, { backup: true });
      } catch (err) {
        console.error("[fileTree] delete failed:", err);
      }
    }
    clearSelection();
  };

  /**
   * 修好一个失配的 `assets/<组>`：把它重新关联到旁边的某一份文档。
   *
   * 候选清单是纯的（`relinkCandidates`），并且**已经把自己有图库的文档滤掉了** ——
   * 合并两个图库需要逐文件处理冲突，还可能覆盖目标文档自己的图，所以那个选择干脆
   * 不提供，而不是提供了再拒绝。
   */
  const askRelink = (node: FileNode) => {
    setMenu(null);
    const candidates = relinkCandidates(fileTree, node.path) as FileNode[];
    if (candidates.length === 0) return;
    setRelinkAsk({ groupPath: node.path, candidates });
  };

  const confirmRelink = async (docPath: string) => {
    const groupPath = relinkAsk?.groupPath;
    setRelinkAsk(null);
    if (!groupPath) return;
    try {
      await relinkAssets(groupPath, docPath);
      setNotice({ text: t("fileTree.relinked", { name: baseNameOf(docPath).replace(/\.md$/i, "") }) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTransferError(`${t("fileTree.relinkFailed")} ${message}`);
    }
  };

  const openMenu = (e: MouseEvent, node: FileNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    // Right-clicking outside the selection retargets it, the way every file
    // manager does — otherwise 删除 5 项 could appear over a row that is not
    // one of the five.
    if (node && !selected.has(node.path)) {
      setSelected(new Set([node.path]));
      setAnchor(node.path);
    }
    setMenu({ x: e.clientX, y: e.clientY, node });
  };

  /**
   * Link a picture from the tree into the open document at the cursor.
   *
   * A **relative link to where the file already is** — it is inside the project
   * the author picked it from, so copying it would put a second one beside the
   * first and leave them to notice the duplicate later. (The editor's own
   * 插入图片… does copy, because there the file comes from outside the project
   * and a link to it would break the moment the folder moves machines.)
   */
  const insertImageIntoDoc = (node: FileNode) => {
    setMenu(null);
    const { filePath, editorView } = useEditorStore.getState();
    if (!editorView || !filePath) return;
    const rel = relativePathFrom(parentDirOf(filePath), node.path);
    // Alt text stands in for the picture wherever it can't be shown — a
    // text-only model reading the document, the exported HTML. The filename is
    // the only description available here.
    insertAtCursor(editorView, imageMarkdown(rel, node.name.replace(/\.[^.]+$/, "")));
  };

  /**
   * 发送到助手：把这份文件作为 `@` 引用挂进对话助手的输入框，并打开抽屉。
   *
   * 与 `@` 选择器同一条构造路（attachProjectFile）、同一份去重键——从树上送
   * 过去和在输入框里 @ 出来，得到的是同一种附件，也照 `@` 的约定在草稿里落
   * 一个 `@[名字]`。
   */
  const sendToAssistant = async (file: ProjectFile) => {
    setMenu(null);
    const outcome = await attachProjectFile(file);
    if (!outcome.ok) {
      setTransferError(
        outcome.reason === "too-large"
          ? t("ai.chat.imageTooLarge", { name: file.name, size: outcome.sizeMb, max: outcome.maxMb })
          : t("ai.chat.refUnreadable", { name: file.name }),
      );
      return;
    }
    // Into the conversation on screen — the one the author will look at next.
    const chatKey = useAgentStore.getState().activeChatKey;
    const composer = useComposerStore.getState();
    const chatRefs = chatComposerOf(composer, chatKey).refs;
    if (!chatRefs.some((r) => attachedKey(r) === attachedKey(outcome.item))) {
      composer.setChatRefs(chatKey, (prev) => [...prev, outcome.item]);
      composer.setChatDraft(chatKey, (prev) => {
        const sep = prev && !/\s$/.test(prev) ? " " : "";
        return `${prev}${sep}${mentionToken(file.name)} `;
      });
    }
    // 已经挂着同一份时只打开抽屉——重复的 chip 和重复的 @ 都是噪声。
    useAppStore.getState().setShowAiDrawer(true, "chat");
  };

  /**
   * 目录说明（docs/feature/lore/folder-note-plan.md §5.1）：目录里没有 index.md 就
   * 先写入模板并在编辑器里打开，然后把填写提示词**作为一条消息发出去**——菜单项
   * 的名字就是「交给助手」，作者点它就是在下这条指令，再让他按一次回车是把一次
   * 点击拆成两次。写入本身仍走 rewrite_document 的批准卡，作者照样要点一次头。
   */
  const askFolderNote = async (node: FileNode, exists: boolean) => {
    setMenu(null);
    const path = `${node.path}/${FOLDER_NOTE_FILE}`;
    if (!exists) {
      try {
        await createEntry(node.path, FOLDER_NOTE_FILE, "file", folderNoteTemplate(node.name, i18n.language === "zh-CN"));
      } catch (e) {
        setTransferError(`${t("fileTree.folderNoteFailed", { name: node.name })} ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    treeOpenedRef.current = path;
    setActiveFilePath(path);
    useAppStore.getState().setShowAiDrawer(true, "chat");
    // The turn's focus is whatever the editor holds when it is sent — wait for
    // the note itself to be loaded, or the assistant rewrites the chapter that
    // was open before the click (stores/openDocument.whenFocusSettles).
    if (!(await whenFocusSettles(path))) {
      setTransferError(t("ai.errors.focusNotReady"));
      return;
    }
    void useAgentStore.getState().sendChat(t("fileTree.folderNotePrompt", { name: node.name, path: node.path }));
  };

  /**
   * 在系统文件浏览器里显示。失败和「用默认应用打开」同一个横幅：路径刚被外面删掉、
   * 文件管理器起不来——右键点了却什么都没发生，作者分不清是哪一种。
   */
  const reveal = (path: string) => {
    revealItemInDir(path).catch((err) => {
      console.error("[fileTree] reveal failed:", err);
      setTransferError(`${t("fileTree.revealFailed", { name: baseName(path) })} ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const copyPath = (path: string) => {
    void navigator.clipboard?.writeText(path).catch(() => { /* best-effort */ });
  };

  // ── Menus ───────────────────────────────────────────────────────────────────

  const { buildMenuItems, overflowItems } = treeMenus({
    labels: { t, terms },
    move: { clipboard, pasteTargetOf, pasteInto, selected, selectedSources, setClipboard },
    locations: { fileTree, projectPath, refreshFileTree, reveal, treeOpenedRef, setActiveFilePath,
      activeFilePath },
    navigation: { hasAnyFolder, toggleCollapseAll, revealCurrent, anyOpenDir },
    editing: { startCreate, askFolderNote, setGroupTools, askDelete, orphanAssets, askRelink,
      startRename, copyPath, startCreateHere, createTarget },
    documents: { handleImport, handlePreviewHtml, handleOpenExternal, anyBusy, handleConvert, busy,
      handleExportPptx, asrModel, askTranscribe, importing },
    tools: { googleSlides, sendToAssistant, canInsertIntoDoc, insertImageIntoDoc },
  });

  // ── Keyboard (scoped to the tree, which takes focus on click) ────────────────

  const onTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // 树的键位只属于树本身：从任何输入框冒上来的键（改名、新建、弹层里的字段）
    // 一律不接——⌫ 在这里是「删除选中项」，输入法删拼音时也会按它。
    const origin = e.target as HTMLElement;
    if (origin.tagName === "INPUT" || origin.tagName === "TEXTAREA" || origin.isContentEditable) return;
    const native = e.nativeEvent;
    const targets = selectedSources();
    if (matchesCombo(native, COMBO_NEW_GROUP)) {
      e.preventDefault();
      startCreateHere("folder");
    } else if (matchesCombo(native, COMBO_NEW_DOC)) {
      e.preventDefault();
      startCreateHere("file");
    } else if (matchesCombo(native, { mod: true, key: "x" }) && targets.length > 0) {
      e.preventDefault();
      setClipboard({ entries: targets, mode: "move" });
    } else if (matchesCombo(native, { mod: true, key: "c" }) && targets.length > 0) {
      e.preventDefault();
      setClipboard({ entries: targets, mode: "copy" });
    } else if (matchesCombo(native, { mod: true, key: "v" }) && clipboard) {
      e.preventDefault();
      // 落点与工具栏的「新建」同一条规则：选中的分组，否则选中文档所在的分组，
      // 什么都没选就是项目根。
      void pasteInto(createTarget());
    } else if ((e.key === "Backspace" || e.key === "Delete") && targets.length > 0) {
      e.preventDefault();
      askDelete(targets);
    } else if (e.key === "Enter" && selected.size === 1) {
      const one = [...selected][0];
      const row = everyRow.find((r) => r.path === one);
      if (!row) return;
      e.preventDefault();
      startRename({ path: row.path, is_dir: row.isDir, name: baseNameOf(row.path) });
    } else if (e.key === "Escape") {
      // 剪贴板与折叠提示都在这里退场，和「点一下别处」是同一件事。
      if (clipboard) setClipboard(null);
      setNotice(null);
    }
  };

  // 全部折叠 / 定位当前文档 —— 面板自己的两条绑定，只在「文件」标签页挂着的时候
  // 生效（这个组件只在那时渲染）。注册在窗口上而不是树上：作者的手可能在正文里。
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (matchesCombo(e, COMBO_COLLAPSE_ALL)) {
        if (!hasAnyFolder) return;
        e.preventDefault();
        toggleCollapseAll();
      } else if (matchesCombo(e, COMBO_REVEAL_DOC)) {
        if (!activeFilePath) return;
        e.preventDefault();
        revealCurrent();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const creatingAtRoot = !!projectPath && creatingIn === projectPath;

  const cutPaths = useMemo<ReadonlySet<string>>(
    () =>
      clipboard?.mode === "move"
        ? new Set(clipboard.entries.map((entry) => entry.path))
        : new Set<string>(),
    [clipboard],
  );

  // The handlers above close over fresh state each render, so putting them in
  // the context directly would give it a new identity every render — and a new
  // context value re-renders every row, memo or not. The context instead
  // carries stable forwarders that read the current handlers through a ref
  // (updated in an effect; events only ever fire after effects have run).
  const handlers = {
    onRowClick, cancelCreate, confirmCreate, confirmRename,
    cancelRename, openMenu, onDragStart, onDragEnd: endDrag,
    onDragOverDir, onDragLeaveDir, onDropInDir, confirmDelete,
    cancelDelete: () => setDeleteAsk(null),
    confirmRelink, cancelRelink: () => setRelinkAsk(null),
    confirmTranscribe: (diarization: boolean) => void handleTranscribe(diarization),
    cancelTranscribe: () => { transcribeAsk?.approval.cancel(); setTranscribeAsk(null); },
    onGoogleSlidesClose: () => googleSlides.setAsk(null),
    onGoogleSlidesUpload: (path: string) => void googleSlides.confirmUploadAndOpen(path),
    onGoogleSlidesRetryOpen: (path: string, editUrl: string) =>
      void googleSlides.openEditUrlInBrowser(path, editUrl),
    onGoogleSlidesPull: (
      path: string,
      binding: import("../../lib/googleSlides").SlideBinding,
      mode: "copy" | "replace",
      expectedSha256?: string,
    ) => void googleSlides.confirmPull(path, binding, mode, expectedSha256),
    onGoogleSlidesReupload: (path: string, relPath: string) =>
      void googleSlides.reuploadNew(path, relPath),
    onGoogleSlidesUnbind: (relPath: string) => void googleSlides.unbindDeck(relPath),
  };
  const handlersRef = useRef(handlers);
  useEffect(() => { handlersRef.current = handlers; });
  const stableHandlers = useMemo<Pick<TreeCtx, keyof typeof handlers>>(() => ({
    onRowClick: (e, node) => handlersRef.current.onRowClick(e, node),
    cancelCreate: () => handlersRef.current.cancelCreate(),
    confirmCreate: (name) => handlersRef.current.confirmCreate(name),
    confirmRename: (node, name) => handlersRef.current.confirmRename(node, name),
    cancelRename: () => handlersRef.current.cancelRename(),
    openMenu: (e, node) => handlersRef.current.openMenu(e, node),
    onDragStart: (e, node) => handlersRef.current.onDragStart(e, node),
    onDragEnd: () => handlersRef.current.onDragEnd(),
    onDragOverDir: (e, node) => handlersRef.current.onDragOverDir(e, node),
    onDragLeaveDir: (e, node) => handlersRef.current.onDragLeaveDir(e, node),
    onDropInDir: (e, node) => handlersRef.current.onDropInDir(e, node),
    confirmDelete: () => void handlersRef.current.confirmDelete(),
    cancelDelete: () => handlersRef.current.cancelDelete(),
    confirmTranscribe: (diarization) => handlersRef.current.confirmTranscribe(diarization),
    cancelTranscribe: () => handlersRef.current.cancelTranscribe(),
    onGoogleSlidesClose: () => handlersRef.current.onGoogleSlidesClose(),
    onGoogleSlidesUpload: (path) => handlersRef.current.onGoogleSlidesUpload(path),
    onGoogleSlidesRetryOpen: (path, editUrl) => handlersRef.current.onGoogleSlidesRetryOpen(path, editUrl),
    onGoogleSlidesPull: (path, binding, mode, expectedSha256) =>
      handlersRef.current.onGoogleSlidesPull(path, binding, mode, expectedSha256),
    onGoogleSlidesReupload: (path, relPath) => handlersRef.current.onGoogleSlidesReupload(path, relPath),
    onGoogleSlidesUnbind: (relPath) => handlersRef.current.onGoogleSlidesUnbind(relPath),
    confirmRelink: (docPath) => void handlersRef.current.confirmRelink(docPath),
    cancelRelink: () => handlersRef.current.cancelRelink(),
  }), []);

  const ctx = useMemo<TreeCtx>(() => ({
    activeFilePath,
    filterActive,
    selected,
    creatingIn,
    creatingType,
    createError,
    renamingPath,
    renameError,
    draggingPaths,
    dragOverDir,
    springPath,
    cutPaths,
    docCounts,
    orphanAssets,
    pictureDirs,
    deleteAsk: deleteAsk ? { afterPath: deleteAsk.afterPath, text: deleteAsk.text } : null,
    relinkAsk,
    transcribeAsk,
    googleSlidesAsk: googleSlides.ask,
    googleSlidesBusy: anyBusy,
    ...stableHandlers,
  }), [
    activeFilePath, selected, creatingIn, creatingType, createError,
    renamingPath, renameError, draggingPaths, dragOverDir, springPath, cutPaths,
    docCounts, orphanAssets, pictureDirs, deleteAsk, relinkAsk, transcribeAsk,
    googleSlides.ask, anyBusy, stableHandlers, filterActive,
  ]);

  const footer = () => {
    // 剪贴板或定位当前文档按需显示，不再常驻旧字数脚线。
    if (clipboard) {
      const count = clipboard.entries.length;
      const paste = comboLabel({ mod: true, key: "v" });
      return (
        <div className={`${styles.footer} ${styles.clip}`}>
          <span className={styles.footerIcon}>
            {clipboard.mode === "move" ? <Scissors size={11} strokeWidth={1.8} /> : <Copy size={11} strokeWidth={1.8} />}
          </span>
          <span className={styles.footerText}>
            {t(clipboard.mode === "move" ? "fileTree.clipCut" : "fileTree.clipCopied", { count, paste })}
          </span>
          <button className={styles.footerAction} onClick={() => setClipboard(null)}>
            {t("common.cancel")}
          </button>
        </div>
      );
    }
    if (currentAway) {
      return (
        <div className={`${styles.footer} ${styles.reveal}`} onClick={revealCurrent} title={t("fileTree.revealCurrent")}>
          <span className={styles.footerIcon}><Crosshair size={11} strokeWidth={1.8} /></span>
          <span className={styles.footerText}>{baseNameOf(activeFilePath ?? "").replace(/\.md$/i, "")}</span>
        </div>
      );
    }
    return null;
  };

  return (
    <TreeCtx.Provider value={ctx}>
      <div className={styles.container}>
        <div className={styles.toolbar}>
          {headerTabs ?? <span className={styles.toolbarLabel}>{t("sidebar.files")}</span>}
          <span className={styles.toolbarSpacer} />
          <button
            type="button"
            className={styles.toolbarBtn}
            title={t("fileTree.newFile")}
            aria-label={t("fileTree.newFile")}
            onClick={() => startCreateHere("file")}
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className={styles.toolbarBtn}
            title={t("fileTree.more")}
            aria-label={t("fileTree.more")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setOverflowAt({ x: r.right - 4, y: r.bottom + 2 });
            }}
          >
            <MoreHorizontal size={15} />
          </button>
        </div>

        <div className={styles.searchWrap}>
          <div className={styles.searchBox}>
            <Search size={13} />
            <input
              type="text"
              className={styles.searchInput}
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              {...filterIme.imeProps}
              placeholder={t("fileTree.filterPlaceholder", { defaultValue: "筛选文档或分组…" })}
              aria-label={t("fileTree.filterPlaceholder", { defaultValue: "筛选文档或分组…" })}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filterQuery && !filterIme.isComposing(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  setFilterQuery("");
                }
              }}
            />
            {filterQuery && (
              <button
                type="button"
                className={styles.searchClear}
                onClick={() => setFilterQuery("")}
                aria-label={t("common.clear", { defaultValue: "清空" })}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>

        {/* 就地展开的确认条，不弹模态。说的是**数量** —— 那是树自己没法说的话。
            慢活的提示走同一条：它没有倒计时（一份几十页的 pdf、一页要离屏渲染的
            幻灯都会跑过 NOTICE_MS），所以不能用 notice 本身来表达，否则条会在事
            情还没做完的时候自己消失。 */}
        {(busy ?? googleSlides.busyPath) ? (
          <div className={styles.notice} role="status">
            <span className={styles.noticeText}>{(busy ?? googleSlides.busyPath)!.text}</span>
          </div>
        ) : notice && (
          <div className={styles.notice} role="status">
            <span className={styles.noticeText}>{notice.text}</span>
            {notice.undo && (
              <button className={styles.noticeAction} onClick={notice.undo}>{t("common.undo")}</button>
            )}
          </div>
        )}

        {/* Why the last move/copy could not happen. Click to dismiss. */}
        {transferError && (
          <div className={styles.transferError} role="alert">
            <span className={styles.noticeText}>{transferError}</span>
            <button className={styles.noticeAction} onClick={() => setTransferError(null)}>
              {t("common.gotIt")}
            </button>
          </div>
        )}

        {/* Tree or empty state. The container itself is the project root: its
            empty space takes drops, its background clears the selection, and
            a root-level create renders its input here rather than under a row
            (the root has no row of its own — `readDirRecursive` returns the
            project's children, not the project). */}
        <div
          ref={treeRef}
          className={`${styles.tree} with-scrollbar ${dragOverDir === projectPath ? styles.rootDropTarget : ""}`}
          tabIndex={0}
          onKeyDown={onTreeKeyDown}
          onContextMenu={(e) => openMenu(e, null)}
          onClick={(e) => { if (e.target === e.currentTarget) { clearSelection(); setNotice(null); } }}
          onDragOver={onDragOverTree}
          onDragLeave={onDragLeaveTree}
          onDrop={onDropInTree}
        >
          {creatingAtRoot && <CreateInput depth={-1} />}
          {fileTree.length === 0 && !creatingAtRoot ? (
            // 一句陈述、一个主行动、一个次行动，加一行 ⌘K 提示压在底部 —— 那是命令
            // 面板唯一的教学位置，也是拆掉假搜索框之后的补偿。
            <div className={styles.emptyState}>
              <div className={styles.emptyText}>{t("project.emptyTree")}</div>
              <div className={styles.emptyActions}>
                <button className={styles.emptyPrimary} onClick={() => startCreateHere("file")}>
                  {t("fileTree.newFile")}
                </button>
                <button
                  className={styles.emptySecondary}
                  onClick={() => { if (projectPath) void handleImport(projectPath); }}
                >
                  {t("fileTree.importDoc")}
                </button>
              </div>
              <div className={styles.emptyHint}>
                {t("fileTree.emptyPaletteHint", { key: comboLabel({ mod: true, key: "k" }) })}
              </div>
            </div>
          ) : visibleTree.length === 0 && filterActive ? (
            <div className={styles.emptyFilter}>
              <span>{t("fileTree.filterEmpty", { defaultValue: "没有匹配的文档或分组" })}</span>
              <button
                type="button"
                className={styles.emptyFilterBtn}
                onClick={() => setFilterQuery("")}
              >
                {t("fileTree.clearFilter", { defaultValue: "清除筛选" })}
              </button>
            </div>
          ) : (
            visibleTree.map((node) => (
              <TreeNode key={node.path} node={node} depth={0} parentName={null} />
            ))
          )}
          {/* 说明只在拖拽悬停空白时出现。 */}
          {dragOverDir === projectPath && projectPath && (
            <div className={styles.rootDropHint}>
              {t("fileTree.dropToRoot", { name: baseName(projectPath) })}
            </div>
          )}
        </div>

        {footer()}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu.node)}
          onClose={() => setMenu(null)}
        />
      )}
      {overflowAt && (
        <ContextMenu
          x={overflowAt.x}
          y={overflowAt.y}
          items={overflowItems()}
          onClose={() => setOverflowAt(null)}
        />
      )}
      {groupTools && (
        <GroupToolsModal
          volumeRel={groupTools.volumeRel}
          volumeName={groupTools.volumeName}
          initialTab={groupTools.initialTab}
          onOpenFile={(path) => { treeOpenedRef.current = path; setActiveFilePath(path); }}
          onClose={() => setGroupTools(null)}
        />
      )}
    </TreeCtx.Provider>
  );
}
