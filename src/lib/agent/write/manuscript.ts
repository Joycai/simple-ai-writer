import { isChapterFile, normalizeChapterFileName, parentDir } from "../../context/outline";
import { isFolderNoteFile } from "../../fs/folderNote";
import { readFile } from "../../fs/fileio";
import { readDirRecursive, type FileNode } from "../../project";
import { modifiedAt } from "../../fs/modified";
import { backlinksOf } from "../../fs/links";
import { changeAfterWrite, changeOf } from "../backup";
import { countLines } from "../editApply";
import type { DeleteEntry, ToolContext } from "../registry";
import { isStrictDescendant, normalizePathSegments, resolveWorkspacePath, baseName } from "../../paths";
import type { ToolResult } from "../tools";
import { nextProposalSeq } from "./shared";
import { manuscriptTarget, statEntry, reportDecision, createdMap } from "./manuscriptReceipt";
export { statEntry, reportDecision, appliedReceipt } from "./manuscriptReceipt";
export {
  proposeEditTool,
  rewriteLinesTool,
  insertLinesTool,
  insertReceipt,
  appendFileTool,
  rewriteDocumentTool,
} from "./manuscriptEdit";

/**
 * Manuscript proposals (L2 — approval required): create / copy / move / delete, `propose_edit`, `rewrite_lines`, `insert_lines`, `rewrite_document`, and the applied-region receipt.
 *
 * Part of the L1/L2 write tools, split out of `writeTools.ts` by section
 * (docs/feature/code-structure-plan.md P6); `writeTools.ts` re-exports the
 * tools, so importers keep one address. The policy every handler follows is
 * in that file's header.
 */




// ─── Manuscript proposals (L2 — approval required) ───────────────────────────


export async function createChapterTool(
  toolCallId: string,
  args: { path?: string; content?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "create_chapter", args.path, ctx);
  if ("refusal" in target) return target.refusal;
  if (typeof args.content !== "string") {
    return { toolCallId, content: "Error: 'content' argument is required (may be an empty string)." };
  }

  // A path the model wrote without an extension would land as a file the
  // outline does not recognise as a chapter, so normalise it up front and tell
  // the model what the file will actually be called.
  const dir = parentDir(target.path);
  const name = normalizeChapterFileName(target.path.slice(dir.length + 1));
  if (!isChapterFile(name)) {
    // The one .md that is not a chapter gets its own sentence: the generic
    // refusal would tell the model that index.md "must end in .md".
    return {
      toolCallId,
      content: isFolderNoteFile(name)
        ? `Error: "${name}" is a folder note (the folder's own description), not a chapter — create it with create_file.`
        : `Error: "${name}" is not a manuscript file — chapters must end in .md, .markdown or .txt.`,
    };
  }
  const path = `${dir}/${name}`;

  if (await statEntry(path)) {
    return {
      toolCallId,
      content: `Error: "${name}" already exists. Use propose_edit to change it, or pick another name.`,
    };
  }

  const decision = await ctx.requestApproval!({
    kind: "create",
    id: `create-${nextProposalSeq()}`,
    path,
    content: args.content,
    reason: args.reason?.trim() || undefined,
  });
  const done = `Created ${path}.` + (decision.approved ? await createdMap(path) : "");
  return reportDecision(
    toolCallId, decision, done,
    decision.approved ? { change: await changeAfterWrite({ projectPath: ctx.projectPath, path }) } : undefined,
  );
}

/**
 * Create a file of any type — the general-purpose counterpart to
 * `create_chapter`, for everything the outline should NOT treat as a chapter
 * (notes, data files, config). The extension is therefore *required* rather
 * than defaulted: a bare name here means the model has not decided what kind
 * of file it is making, and silently appending `.md` would quietly turn data
 * into a chapter.
 */
export async function createFileTool(
  toolCallId: string,
  args: { path?: string; content?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "create_file", args.path, ctx);
  if ("refusal" in target) return target.refusal;
  if (typeof args.content !== "string") {
    return { toolCallId, content: "Error: 'content' argument is required (may be an empty string)." };
  }

  const dir = parentDir(target.path);
  const name = target.path.slice(dir.length + 1);
  // The two refusals are different problems and deserve different words: a
  // dotfile is unsupported by design (hidden from the tree, invisible to the
  // author), a bare name means the model has not decided what it is making.
  if (name.startsWith(".")) {
    return {
      toolCallId,
      content: `Error: "${name}" is a hidden file (dotfile) — those are not shown in the project tree and cannot be created here. Pick a visible filename.`,
    };
  }
  if (!/^[^.].*\.[^./\\]+$/.test(name)) {
    return {
      toolCallId,
      content:
        `Error: "${name}" has no file extension. Give the full filename (e.g. 大纲.md, 人物表.csv, 配置.json) — ` +
        "or use create_chapter for manuscript text, which defaults to .md.",
    };
  }

  if (await statEntry(target.path)) {
    return {
      toolCallId,
      content: `Error: "${name}" already exists. Use propose_edit or rewrite_document to change it, or pick another name.`,
    };
  }

  const decision = await ctx.requestApproval!({
    kind: "create",
    id: `create-${nextProposalSeq()}`,
    path: target.path,
    content: args.content,
    reason: args.reason?.trim() || undefined,
  });
  const done = `Created ${target.path}.` + (decision.approved ? await createdMap(target.path) : "");
  return reportDecision(
    toolCallId, decision, done,
    decision.approved
      ? { change: await changeAfterWrite({ projectPath: ctx.projectPath, path: target.path }) }
      : undefined,
  );
}

