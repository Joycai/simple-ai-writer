import { useTranslation } from "react-i18next";
import {
  AudioLines,
  BookOpen,
  FolderOpen,
  FileText,
  FilePlus,
  FolderPlus,
  FileInput,
  RotateCw,
  Pencil,
  Trash2,
  Scissors,
  Copy,
  ClipboardPaste,
  TextCursorInput,
  Sparkles,
  ChevronsDownUp,
  ChevronsUpDown,
  Crosshair,
  Link2,
  FileOutput,
  Monitor,
  Presentation,
  X,
  NotebookPen,
  ExternalLink,
  Download,
} from "lucide-react";
import { classifyProjectFile, isImagePath, isSlidesPath, type ProjectFile } from "../../lib/fs/images";
import { isPptxPath } from "../../lib/fs/pptx";
import { useGoogleSlidesFileWorkflow } from "./GoogleSlidesBars";
import { isFolderNoteFile } from "../../lib/fs/folderNote";
import { baseNameOf, dropRejection, parentDirOf, type TransferMode } from "../../lib/fs/moveCopy";
import { relinkCandidates, rowKind } from "../../lib/fs/rowMeta";
import { baseName, convertExtOf } from "../../lib/import";
import { isPptxExportEnabled } from "../../lib/pptx/flag";
import { isAsrEnabled } from "../../lib/asr/flag";
import { transcribeExtOf } from "../../lib/asr/formats";
import { subAgentModel } from "../../lib/agent/subagentModel";
import { isSamePath, projectRelative } from "../../lib/paths";
import { IS_MAC } from "../../lib/platform";
import { CLOSE_DOC_COMBOS, comboLabel, combosLabel } from "../../lib/shortcuts";
import { useEditorStore } from "../../stores/editorStore";
import { closeDocument } from "../../stores/openDocument";
import { useTerms } from "../../stores/projectStore";
import type { FileNode } from "../../lib/project";
import { type ContextMenuEntry } from "../common/ContextMenu";
import { type GroupToolsTab } from "./GroupToolsModal";
import { type TransferSource } from "./treeRows";
import { COMBO_NEW_DOC, COMBO_NEW_GROUP, COMBO_COLLAPSE_ALL, COMBO_REVEAL_DOC } from "./treeShortcuts";

interface TreeMenusProps {
  labels: {
    t: ReturnType<typeof useTranslation>["t"];
    terms: ReturnType<typeof useTerms>;
  };
  move: {
    clipboard: { entries: { path: string; isDir: boolean; }[]; mode: TransferMode; } | null;
    pasteTargetOf: (node: FileNode | null) => string | null;
    pasteInto: (dest: string | null) => Promise<void>;
    selected: ReadonlySet<string>;
    selectedSources: () => TransferSource[];
    setClipboard: (entry: { entries: { path: string; isDir: boolean; }[]; mode: TransferMode; } | null) => void;
  };
  locations: {
    fileTree: FileNode[];
    projectPath: string | null;
    refreshFileTree: () => Promise<void>;
    reveal: (path: string) => void;
    treeOpenedRef: React.RefObject<string | null>;
    setActiveFilePath: (path: string | null) => void;
    activeFilePath: string | null;
  };
  navigation: {
    hasAnyFolder: boolean;
    toggleCollapseAll: () => void;
    revealCurrent: () => void;
    anyOpenDir: boolean;
  };
  editing: {
    startCreate: (parentPath: string, type: "file" | "folder") => void;
    askFolderNote: (node: FileNode, exists: boolean) => Promise<void>;
    setGroupTools: React.Dispatch<React.SetStateAction<{ volumeRel: string; volumeName: string; initialTab: GroupToolsTab; } | null>>;
    askDelete: (targets: readonly TransferSource[]) => void;
    orphanAssets: ReadonlySet<string>;
    askRelink: (node: FileNode) => void;
    startRename: (node: FileNode) => void;
    copyPath: (path: string) => void;
    startCreateHere: (type: "file" | "folder") => void;
    createTarget: () => string | null;
  };
  documents: {
    handleImport: (destDir: string) => Promise<void>;
    handlePreviewHtml: (node: FileNode) => Promise<void>;
    handleOpenExternal: (node: FileNode) => Promise<void>;
    anyBusy: boolean;
    handleConvert: (node: FileNode) => Promise<void>;
    busy: { path: string; text: string; } | null;
    handleExportPptx: (node: FileNode) => Promise<void>;
    asrModel: ReturnType<typeof subAgentModel>;
    askTranscribe: (node: FileNode) => Promise<void>;
    importing: boolean;
  };
  tools: {
    googleSlides: ReturnType<typeof useGoogleSlidesFileWorkflow>;
    sendToAssistant: (file: ProjectFile) => Promise<void>;
    canInsertIntoDoc: boolean;
    insertImageIntoDoc: (node: FileNode) => void;
  };
}

