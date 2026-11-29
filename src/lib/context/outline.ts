/**
 * Book spine ("大纲书脊") — the authoritative chapter *order* that the outline
 * view lets the author arrange and that the continuation/memory system reads to
 * know "what came before this chapter".
 *
 * The order is an *overlay*, not a rigid list: `.ai-writer/outline.json` records
 * a per-volume ordering of chapter paths, but the filesystem stays the source of
 * truth for existence. Files present on disk but missing from the manifest are
 * appended in natural (numeric-aware) order; manifest entries whose file is gone
 * are dropped. So creating/deleting a chapter outside the outline UI never
 * breaks the ordering — new files just land at the end in a sensible spot.
 *
 * A "volume" is a book: top-level chapter files in the workspace root form a
 * default volume (relPath `""`), and each folder — at any depth — is its own
 * volume holding its direct chapter files. Continuation memory is resolved
 * strictly within the active chapter's volume (see ./bookContext).
 *
 * Only the volumes and chapters the author put in the library count: the
 * spine carries the 文库成员表 (`members`, see ./library), and
 * `resolveVolumes` — what 续写 and the AI panel read — filters by it.
 */

import { readFile, writeFile, makeDir, fileExists } from "../fs/fileio";
import { isFolderNoteFile } from "../fs/folderNote";
import { ASSETS_DIR } from "../image/assets";
import { projectRelativePath } from "./memory";
import { isWorkspaceInstructionsPath } from "./workspaceInstructions";
import {
  addDoc, applyMembers, emptyMembers, inferLegacyMembers, isDocMember, parseMembers, parentRel,
  type LibraryMembers,
} from "./library";
import { baseName, dirName, toPosixPath } from "../paths";
import type { FileNode } from "../project";

export interface Chapter {
  /** File basename (display). */
  name: string;
  /** Absolute path — matches fileTree nodes and activeFilePath. */
  path: string;
  /** Project-relative path, forward slashes — the spine + memory key. */
  relPath: string;
}

/**
 * A non-chapter file living in a volume's folder (image, PDF, spreadsheet…).
 * Purely a display-layer concept for the library view: resources never enter
 * the spine, bookContext, or any AI context assembly.
 */
export interface ResourceFile {
  /** File basename (display). */
  name: string;
  /** Absolute path — matches fileTree nodes and activeFilePath. */
  path: string;
  /** Project-relative path, forward slashes. */
  relPath: string;
}

export interface Volume {
  name: string;
  /** Absolute folder path. */
  path: string;
  /** Project-relative folder path (forward slashes) — the spine key. */
  relPath: string;
  chapters: Chapter[];
  /** Direct non-chapter files of this folder, natural-sorted. */
  resources: ResourceFile[];
  /**
   * Set by `applyMembers`: true when the folder is in the library only through
   * individually picked docs (its column shows those alone, no resources).
   */
  partial?: boolean;
}

/** Author-set chapter status (only "writing" for now; absence means done). */
type ChapterStatus = "writing";

export interface BookSpine {
  version: 1;
  /** volume relPath → ordered chapter relPaths. */
  order: Record<string, string[]>;
  /** chapter relPath → status; absent entries are treated as done. */
  status?: Record<string, ChapterStatus>;
  /**
   * Ordered volume relPaths — the same overlay semantics as `order`: listed
   * volumes first, unlisted ones appended in filesystem-traversal order, gone
   * ones dropped. Absent in pre-existing files (volumes then keep traversal
   * order, which is what they always had).
   */
  volumes?: string[];
  /**
   * The 文库成员表 — which folders / docs are in the library at all. Always
   * present on a spine returned by `loadSpine` (inferred for files written
   * before it existed); a missing spine means an empty library.
   */
  members?: LibraryMembers;
}

const CHAPTER_EXTS = ["md", "markdown", "txt"];

/**
 * Manuscript files count as chapters; images / other files don't — and neither
 * does a folder's own `index.md`, the folder note (`lib/fs/folderNote`): it
 * describes the volume, it is not chapter zero of it, and letting it into the
 * spine would feed it to 续写 as the previous chapter.
 */
export function isChapterFile(name: string): boolean {
  if (isFolderNoteFile(name)) return false;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return CHAPTER_EXTS.includes(ext);
}

/**
 * A chapter filename as it should land on disk. A name the author (or the
 * agent) typed without an extension gets `.md` — an extensionless file would
 * not be recognised as a chapter by `isChapterFile` and would silently vanish
 * from the outline.
 */
export function normalizeChapterFileName(name: string): string {
  const trimmed = name.trim();
  return trimmed.includes(".") ? trimmed : `${trimmed}.md`;
}

/** Strip a chapter file's extension for display / labeling. */
export function chapterTitle(ch: Chapter): string {
  return ch.name.replace(/\.(md|markdown|txt)$/i, "");
}