/** Create an empty folder — a volume, a materials directory, any grouping. */
export async function createDirectoryTool(
  toolCallId: string,
  args: { path?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "create_directory", args.path, ctx);
  if ("refusal" in target) return target.refusal;

  if (await statEntry(target.path)) {
    return { toolCallId, content: `Error: something already exists at "${target.path}".` };
  }

  const decision = await ctx.requestApproval!({
    kind: "create",
    id: `create-${nextProposalSeq()}`,
    path: target.path,
    content: "",
    isDir: true,
    reason: args.reason?.trim() || undefined,
  });
  return reportDecision(toolCallId, decision, `Created folder ${target.path}.`);
}

/**
 * Duplicate a file or folder into a destination directory. The copy keeps the
 * source's name unless `new_name` renames it in the same step — a collision is
 * auto-numbered by the apply step either way, and the final path comes back on
 * the decision (`resultPath`), so the report tells the model where the copy
 * actually landed.
 */
export async function copyFileTool(
  toolCallId: string,
  args: { path?: string; dest_dir?: string; new_name?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "copy_file", args.path, ctx);
  if ("refusal" in target) return target.refusal;

  const rawDestDir = args.dest_dir?.trim();
  if (!rawDestDir) {
    return { toolCallId, content: "Error: 'dest_dir' argument is required (the folder the copy lands in)." };
  }
  const destDir = resolveWorkspacePath(ctx.projectPath, rawDestDir);
  if (!destDir) {
    return { toolCallId, content: "Error: the destination must be inside the project folder (not in .ai-writer)." };
  }

  const source = await statEntry(target.path);
  if (!source) {
    return { toolCallId, content: `Error: "${target.path}" does not exist. Check the path with list_files.` };
  }

  // Optional rename-in-the-same-step. The extension requirement mirrors
  // create_file's: a copy that silently changed or dropped its extension would
  // change what kind of file it is.
  const newName = args.new_name?.trim();
  if (newName) {
    if (!/^[^/\\]+$/.test(newName) || newName.includes("..")) {
      return { toolCallId, content: "Error: 'new_name' must be a plain name (no paths)." };
    }
    if (!source.isDir && !/^[^.].*\.[^./\\]+$/.test(newName)) {
      return {
        toolCallId,
        content: `Error: 'new_name' ("${newName}") must be the full filename including its extension — omit it to keep the source's name.`,
      };
    }
  }
  // The project root always exists but has no parent listing for statEntry to
  // find it in — accept it without stat. Anything else must be a real folder.
  if (normalizePathSegments(destDir) !== normalizePathSegments(ctx.projectPath)) {
    const dest = await statEntry(destDir);
    if (!dest?.isDir) {
      return { toolCallId, content: `Error: destination folder "${destDir}" does not exist (create_directory first), or is a file.` };
    }
  }
  if (source.isDir && (target.path === destDir || isStrictDescendant(target.path, destDir))) {
    return { toolCallId, content: "Error: cannot copy a folder into itself." };
  }

  const decision = await ctx.requestApproval!({
    kind: "copy",
    id: `copy-${nextProposalSeq()}`,
    path: target.path,
    destDir,
    ...(newName ? { newName } : {}),
    isDir: source.isDir,
    reason: args.reason?.trim() || undefined,
  });
  const landed = decision.approved ? (decision.resultPath ?? destDir) : destDir;
  return reportDecision(toolCallId, decision, `Copied ${target.path} to ${landed}.`);
}