export function treeMenus({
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
}: TreeMenusProps) {
  /**
   * 三条规则（设计稿 01c §1j）：**不成立的项不渲染，而不是禁用**（剪贴板空 → 没有
   * 「粘贴」；多选 → 没有「重命名」）；顺序固定为**造 → 搬 → 查 → 毁**，三种菜单里
   * 项的相对顺序永不变，只增删；删除永远在最后、永远隔一条线。
   */
  const buildMenuItems = (node: FileNode | null): ContextMenuEntry[] => {
    const pasteItem = (): ContextMenuEntry[] => {
      if (!clipboard) return [];
      const dest = pasteTargetOf(node);
      const blocked =
        !dest || clipboard.entries.every((entry) => !!dropRejection(entry.path, dest, clipboard.mode));
      if (blocked) return [];
      return [{
        kind: "item",
        icon: <ClipboardPaste size={13} />,
        label: node
          ? t("fileTree.pasteHere", { count: clipboard.entries.length })
          : clipboard.entries.length > 1
            ? t("fileTree.pasteEntries", { count: clipboard.entries.length })
            : t("fileTree.pasteEntry", { name: baseNameOf(clipboard.entries[0].path) }),
        shortcut: comboLabel({ mod: true, key: "v" }),
        action: () => void pasteInto(pasteTargetOf(node)),
      }];
    };

    if (!node) {
      const rootHasNote = fileTree.some((c) => !c.is_dir && isFolderNoteFile(c.name));
      return [
        { kind: "item", icon: <FilePlus size={13} />, label: t("fileTree.newFile"),
          shortcut: comboLabel(COMBO_NEW_DOC),
          action: () => { if (projectPath) startCreate(projectPath, "file"); } },
        { kind: "item", icon: <FolderPlus size={13} />, label: t("fileTree.newFolder"),
          shortcut: comboLabel(COMBO_NEW_GROUP),
          action: () => { if (projectPath) startCreate(projectPath, "folder"); } },
        ...(clipboard ? [{ kind: "divider" } as ContextMenuEntry] : []),
        ...pasteItem(),
        { kind: "divider" },
        { kind: "item", icon: <FileInput size={13} />, label: t("fileTree.importDoc"),
          action: () => { if (projectPath) void handleImport(projectPath); } },
        // 项目根也是一个分组：空白处右键同样能给它一份目录说明。
        ...(projectPath ? [{
          kind: "item", icon: <NotebookPen size={13} />,
          label: t(rootHasNote ? "fileTree.folderNoteUpdate" : "fileTree.folderNoteCreate"),
          action: () => void askFolderNote({ path: projectPath, name: baseName(projectPath), is_dir: true, children: fileTree }, rootHasNote),
        } as ContextMenuEntry, {
          kind: "item", icon: <Sparkles size={13} />,
          label: t("library.digestLabel", { group: terms.group }),
          action: () => setGroupTools({ volumeRel: "", volumeName: baseName(projectPath), initialTab: "digest" }),
        } as ContextMenuEntry, {
          kind: "item", icon: <BookOpen size={13} />,
          label: t("fileTree.groupSpineMenu", { group: terms.group }),
          action: () => setGroupTools({ volumeRel: "", volumeName: baseName(projectPath), initialTab: "spine" }),
        } as ContextMenuEntry] : []),
        ...(hasAnyFolder ? [{
          kind: "item", icon: <ChevronsDownUp size={13} />, label: t("fileTree.collapseAll"),
          shortcut: comboLabel(COMBO_COLLAPSE_ALL), action: toggleCollapseAll,
        } as ContextMenuEntry] : []),
        { kind: "item", icon: <RotateCw size={13} />, label: t("fileTree.refresh"),
          action: () => void refreshFileTree() },
        { kind: "divider" },
        { kind: "item", icon: <FolderOpen size={13} />, label: t("fileTree.reveal"),
          action: () => { if (projectPath) reveal(projectPath); } },
      ];
    }

    // `openMenu` has already made sure the clicked row is in the selection, so
    // the menu can act on all of it. Everything that only makes sense for one
    // entry — 打开, 重命名, 复制路径 — drops out when there are several.
    const targets = selected.has(node.path) && selected.size > 1
      ? selectedSources()
      : [{ path: node.path, isDir: node.is_dir }];
    const count = targets.length;

    if (count > 1) {
      return [
        // 第一行是不可点的选区抬头 —— 右键之后菜单盖住半棵树，抬头是「我到底选了
        // 几个」唯一还看得见的答案。
        { kind: "item", label: t("fileTree.selectedCount", { count }), disabled: true, action: () => {} },
        { kind: "divider" },
        { kind: "item", icon: <Scissors size={13} />, label: t("fileTree.cutMany", { count }),
          shortcut: comboLabel({ mod: true, key: "x" }),
          action: () => setClipboard({ entries: targets, mode: "move" }) },
        { kind: "item", icon: <Copy size={13} />, label: t("fileTree.copyMany", { count }),
          shortcut: comboLabel({ mod: true, key: "c" }),
          action: () => setClipboard({ entries: targets, mode: "copy" }) },
        ...pasteItem(),
        { kind: "divider" },
        { kind: "item", icon: <FolderOpen size={13} />, label: t("fileTree.reveal"),
          action: () => reveal(node.path) },
        { kind: "divider" },
        { kind: "item", icon: <Trash2 size={13} />, label: t("fileTree.deleteMany", { count }),
          danger: true, action: () => askDelete(targets) },
      ];
    }

    const items: ContextMenuEntry[] = [];
    if (node.is_dir) {
      // 行上撤掉的那对按钮的落点。
      items.push(
        { kind: "item", icon: <FilePlus size={13} />, label: t("fileTree.newFileHere"),
          action: () => startCreate(node.path, "file") },
        { kind: "item", icon: <FolderPlus size={13} />, label: t("fileTree.newFolderHere"),
          action: () => startCreate(node.path, "folder") },
        { kind: "item", icon: <FileInput size={13} />, label: t("fileTree.importDoc"),
          action: () => void handleImport(node.path) },
      );
      // 目录说明还是「造」的一种：没有就新建并交给助手，有了就让助手更新。
      const hasNote = (node.children ?? []).some((c) => !c.is_dir && isFolderNoteFile(c.name));
      items.push({
        kind: "item", icon: <NotebookPen size={13} />,
        label: t(hasNote ? "fileTree.folderNoteUpdate" : "fileTree.folderNoteCreate"),
        action: () => void askFolderNote(node, hasNote),
      });
      if (projectPath) {
        const volRel = projectRelative(projectPath, node.path);
        if (volRel !== null) {
          items.push(
            {
              kind: "item", icon: <Sparkles size={13} />,
              label: t("library.digestLabel", { group: terms.group }),
              action: () => setGroupTools({ volumeRel: volRel, volumeName: node.name, initialTab: "digest" }),
            },
            {
              kind: "item", icon: <BookOpen size={13} />,
              label: t("fileTree.groupSpineMenu", { group: terms.group }),
              action: () => setGroupTools({ volumeRel: volRel, volumeName: node.name, initialTab: "spine" }),
            },
          );
        }
      }
      // 只长在戴着 ⚠ 的那种分组上，而且只在真有可选的文档时 —— 一项点开发现
      // 「没有候选」的菜单项，比没有这一项更糟。
      if (orphanAssets.has(node.path) && relinkCandidates(fileTree, node.path).length > 0) {
        items.push({
          kind: "item", icon: <Link2 size={13} />, label: t("fileTree.relink"),
          action: () => askRelink(node),
        });
      }
      items.push({ kind: "divider" });
    } else {
      items.push(
        { kind: "item", icon: <FileText size={13} />, label: t("fileTree.open"),
          action: () => { treeOpenedRef.current = node.path; setActiveFilePath(node.path); } },
      );
      // 「关闭」只长在**当前打开的**那一行上（设计稿 01e 屏 1e-1）：关闭一个没
      // 打开的文件不是一个动作。与面包屑末尾的 × 和 ⌘W 是同一个 closeDocument()。
      if (isSamePath(node.path, activeFilePath)) {
        items.push({
          kind: "item", icon: <X size={13} />, label: t("titleBar.closeDoc"),
          shortcut: combosLabel(CLOSE_DOC_COMBOS),
          action: () => void closeDocument(),
        });
      }
      // 「预览」指的是**另开的预览窗口**，不是编辑器右边那半 —— 打开这份文件本来
      // 就会显示预览面板，菜单里再放一个同义的项没有意义。那个窗口有自己的自定义
      // 协议、不在应用的 CSP 底下，是页面里的脚本**真正跑起来**的唯一地方。
      if (rowKind(node.name, false, null) === "deliverable") {
        items.push({
          kind: "item", icon: <Monitor size={13} />, label: t("fileTree.previewHtml"),
          action: () => void handlePreviewHtml(node),
        });
      }
      // 「打开」的另一种方式，所以归在「用它」这一格而不是「查它在哪」那一段；每种
      // 文件都有——作者也会想拿别的编辑器看一眼 .md。目录和多选上不长：目录交给系统
      // 就是「在文件浏览器中显示」，多选一次拉起 N 个程序是意外。
      items.push({
        kind: "item", icon: <ExternalLink size={13} />, label: t("titleBar.openExternal"),
        action: () => void handleOpenExternal(node),
      });
      // 这一格从上到下是三问：用它 / 拿它造一个新文件 / 把它交到别处去。中间这段
      // 的两项互斥 —— 能转换的四种格式恰好是 `classifyProjectFile` 认不出的那些
      // （模型收不下 zip 包），而导出成幻灯只发生在 `.html` 上。
      if (convertExtOf(node.name)) {
        items.push({
          kind: "item",
          icon: <FileOutput size={13} />,
          label: t("fileTree.convertDoc"),
          disabled: anyBusy,
          action: () => void handleConvert(node),
        });
      }
      if (isPptxPath(node.name) && googleSlides.enabled) {
        const gsBinding = googleSlides.bindingForPath(node.path);
        items.push({
          kind: "item",
          icon: <Presentation size={13} />,
          label: t("fileTree.googleSlidesEdit"),
          badge: "BETA",
          disabled: anyBusy,
          action: () => void googleSlides.startEdit(node.path),
        });
        if (gsBinding) {
          items.push({
            kind: "item",
            icon: <Download size={13} />,
            label: t("fileTree.googleSlidesPull"),
            badge: "BETA",
            disabled: anyBusy,
            action: () => void googleSlides.startPull(node.path),
          });
        }
      }
      if (isSlidesPath(node.name) && isPptxExportEnabled()) {
        items.push({
          kind: "item", icon: <Presentation size={13} />, label: t("fileTree.exportPptx"),
          action: () => { setActiveFilePath(node.path); useEditorStore.getState().setViewMode("preview"); },
        });
      }
      // Beta 关着时**不是禁用而是不存在**（与 `export_pptx` 工具同一条规矩）：
      // 一个作者没打开的能力，不该在菜单里留一行灰字解释自己。
      if (rowKind(node.name, false, null) === "deliverable" && isPptxExportEnabled()) {
        items.push({
          kind: "item", icon: <Presentation size={13} />, label: t("fileTree.exportPptx"),
          disabled: busy !== null,
          action: () => void handleExportPptx(node),
        });
      }
      // 转写（设计稿 02f 屏 1c）：Beta 关着**不存在**；开着但没绑模型则禁用并指路——
      // 作者刚在实验室开了开关，看不到入口会以为开关没生效。BETA 小标是这项在实验室
      // 里的记号。
      if (transcribeExtOf(node.name) && isAsrEnabled()) {
        items.push({
          kind: "item", icon: <AudioLines size={13} />, label: t("fileTree.transcribe"),
          badge: t("fileTree.transcribeBadge"),
          disabled: busy !== null || !asrModel,
          hint: asrModel ? undefined : t("fileTree.transcribeUnbound"),
          action: () => void askTranscribe(node),
        });
      }
      // 说明行自己的右键也能让助手更新它——作者盯着的就是这一行，不该让他先找到
      // 父分组再右键。父分组只从路径推，树上不必再找那个节点。
      if (isFolderNoteFile(node.name)) {
        const dir = parentDirOf(node.path);
        items.push({
          kind: "item", icon: <NotebookPen size={13} />, label: t("fileTree.folderNoteUpdate"),
          action: () => void askFolderNote({ path: dir, name: baseNameOf(dir), is_dir: true }, true),
        });
      }
      // Only on files the assistant can take (the `@` picker's own kinds) —
      // on a .docx the entry would be a promise the composer can't keep.
      const attachable = classifyProjectFile(node.name, node.path);
      if (attachable) {
        items.push({
          kind: "item",
          icon: <Sparkles size={13} />,
          label: t("fileTree.sendToAssistant"),
          action: () => void sendToAssistant(attachable),
        });
      }
      // Only on a picture, so it isn't noise on every file — but shown greyed
      // rather than hidden when there is nowhere to insert into: the author
      // right-clicked an image meaning to place it, and a missing entry would
      // read as "this app can't do that" instead of "open a document first".
      if (isImagePath(node.path)) {
        items.push({
          kind: "item",
          icon: <TextCursorInput size={13} />,
          label: t("fileTree.insertImage"),
          disabled: !canInsertIntoDoc,
          action: () => insertImageIntoDoc(node),
        });
      }
      items.push({ kind: "divider" });
    }
    items.push(
      { kind: "item", icon: <Pencil size={13} />, label: t("fileTree.rename"),
        shortcut: "↩", action: () => startRename(node) },
      { kind: "item", icon: <Scissors size={13} />, label: t("fileTree.cut"),
        shortcut: comboLabel({ mod: true, key: "x" }),
        action: () => setClipboard({ entries: targets, mode: "move" }) },
      { kind: "item", icon: <Copy size={13} />, label: t("fileTree.copy"),
        shortcut: comboLabel({ mod: true, key: "c" }),
        action: () => setClipboard({ entries: targets, mode: "copy" }) },
      ...pasteItem(),
      { kind: "divider" },
      { kind: "item", icon: <Copy size={13} />, label: t("fileTree.copyPath"),
        action: () => copyPath(node.path) },
      { kind: "item", icon: <FolderOpen size={13} />, label: t("fileTree.reveal"),
        action: () => reveal(node.path) },
      { kind: "divider" },
      { kind: "item", icon: <Trash2 size={13} />, label: t("fileTree.delete"), danger: true,
        shortcut: IS_MAC ? "⌫" : "Del",
        action: () => askDelete(targets) },
    );
    return items;
  };

  /* ⋯ 菜单收纳全部次要动作，工具栏只保留节标题、新建文档与更多按钮。 */
  const overflowItems = (): ContextMenuEntry[] => [
    { kind: "item", icon: <FolderPlus size={13} />, label: t("fileTree.newFolder"),
      action: () => startCreateHere("folder") },
    { kind: "item", icon: <FileInput size={13} />, label: t("fileTree.importDoc"),
      disabled: importing,
      action: () => { const d = createTarget(); if (d) void handleImport(d); } },
    { kind: "divider" },
    { kind: "item", icon: <Crosshair size={13} />, label: t("fileTree.revealCurrent"),
      disabled: !activeFilePath,
      shortcut: comboLabel(COMBO_REVEAL_DOC),
      action: revealCurrent },
    {
      kind: "item",
      icon: anyOpenDir ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />,
      label: t(anyOpenDir ? "fileTree.collapseAll" : "fileTree.expandAll"),
      disabled: !hasAnyFolder,
      shortcut: comboLabel(COMBO_COLLAPSE_ALL),
      action: toggleCollapseAll,
    },
    { kind: "divider" },
    { kind: "item", icon: <RotateCw size={13} />, label: t("fileTree.refresh"),
      action: () => void refreshFileTree() },
  ];
  return { buildMenuItems, overflowItems };
}