/** Numeric-aware comparison so 第2章 < 第10章 and 6-1 < 6-2 < 7. */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

// ─── Volume grouping ─────────────────────────────────────────────────────────

/**
 * Group the workspace's manuscript files into volumes, recursively from the
 * project root. Order here is the raw fileTree order (byte-sorted by the
 * backend), parents before their subfolders; `applySpine` imposes the real
 * order afterward.
 *
 * Chapter files directly in the root form a default volume with relPath `""` —
 * a key no directory can produce, so it never collides with a real volume. A
 * project whose files still live under a `writing/` folder (the pre-freeform
 * layout) groups to the same relPaths as before (`"writing"`, `"writing/卷二"`),
 * which is what keeps an old `outline.json` valid with no migration.
 *
 * `assets/` folders are skipped entirely — they hold a document's
 * illustrations, and every illustrated chapter would otherwise sprout a fake
 * volume beside itself. `.ai-writer` never appears in the tree (the backend
 * skips dotfiles).
 */
export function groupVolumes(fileTree: FileNode[], projectPath: string): Volume[] {
  const rel = (p: string) => projectRelativePath(projectPath, p) ?? toPosixPath(p);
  const toChapter = (c: FileNode): Chapter => ({ name: c.name, path: c.path, relPath: rel(c.path) });
  const isManuscript = (file: FileNode) => isChapterFile(file.name) && !isWorkspaceInstructionsPath(projectPath, file.path);
  const chaptersOf = (nodes: FileNode[]): Chapter[] =>
    nodes.filter((c) => !c.is_dir && isManuscript(c)).map(toChapter);
  const resourcesOf = (nodes: FileNode[]): ResourceFile[] =>
    nodes
      .filter((c) => !c.is_dir && !isManuscript(c))
      .map((c): ResourceFile => ({ name: c.name, path: c.path, relPath: rel(c.path) }))
      .sort((a, b) => naturalCompare(a.name, b.name));

  const volumes: Volume[] = [];

  // Root-level files → one default volume keyed "" (the project root is not a
  // directory entry, so projectRelativePath can't name it). Resources alone
  // are enough to make it show — a folder of reference images is still a
  // collection worth seeing in the library.
  const rootFiles = chaptersOf(fileTree);
  const rootResources = resourcesOf(fileTree);
  if (rootFiles.length > 0 || rootResources.length > 0) {
    const rootName = baseName(projectPath);
    volumes.push({ name: rootName, path: projectPath, relPath: "", chapters: rootFiles, resources: rootResources });
  }

  // Every folder, at any depth → its own volume of its direct chapter files
  // (empty ones included, so freshly-created volumes show up as drop targets
  // and can be deleted while empty).
  const walk = (nodes: FileNode[]) => {
    for (const child of nodes) {
      if (!child.is_dir || child.name === ASSETS_DIR) continue;
      const children = child.children ?? [];
      volumes.push({
        name: child.name,
        path: child.path,
        relPath: rel(child.path),
        chapters: chaptersOf(children),
        resources: resourcesOf(children),
      });
      walk(children);
    }
  };
  walk(fileTree);

  return volumes;
}

/** Directory portion of a path — the path itself when it has no directory. */
export function parentDir(path: string): string {
  return dirName(path) || path;
}

/**
 * Impose the spine's order on grouped volumes: manifest order first (skipping
 * entries whose file vanished), then any un-listed files appended in natural
 * order. With no spine entry for a volume, everything falls back to natural sort.
 * The volume *list* itself is ordered by `spine.volumes` with the same overlay
 * semantics (listed → that order; unlisted → appended in traversal order).
 */
export function applySpine(volumes: Volume[], spine: BookSpine | null): Volume[] {
  return orderVolumes(volumes, spine?.volumes).map((vol) => {
    const wanted = spine?.order[vol.relPath];
    const natural = [...vol.chapters].sort((a, b) => naturalCompare(a.name, b.name));
    if (!wanted || wanted.length === 0) return { ...vol, chapters: natural };

    const byRel = new Map(vol.chapters.map((c) => [c.relPath, c]));
    const ordered: Chapter[] = [];
    const used = new Set<string>();
    for (const rp of wanted) {
      const c = byRel.get(rp);
      if (c && !used.has(rp)) { ordered.push(c); used.add(rp); }
    }
    const rest = natural.filter((c) => !used.has(c.relPath));
    return { ...vol, chapters: [...ordered, ...rest] };
  });
}

