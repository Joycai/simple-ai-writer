import { naturalCompare } from "../context/outline";
import { resolveWorkspacePath } from "../paths";
import { readDirRecursive, type FileNode } from "../project";
import { isFolderNoteFile, type FolderNote } from "../fs/folderNote";
import type { ToolResult } from "./tools";
import { type WritingFileSnapshot, readWritingFolderNote } from "./readSnapshot";

/** Ceiling on how many files one listing reports, before it starts omitting. */
const LIST_MAX_FILES = 300;

interface DirListing {
  /** Absolute directory path — the prefix its filenames join onto. */
  dir: string;
  files: string[];
  /** The folder's own `index.md`, when it has one (`lib/fs/folderNote`). */
  note: FolderNote | null;
  /**
   * A `deprecated` folder the listing did not expand: `files` is empty and
   * `hidden` counts what it left out. False for the same folder when the model
   * asked for it by name — then it is listed like any other.
   */
  collapsed: boolean;
  /**
   * Files a collapsed folder's subtree holds besides the note itself — the
   * note was read and quoted, so it is not "not listed".
   */
  hidden: number;
}

/** Every file in a subtree except the folder's own note — what a stub line reports. */
function countFiles(nodes: FileNode[], top = true): number {
  let n = 0;
  for (const node of nodes) {
    if (node.is_dir) n += countFiles(node.children ?? [], false);
    else if (!(top && isFolderNoteFile(node.name))) n++;
  }
  return n;
}

/**
 * Flatten a recursive tree into one listing per directory, parents before
 * children and each level in natural order. Empty directories are kept: a
 * volume folder with no chapters yet is information, not noise.
 *
 * A folder whose note says `status: deprecated` is not expanded — its line
 * stays, with the note and a count of what it holds, so the listing never
 * silently shrinks. `explicit` is the folder the model *asked* for: that one is
 * always expanded, whatever its note says, because naming it is the explicit
 * reference the fence lets through (folder-note-plan.md §3).
 */
async function collectListings(
  nodes: FileNode[],
  dir: string,
  out: DirListing[],
  explicit: boolean,
  snapshot?: WritingFileSnapshot,
): Promise<void> {
  const files = nodes.filter((n) => !n.is_dir).map((n) => n.name);
  const note = files.some(isFolderNoteFile) ? await readWritingFolderNote(dir, snapshot) : null;
  if (note?.status === "deprecated" && !explicit) {
    out.push({ dir, files: [], note, collapsed: true, hidden: countFiles(nodes) });
    return;
  }
  files.sort(naturalCompare);
  out.push({ dir, files, note, collapsed: false, hidden: 0 });

  const subdirs = nodes.filter((n) => n.is_dir);
  subdirs.sort((a, b) => naturalCompare(a.name, b.name));
  for (const sub of subdirs) await collectListings(sub.children ?? [], sub.path, out, false, snapshot);
}

/**
 * The note's line under a folder's path — the one place the model learns what
 * the author said about the folder, at the moment it is looking at it.
 */
function noteLine(listing: DirListing): string {
  const { note, hidden, collapsed } = listing;
  if (!note) return "";
  if (note.status === "deprecated") {
    const what = note.summary ?? "no description";
    // The way through is only worth saying when something was left out — a
    // folder the model asked for by name is already listed in full below.
    if (!collapsed) return `  (index.md: deprecated — ${what})`;
    if (hidden === 0) return `  (index.md: deprecated — ${what} · nothing else here)`;
    return `  (index.md: deprecated — ${what} · ${hidden} file${hidden === 1 ? "" : "s"} here not listed; ` +
      "read_file still opens any of them by path, and passing this folder as 'folder' lists it anyway)";
  }
  if (note.status === "draft") return `  (index.md: draft — ${note.summary ?? "no description"})`;
  return note.summary ? `  (index.md: ${note.summary})` : "";
}

/**
 * List the project's document tree, recursively.
 *
 * Grouped as `ls -R` does — absolute directory path, then its filenames
 * indented — rather than one absolute path per line: repeating a long project
 * prefix on every one of several hundred chapters costs more context than the
 * listing itself is worth.
 *
 * `.ai-writer/` never appears: the tree comes from `readDirRecursive`, whose
 * Rust side skips dotfiles, and the model-controlled `folder` argument is
 * refused by `isWorkspacePath` if it points inside it.
 */
export async function listWritingFiles(
  toolCallId: string,
  projectPath: string,
  folder?: string,
  writingFileSnapshot?: WritingFileSnapshot,
): Promise<ToolResult> {
  // The folder argument is model-controlled — reject `../` escapes and the
  // app's own .ai-writer data; relative and absolute spellings both resolve,
  // and the empty-projectPath guard lives in the check.
  const target = folder ? resolveWorkspacePath(projectPath, folder) : projectPath || null;
  if (!target) {
    return { toolCallId, content: "Error: Folder is outside the project (the app's .ai-writer data is off-limits)." };
  }

  const scope = folder || "the project folder";
  let listings: DirListing[];
  try {
    listings = [];
    await collectListings(await readDirRecursive(target), target, listings, true, writingFileSnapshot);
  } catch (e) {
    return { toolCallId, content: `Error listing files: ${String(e)}` };
  }

  const totalFiles = listings.reduce((n, l) => n + l.files.length, 0);
  const hiddenFiles = listings.reduce((n, l) => n + l.hidden, 0);
  const hiddenDirs = listings.filter((l) => l.hidden > 0).length;
  // A collapsed folder with nothing but its note is still a folder the model
  // should hear about, so "no files" needs the notes to be absent too.
  if (totalFiles === 0 && hiddenFiles === 0 && listings.every((l) => !l.note)) {
    return { toolCallId, content: `No files found in ${scope}.` };
  }

  const blocks: string[] = [];
  let shown = 0;
  for (const listing of listings) {
    const { dir, files } = listing;
    const room = Math.max(0, LIST_MAX_FILES - shown);
    const visible = files.slice(0, room);
    shown += visible.length;
    const omitted = files.length - visible.length;
    const body = visible.length
      ? visible.map((f) => `  ${f}`).join("\n")
      : omitted > 0 || listing.collapsed
        ? ""
        : "  (empty)";
    blocks.push(
      [dir, noteLine(listing), body, omitted > 0 ? `  [... ${omitted} more file(s) here ...]` : ""]
        .filter(Boolean)
        .join("\n"),
    );
  }

  const dirCount = listings.length;
  const header =
    `${totalFiles} file${totalFiles === 1 ? "" : "s"} in ${dirCount} folder${dirCount === 1 ? "" : "s"} under ${scope} ` +
    "(a file's full path is its folder line + \"/\" + its filename):";
  const trailer =
    shown < totalFiles
      ? `\n\n[... ${totalFiles - shown} file(s) not shown — pass 'folder' to list one volume at a time ...]`
      : "";
  // Reported, not hidden: a listing that quietly lost three folders reads as
  // "the project has no old drafts", and the model then tells the author so.
  const fence =
    hiddenFiles > 0
      ? `\n\n[${hiddenFiles} file${hiddenFiles === 1 ? "" : "s"} in ${hiddenDirs} folder${hiddenDirs === 1 ? "" : "s"} marked deprecated in its index.md ${hiddenDirs === 1 ? "was" : "were"} not listed — those folders are not consulted unless the author points at them.]`
      : "";
  return { toolCallId, content: `${header}\n\n${blocks.join("\n")}${trailer}${fence}` };
}

// ─── search_text ─────────────────────────────────────────────────────────────