export async function moveChapterTool(
  toolCallId: string,
  args: { path?: string; new_path?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "move_chapter", args.path, ctx);
  if ("refusal" in target) return target.refusal;

  if (!args.new_path?.trim()) {
    return { toolCallId, content: "Error: 'new_path' argument is required (the full destination path)." };
  }
  const dest = resolveWorkspacePath(ctx.projectPath, args.new_path.trim());
  if (!dest) {
    return { toolCallId, content: "Error: the destination must also be inside the project folder (not in .ai-writer)." };
  }

  const source = await statEntry(target.path);
  if (!source) {
    return { toolCallId, content: `Error: "${target.path}" does not exist. Check the path with list_files.` };
  }

  // Only a manuscript file gets its extension defaulted; for any other file a
  // bare destination is refused rather than silently rewritten into `.md` —
  // that would change what kind of file it is (数据.csv moved to 数据 must not
  // become 数据.md). A volume folder keeps its bare name.
  const destDir = parentDir(dest);
  const destName = dest.slice(destDir.length + 1);
  const sourceName = baseName(target.path) ?? "";
  let destLeaf = destName;
  if (!source.isDir) {
    if (isChapterFile(sourceName)) {
      destLeaf = normalizeChapterFileName(destName);
    } else if (!destName.includes(".")) {
      return {
        toolCallId,
        content:
          `Error: the destination "${destName}" has no file extension, and "${sourceName}" is not a manuscript file, so nothing is appended for you. ` +
          "Give the full destination filename including its extension.",
      };
    }
  }
  const newPath = source.isDir ? dest : `${destDir}/${destLeaf}`;

  if (newPath === target.path) {
    return { toolCallId, content: "Error: the destination is the same as the source." };
  }
  if (await statEntry(newPath)) {
    return { toolCallId, content: `Error: "${newPath}" already exists — moving there would overwrite it.` };
  }
  if (isStrictDescendant(target.path, newPath)) {
    return { toolCallId, content: "Error: cannot move a folder into itself." };
  }

  const decision = await ctx.requestApproval!({
    kind: "move",
    id: `move-${nextProposalSeq()}`,
    path: target.path,
    newPath,
    isDir: source.isDir,
    reason: args.reason?.trim() || undefined,
  });
  return reportDecision(toolCallId, decision, `Moved ${target.path} to ${newPath}.`);
}

export async function deleteChapterTool(
  toolCallId: string,
  args: { path?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "delete_chapter", args.path, ctx);
  if ("refusal" in target) return target.refusal;

  const reason = args.reason?.trim();
  if (!reason) {
    return { toolCallId, content: "Error: 'reason' argument is required — the author decides on the card, and needs to know why." };
  }

  const stat = await statEntry(target.path);
  if (!stat) {
    return { toolCallId, content: `Error: "${target.path}" does not exist. Check the path with list_files.` };
  }
  if (stat.isDir) {
    return {
      toolCallId,
      content:
        "Error: delete_chapter removes a single chapter file, not a volume folder — use delete_directory for a whole folder (it needs its own approval).",
    };
  }

  let chars = 0;
  let lines = 0;
  let excerpt: string | undefined;
  // Kept whole for the log's record: the file is gone once this is approved,
  // and the record is the only place its text is still shown.
  let body: string | undefined;
  try {
    body = await readFile(target.path);
    chars = body.length;
    lines = countLines(body);
    excerpt = body.slice(0, DELETE_EXCERPT_CHARS);
  } catch {
    // Unreadable but listed — still proposable; the card just cannot size it.
  }
  // 「最后改于 8 月 3 日」 (1c): the abandoned draft or this morning's work.
  const modifiedMs = await modifiedAt(target.path);

  // Costs a pass over the workspace, and a deletion is rare enough to pay for
  // it: this is the only question on the card that cannot be answered once the
  // file is gone.
  const links = await backlinksOf(ctx.projectPath, [target.path]);

  const decision = await ctx.requestApproval!({
    kind: "delete",
    id: `delete-${nextProposalSeq()}`,
    path: target.path,
    chars,
    lines,
    excerpt,
    ...(modifiedMs !== undefined ? { modifiedAt: modifiedMs } : {}),
    backlinks: links.byTarget.get(target.path) ?? [],
    ...(links.complete ? {} : { backlinksPartial: true as const }),
    reason,
  });
  return reportDecision(
    toolCallId,
    decision,
    `Deleted ${target.path}. It was moved to .ai-writer/backups and can be restored.`,
    decision.approved
      ? {
          change: changeOf({
            projectPath: ctx.projectPath,
            path: target.path,
            before: body ?? "",
            backupPath: decision.backupPath,
          }),
        }
      : undefined,
  );
}

/**
 * Opening text kept on a file's delete card.
 *
 * Enough to recognise the file by — the first heading and a paragraph or two.
 * The decision is "is this the thing I meant", not "is every line of it
 * expendable", and the file is still on disk while the card waits.
 */
const DELETE_EXCERPT_CHARS = 600;

/**
 * Names listed on a folder's delete card before it says "and N more".
 *
 * `fileCount` carries the true total, so the list is allowed to be a sample —
 * but a sample of nothing is what the card shows today, and "12 个文件" is not
 * something an author can check.
 */
const DELETE_FILES_LISTED = 50;