/** Order the volume list by the manifest overlay (see applySpine). */
function orderVolumes(volumes: Volume[], wanted: string[] | undefined): Volume[] {
  if (!wanted || wanted.length === 0) return volumes;
  const byRel = new Map(volumes.map((v) => [v.relPath, v]));
  const ordered: Volume[] = [];
  const used = new Set<string>();
  for (const rel of wanted) {
    const vol = byRel.get(rel);
    if (vol && !used.has(rel)) { ordered.push(vol); used.add(rel); }
  }
  return [...ordered, ...volumes.filter((v) => !used.has(v.relPath))];
}

/**
 * Capture the current order of resolved volumes as a spine (for persistence),
 * carrying over the previous spine's chapter status map when given.
 */
export function spineFromVolumes(volumes: Volume[], prev?: BookSpine | null): BookSpine {
  const order: Record<string, string[]> = {};
  for (const vol of volumes) order[vol.relPath] = vol.chapters.map((c) => c.relPath);
  const spine: BookSpine = { version: 1, order, volumes: volumes.map((v) => v.relPath) };
  if (prev?.status && Object.keys(prev.status).length > 0) spine.status = { ...prev.status };
  spine.members = prev?.members ? cloneMembers(prev.members) : emptyMembers();
  return spine;
}

function cloneMembers(m: LibraryMembers): LibraryMembers {
  return { folders: [...m.folders], docs: [...m.docs], exclude: [...m.exclude] };
}

/**
 * Rewrite every path in a spine after `oldRel` moved to `newRel` — a file or
 * a folder, anywhere. Path-segment aware: `卷一` rewrites `卷一/a.md` but not
 * `卷一续/a.md`. Covers the order (keys and values), the volume order, the
 * status map and the library members, so a rename keeps a document's place,
 * its 在写 mark and its membership. Renaming the root ("") is meaningless and
 * returns the spine untouched.
 *
 * Whatever the spine still says about the destination is a leftover: a move
 * never lands on an occupied path, so an entry at or under `newRel` names a
 * file or folder deleted outside the library (deletes are not hooked). Those
 * go first — otherwise a stale 在写 mark, order list or whole-folder membership
 * would be inherited by whatever now takes the name.
 */
export function rewritePathInSpine(spine: BookSpine, oldRel: string, newRel: string): BookSpine {
  if (!oldRel || oldRel === newRel) return spine;
  const under = (rel: string, root: string) => rel === root || rel.startsWith(root + "/");
  const stale = (rel: string) => under(rel, newRel) && !under(rel, oldRel);
  const rewrite = (rel: string): string => (under(rel, oldRel) ? newRel + rel.slice(oldRel.length) : rel);
  const rewriteAll = (list: string[]) => [...new Set(list.filter((r) => !stale(r)).map(rewrite))];

  const order: Record<string, string[]> = {};
  for (const [volRel, chapters] of Object.entries(spine.order)) {
    if (!stale(volRel)) order[rewrite(volRel)] = rewriteAll(chapters);
  }
  const next: BookSpine = { version: 1, order };
  if (spine.volumes) next.volumes = rewriteAll(spine.volumes);
  if (spine.status && Object.keys(spine.status).length > 0) {
    const status: Record<string, ChapterStatus> = {};
    for (const [rel, st] of Object.entries(spine.status)) {
      if (!stale(rel)) status[rewrite(rel)] = st;
    }
    next.status = status;
  }
  if (spine.members) {
    next.members = {
      folders: rewriteAll(spine.members.folders),
      docs: rewriteAll(spine.members.docs),
      exclude: rewriteAll(spine.members.exclude),
    };
  }
  return next;
}

/**
 * A file or folder moved from `oldRel` to `newRel`: rewrite its paths, and keep
 * a chapter that was in the library in it wherever it lands — moving it from a
 * whole-member folder into a folder that isn't one would otherwise drop it
 * (its membership came from the folder, not its own entry). Only chapters:
 * a resource or a subfolder has no per-item membership to carry. An excluded
 * chapter stays excluded wherever it goes ("was out, stays out"). Entries the
 * move made contradictory (a picked doc now inside a whole member, an
 * exclusion now outside one) are dropped.
 */
export function moveInSpine(spine: BookSpine, oldRel: string, newRel: string, isChapter: boolean): BookSpine {
  const next = rewritePathInSpine(spine, oldRel, newRel);
  if (!next.members || next === spine) return next;
  let members = next.members;
  if (isChapter && spine.members && isDocMember(spine.members, oldRel) && !isDocMember(members, newRel)) {
    members = addDoc(members, newRel);
  }
  const whole = new Set(members.folders);
  next.members = {
    folders: members.folders,
    docs: members.docs.filter((r) => !whole.has(parentRel(r))),
    exclude: members.exclude.filter((r) => whole.has(parentRel(r))),
  };
  return next;
}

// ─── Persistence ─────────────────────────────────────────────────────────────

function spinePath(projectPath: string): string {
  return `${toPosixPath(projectPath)}/.ai-writer/outline.json`;
}

