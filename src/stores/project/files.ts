import { ownsProject } from "../projectSession";
import { readDirRecursive, type FileNode } from "../../lib/project";
import { isChapterFile, moveInSpineOnDisk, normalizeChapterFileName } from "../../lib/context/outline";
import { moveMemory } from "../../lib/context/memory";
import {
  copyPath,
  fileExists,
  makeDir,
  removeDir,
  removeFile,
  renamePath,
  statPath,
  writeFile,
} from "../../lib/fs/fileio";
import { baseNameOf, resolveCopyTarget } from "../../lib/fs/moveCopy";
import {
  copyDocumentAssets,
  discardDocumentAssets,
  moveDocumentAssets,
  relinkAssetGroup,
} from "../../lib/image/assets";
import { baseName, isSamePath, isStrictDescendant, projectRelative } from "../../lib/paths";
import { useEditorStore } from "../editorStore";
import type { StoreApi } from "zustand";
import type { ProjectState } from "../projectStore";

/** `path` as the file tree spells it (case can differ on a case-insensitive disk). */
function treeSpelling(nodes: FileNode[], path: string): string {
  for (const n of nodes) {
    if (isSamePath(n.path, path)) return n.path;
    if (n.children && isStrictDescendant(n.path, path)) return treeSpelling(n.children, path);
  }
  return path;
}

export function fileActions(set: StoreApi<ProjectState>["setState"], get: () => ProjectState): Pick<ProjectState,
  | "refreshFileTree" | "createEntry" | "moveEntry" | "relinkAssets" | "copyEntry"
  | "deleteEntry"
> {
  return {
    refreshFileTree: async () => {
      const session = get();
      const { projectPath } = session;
      if (!projectPath) return;
      const fileTree = await readDirRecursive(projectPath).catch(() => []);
      if (ownsProject(session, get())) set({ fileTree, treeFor: projectPath });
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
        useEditorStore.setState({ content: "", filePath: null, headings: [], wordCount: 0, charCount: 0, isDirty: false, saveTimer: null });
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
  };
}