/**
 * Files read to size them before the folder card gives up on a total.
 *
 * Sizing means reading, and a folder someone has pasted a library into is not
 * worth the wait — past this the card leads with the file count alone, which
 * is what it did before any of this existed.
 */
const DELETE_SIZE_MAX_FILES = 200;

/** Files inside a directory tree, recursively — the number the delete card leads with. */
export function countFiles(nodes: FileNode[]): number {
  let n = 0;
  for (const node of nodes) {
    n += node.is_dir ? countFiles(node.children ?? []) : 1;
  }
  return n;
}

/** Sub-folders inside it — 「含 1 个子文件夹」 is how deep the deletion goes. */
function countDirs(nodes: FileNode[]): number {
  let n = 0;
  for (const node of nodes) {
    if (node.is_dir) n += 1 + countDirs(node.children ?? []);
  }
  return n;
}

/**
 * Paths inside the tree, folder-relative, depth-first, stopping at `limit`.
 *
 * Folder-relative rather than project-relative because every entry would
 * otherwise repeat the folder the card's header already names.
 */
function listFiles(nodes: FileNode[], limit: number, prefix = ""): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (out.length >= limit) break;
    const rel = prefix ? `${prefix}/${node.name}` : node.name;
    if (node.is_dir) out.push(...listFiles(node.children ?? [], limit - out.length, rel));
    else out.push(rel);
  }
  return out;
}

/**
 * Propose deleting a whole folder. The heavyweight counterpart to
 * `delete_chapter`: the blast radius is every file inside, so the proposal
 * carries a recursive file count for the card to lead with, and the kind
 * ("delete") keeps it permanently outside 本次都批准 grants — every folder
 * deletion is its own card, every time. On approval the whole directory is
 * renamed into `.ai-writer/backups`, so it stays recoverable as one piece.
 */
export async function deleteDirectoryTool(
  toolCallId: string,
  args: { path?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "delete_directory", args.path, ctx);
  if ("refusal" in target) return target.refusal;

  const reason = args.reason?.trim();
  if (!reason) {
    return { toolCallId, content: "Error: 'reason' argument is required — the author decides on the card, and needs to know why." };
  }

  // isWorkspacePath accepts the project root itself; deleting it is not a
  // proposal, it is the workspace.
  if (!isStrictDescendant(ctx.projectPath, target.path)) {
    return { toolCallId, content: "Error: cannot delete the project folder itself." };
  }

  const stat = await statEntry(target.path);
  if (!stat) {
    return { toolCallId, content: `Error: "${target.path}" does not exist. Check the path with list_files.` };
  }
  if (!stat.isDir) {
    return { toolCallId, content: "Error: delete_directory removes a folder — for a single file use delete_chapter." };
  }

  let fileCount = 0;
  let dirCount = 0;
  let totalChars = 0;
  let entries: DeleteEntry[] | undefined;
  let partial = false;
  try {
    const tree = await readDirRecursive(target.path);
    fileCount = countFiles(tree);
    dirCount = countDirs(tree);
    const paths = listFiles(tree, Number.MAX_SAFE_INTEGER);
    const sized = paths.length <= DELETE_SIZE_MAX_FILES;
    const links = await backlinksOf(
      ctx.projectPath,
      sized ? paths.map((rel) => `${target.path}/${rel}`) : [],
    );
    partial = !links.complete;
    const measured: DeleteEntry[] = [];
    for (const rel of paths.slice(0, sized ? paths.length : DELETE_FILES_LISTED)) {
      const abs = `${target.path}/${rel}`;
      let chars = 0;
      if (sized) {
        try {
          chars = (await readFile(abs)).length;
        } catch {
          // Unreadable: it still goes, and the row still names it.
        }
      }
      totalChars += chars;
      const backlinks = links.byTarget.get(abs) ?? [];
      measured.push({ path: rel, chars, ...(backlinks.length ? { backlinks } : {}) });
    }
    // Biggest first: what an author checks a bulk deletion against is whether
    // something *large* is in it, and a name they do not recognise at the top
    // is the whole point of the list.
    measured.sort((a, b) => b.chars - a.chars);
    entries = measured.slice(0, DELETE_FILES_LISTED);
  } catch {
    // Unlistable but present — still proposable; the card just cannot size it.
  }

  const decision = await ctx.requestApproval!({
    kind: "delete",
    id: `delete-${nextProposalSeq()}`,
    path: target.path,
    chars: totalChars,
    isDir: true,
    fileCount,
    dirCount,
    entries,
    ...(partial ? { backlinksPartial: true as const } : {}),
    reason,
  });
  return reportDecision(
    toolCallId,
    decision,
    `Deleted the folder ${target.path} (${fileCount} file(s)). It was moved to .ai-writer/backups and can be restored as a whole.`,
  );
}

// ─── the applied-region receipt ──────────────────────────────────────────────