/** Load the book spine, or null when absent / invalid. Never throws. */
export async function loadSpine(projectPath: string): Promise<BookSpine | null> {
  try {
    const p = spinePath(projectPath);
    if (!(await fileExists(p))) return null;
    const parsed = JSON.parse(await readFile(p));
    if (!parsed || typeof parsed !== "object" || typeof parsed.order !== "object") return null;
    const spine: BookSpine = { version: 1, order: parsed.order as Record<string, string[]> };
    if (parsed.status && typeof parsed.status === "object") {
      spine.status = parsed.status as Record<string, ChapterStatus>;
    }
    if (Array.isArray(parsed.volumes)) {
      spine.volumes = (parsed.volumes as unknown[]).map(String);
    }
    // Written before the library was curated → the volumes the author was
    // arranging join; from the next save on, the members are explicit.
    spine.members = parseMembers(parsed.members) ?? inferLegacyMembers(spine.order);
    return spine;
  } catch {
    return null;
  }
}

export async function saveSpine(projectPath: string, spine: BookSpine): Promise<void> {
  const p = spinePath(projectPath);
  await makeDir(dirName(p));
  await writeFile(p, JSON.stringify(spine, null, 2) + "\n");
}

/**
 * Whether two spines say the same thing. Not a raw JSON.stringify: loadSpine
 * and rewritePathInSpine build their objects in different key orders, and an
 * empty status map means the same as none.
 */
export function sameSpine(a: BookSpine, b: BookSpine): boolean {
  const canon = (x: BookSpine) => {
    const status = x.status && Object.keys(x.status).length > 0 ? x.status : undefined;
    const sortKeys = <T,>(o: Record<string, T> | undefined) =>
      o && Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
    return JSON.stringify([sortKeys(x.order), x.volumes ?? null, sortKeys(status) ?? null, x.members ?? null]);
  };
  return canon(a) === canon(b);
}

/**
 * Apply a move to the persisted spine (see moveInSpine). Called by
 * `projectStore.moveEntry` — the one path the file tree, the library and the
 * agent all move through — so a rename anywhere keeps order, 在写 and library
 * membership. No spine on disk → nothing to rewrite, and none is created.
 * Returns whether the file was rewritten.
 */
export async function moveInSpineOnDisk(
  projectPath: string, oldRel: string, newRel: string, isChapter: boolean,
): Promise<boolean> {
  const spine = await loadSpine(projectPath);
  if (!spine) return false;
  const next = moveInSpine(spine, oldRel, newRel, isChapter);
  // Most moves touch nothing the spine records (an image, a stray note) —
  // those neither write the file nor make the library reload.
  if (sameSpine(next, spine)) return false;
  await saveSpine(projectPath, next);
  return true;
}

/**
 * Change the library members on disk, creating the spine if there is none —
 * for surfaces other than the library view (the AI panel's 加入文库), which
 * holds no spine of its own. Callers bump `projectStore.spineRev` after.
 */
export async function updateMembersOnDisk(
  projectPath: string, change: (members: LibraryMembers) => LibraryMembers,
): Promise<void> {
  const spine = (await loadSpine(projectPath)) ?? { version: 1, order: {} };
  await saveSpine(projectPath, { ...spine, members: change(spine.members ?? emptyMembers()) });
}

/**
 * The library as 续写 and the AI panel see it: group, keep the members, apply
 * the persisted order. No spine means nothing was ever put in the library.
 */
export async function resolveVolumes(projectPath: string, fileTree: FileNode[]): Promise<Volume[]> {
  const spine = await loadSpine(projectPath);
  return libraryVolumes(groupVolumes(fileTree, projectPath), spine);
}

/** The members of grouped volumes, in spine order (see resolveVolumes). */
export function libraryVolumes(grouped: Volume[], spine: BookSpine | null): Volume[] {
  return applySpine(applyMembers(grouped, spine?.members ?? emptyMembers()), spine);
}

// ─── Chapter neighbourhood ───────────────────────────────────────────────────

export interface ChapterContext {
  volume: Volume;
  index: number;
  /** Chapters before the current one, in story order. */
  prior: Chapter[];
  /** Immediately preceding chapter, or null when this is the first. */
  prev: Chapter | null;
  current: Chapter;
}

/** Locate a chapter (by project-relative path) and its position in its volume. */
export function findChapterContext(volumes: Volume[], activeRelPath: string): ChapterContext | null {
  for (const vol of volumes) {
    const idx = vol.chapters.findIndex((c) => c.relPath === activeRelPath);
    if (idx >= 0) {
      return {
        volume: vol,
        index: idx,
        prior: vol.chapters.slice(0, idx),
        prev: idx > 0 ? vol.chapters[idx - 1] : null,
        current: vol.chapters[idx],
      };
    }
  }
  return null;
}
