import { useState, useRef, useEffect, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { fileExists } from "../../lib/fs/fileio";
import { baseNameOf, dropRejection, parentDirOf, type TransferMode } from "../../lib/fs/moveCopy";
import { pruneNested } from "../../lib/fs/selection";
import { useProjectStore } from "../../stores/projectStore";
import type { FileNode } from "../../lib/project";
import styles from "./FileTree.module.css";
import { type TransferSource } from "./treeRows";

/**
 * Hold Ctrl (or Alt, the macOS convention) while dropping to copy instead of
 * move. Accepting either means the gesture works whichever OS the author's
 * fingers come from.
 */
function isCopyDrag(e: DragEvent): boolean {
  return e.ctrlKey || e.altKey;
}

/** How long a folder must be hovered mid-drag before it springs open. */
const SPRING_OPEN_MS = 700;

/**
 * Replace the drag ghost with a badge naming how many entries are travelling.
 * Without it a multi-entry drag looks exactly like a single-entry one — the
 * browser paints only the row the gesture started on.
 */
function setMultiDragImage(e: DragEvent, label: string): void {
  const ghost = document.createElement("div");
  ghost.textContent = label;
  ghost.className = styles.dragBadge;
  document.body.appendChild(ghost);
  e.dataTransfer.setDragImage(ghost, 14, 14);
  // The browser snapshots the element synchronously; it only has to survive
  // this tick.
  window.setTimeout(() => ghost.remove(), 0);
}

interface TreeTransfersProps {
  selection: {
    selected: ReadonlySet<string>;
    selectedSources: () => TransferSource[];
    setSelected: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
    setAnchor: React.Dispatch<React.SetStateAction<string | null>>;
  };
  transfer: {
    copyEntry: (from: string, destDir: string, isDir: boolean, newName?: string) => Promise<string>;
    moveEntry: (from: string, to: string) => Promise<void>;
    projectPath: string | null;
    clipboard: { entries: { path: string; isDir: boolean; }[]; mode: TransferMode; } | null;
    setClipboard: (entry: { entries: { path: string; isDir: boolean; }[]; mode: TransferMode; } | null) => void;
  };
  feedback: {
    setTransferError: React.Dispatch<React.SetStateAction<string | null>>;
    t: ReturnType<typeof useTranslation>["t"];
  };
}

export function useTreeTransfers({
  selection: { selected, selectedSources, setSelected, setAnchor },
  transfer: { copyEntry, moveEntry, projectPath, clipboard, setClipboard },
  feedback: { setTransferError, t },
}: TreeTransfersProps) {
  const [draggingPaths, setDraggingPaths] = useState<ReadonlySet<string>>(new Set());
  const [dragOverDir, setDragOverDir] = useState<string | null>(null);
  const [springPath, setSpringPath] = useState<string | null>(null);
  // The dragged entries also live in a ref: `dragover` fires dozens of times a
  // second and cannot read dataTransfer (browsers withhold it until the drop),
  // so the validity check has to consult something synchronous.
  const dragRef = useRef<TransferSource[] | null>(null);
  const springTimer = useRef<{ path: string; id: number } | null>(null);
  const cancelSpring = () => {
    if (springTimer.current) clearTimeout(springTimer.current.id);
    springTimer.current = null;
    setSpringPath(null);
  };

  /** Open a collapsed folder that has been hovered long enough mid-drag. */
  const scheduleSpring = (path: string) => {
    if (springTimer.current?.path === path) return;
    cancelSpring();
    const id = window.setTimeout(() => {
      useProjectStore.getState().setDirExpanded(path, true);
      springTimer.current = null;
      setSpringPath(null);
    }, SPRING_OPEN_MS);
    springTimer.current = { path, id };
    // 正在计时 —— chevron 在这 700ms 里由描边渐变为实心，一个只占 14px 的进度条。
    setSpringPath(path);
  };

  const endDrag = () => {
    cancelSpring();
    dragRef.current = null;
    setDraggingPaths(new Set());
    setDragOverDir(null);
  };

  useEffect(() => cancelSpring, []);
  /**
   * Move or copy entries into `destDir` — the one path behind the drop
   * gesture, the paste menu item and the root drop zone, so they cannot drift
   * apart.
   *
   * Every source is attempted: one entry that cannot land (an occupied name, a
   * folder dropped into itself) must not strand the rest of a multi-selection
   * halfway. What did fail is reported together at the end.
   */
  const transferMany = async (
    sources: readonly TransferSource[],
    destDir: string,
    mode: TransferMode,
  ) => {
    setTransferError(null);
    const errors: string[] = [];
    const landed: string[] = [];
    // A folder carries its contents, so a selection holding both is not a
    // conflict — the descendants are simply already covered.
    for (const src of pruneNested(sources)) {
      const rejection = dropRejection(src.path, destDir, mode);
      // "same-parent" means the entry was dropped back where it already is —
      // an accident, not a failure, so it passes silently.
      if (rejection === "same-parent") continue;
      if (rejection === "into-self") { errors.push(t("fileTree.moveIntoSelf")); continue; }
      const name = baseNameOf(src.path);
      try {
        if (mode === "copy") {
          landed.push(await copyEntry(src.path, destDir, src.isDir));
        } else {
          // moveEntry refuses an occupied destination too; checking here is
          // what turns that into a sentence naming the file, in the author's
          // language.
          const dest = `${destDir}/${name}`;
          if (await fileExists(dest)) {
            errors.push(t("fileTree.moveExists", { name }));
            continue;
          }
          await moveEntry(src.path, dest);
          landed.push(dest);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    // De-duplicated: five files blocked by the same folder is one sentence.
    setTransferError(errors.length > 0 ? [...new Set(errors)].join(" ") : null);
    if (landed.length > 0) {
      useProjectStore.getState().setDirExpanded(destDir, true);
      // Follow the entries to where they went. Leaving the selection on the
      // old paths would let the next gesture act on a set that no longer
      // exists, and the author has just said these are the entries they care
      // about.
      setSelected(new Set(landed));
      setAnchor(landed[landed.length - 1]);
    }
  };

  /** Whether at least one dragged entry could land in `destDir`. */
  const canDropInto = (destDir: string, mode: TransferMode): boolean => {
    const sources = dragRef.current;
    return !!sources && sources.some((s) => !dropRejection(s.path, destDir, mode));
  };

  const onDragStart = (e: DragEvent, node: FileNode) => {
    // Dragging a row inside the selection carries the whole selection;
    // dragging one outside it means the author changed their mind about what
    // they were pointing at, so the selection follows the pointer.
    let sources: TransferSource[];
    if (selected.has(node.path) && selected.size > 1) {
      sources = selectedSources();
    } else {
      sources = [{ path: node.path, isDir: node.is_dir }];
      setSelected(new Set([node.path]));
      setAnchor(node.path);
    }
    sources = pruneNested(sources);
    dragRef.current = sources;
    setDraggingPaths(new Set(sources.map((s) => s.path)));
    setTransferError(null);
    e.dataTransfer.effectAllowed = "copyMove";
    // Some engines abort a drag that carries no payload at all.
    e.dataTransfer.setData("text/plain", sources.map((s) => s.path).join("\n"));
    // 徽标只说数量。⌥ 复制时前面加一个 ＋ —— 这是「移动 / 复制」唯一的区别，
    // 别处不重复说。
    setMultiDragImage(
      e,
      isCopyDrag(e)
        ? t("fileTree.dragCountCopy", { count: sources.length })
        : t("fileTree.dragCount", { count: sources.length }),
    );
  };

  const onDragOverDir = (e: DragEvent, node: FileNode) => {
    // The row decides, always — letting the event reach the container would
    // make the tree's root drop zone silently claim a drag aimed at a file.
    if (!dragRef.current) return; // an OS file drag must fall through untouched
    e.stopPropagation();
    if (!node.is_dir || !canDropInto(node.path, isCopyDrag(e) ? "copy" : "move")) {
      cancelSpring();
      setDragOverDir(null);
      return; // no preventDefault → the row shows "no drop" and fires no drop
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = isCopyDrag(e) ? "copy" : "move";
    setDragOverDir(node.path);
    scheduleSpring(node.path);
  };

  const onDragLeaveDir = (e: DragEvent, node: FileNode) => {
    // The row's own icon and label are children: moving onto them fires
    // dragleave, and reacting to that would cancel the spring-open timer on
    // every pixel of travel.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    if (springTimer.current?.path === node.path) cancelSpring();
    setDragOverDir((cur) => (cur === node.path ? null : cur));
  };

  const onDropInDir = (e: DragEvent, node: FileNode) => {
    if (!dragRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const sources = dragRef.current;
    const mode: TransferMode = isCopyDrag(e) ? "copy" : "move";
    endDrag();
    if (node.is_dir) void transferMany(sources, node.path, mode);
  };

  // ── Root drop zone ──────────────────────────────────────────────────────────
  // The empty space of the tree is the project root. Without it the root is the
  // one folder an entry can be dragged *out of* but never back into — the
  // workspace is the whole project directory now, and its top level has to be
  // as reachable as any folder in it.

  const onDragOverTree = (e: DragEvent) => {
    if (!dragRef.current || !projectPath) return;
    if (!canDropInto(projectPath, isCopyDrag(e) ? "copy" : "move")) {
      setDragOverDir(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = isCopyDrag(e) ? "copy" : "move";
    cancelSpring();
    setDragOverDir(projectPath);
  };

  const onDragLeaveTree = (e: DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOverDir((cur) => (cur === projectPath ? null : cur));
  };

  const onDropInTree = (e: DragEvent) => {
    const sources = dragRef.current;
    if (!sources || !projectPath) return;
    e.preventDefault();
    const mode: TransferMode = isCopyDrag(e) ? "copy" : "move";
    endDrag();
    void transferMany(sources, projectPath, mode);
  };

  /** Where a paste aimed at this row lands: a folder itself, else its parent. */
  const pasteTargetOf = (node: FileNode | null): string | null => {
    if (!node) return projectPath || null;
    return node.is_dir ? node.path : parentDirOf(node.path);
  };

  const pasteInto = async (dest: string | null) => {
    if (!clipboard || !dest) return;
    await transferMany(clipboard.entries, dest, clipboard.mode);
    // A cut is spent once pasted; a copy stays, so it can be pasted again.
    if (clipboard.mode === "move") setClipboard(null);
  };

  // Bring picked files into destDir: docx/xlsx/pdf are converted to markdown,
  return { pasteTargetOf, pasteInto, onDragStart, endDrag, onDragOverDir, onDragLeaveDir,
    onDropInDir, draggingPaths, dragOverDir, springPath, onDragOverTree, onDragLeaveTree,
    onDropInTree };
}
