/**
 * Entity gallery: the images.md format (parse/serialize/mutate) and avatar
 * replacement. Text descriptions keep galleries useful for text-only models.
 */

import { fileExists, readDir, readFile, removeFile, renamePath, statPath, writeBinaryFile, writeFile } from "../fs/fileio";
import { safeAssetName } from "../image/assets";
import { normalizePathSegments } from "../paths";
import { withLoreImageDestination } from "./avatarDraft";

/** One images.md entry: the file, its description, and its image slot. */
interface ImageEntry {
  file: string;
  desc: string;
  /** Image slot of the category's type schema; null when unclassified. */
  slot: string | null;
}

/** `slot: portrait` as the block's first line — see `parseImagesMd`. */
const SLOT_LINE_RE = /^slot:\s*(.+?)\s*$/i;

/**
 * Parse an `images.md` body where each `## <filename>` heading marks an image
 * and the following lines (until the next heading) form its description.
 * Tolerant of leading/trailing whitespace and entries without descriptions.
 *
 * An image's **slot** rides as a `slot: <id>` line at the very start of its
 * block, before the description. Only the first line counts, so a description
 * that happens to contain "slot:" further down is left alone.
 *
 * A key line rather than a heading level or a suffix on the filename, because
 * this file is read by builds that know nothing about slots: an older app shows
 * the line as part of the description — cosmetic, nothing lost — whereas an `#`
 * grouping heading would be swallowed into the *previous* image's description,
 * and a decorated `## file [slot]` heading would corrupt the filename itself.
 */
export function parseImagesMd(raw: string): ImageEntry[] {
  const out: ImageEntry[] = [];
  let current: { file: string; desc: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const lines = [...current.desc];
    // Leading blank lines may precede the slot line; skip them to find it.
    let at = 0;
    while (at < lines.length && lines[at].trim() === "") at++;
    let slot: string | null = null;
    const match = at < lines.length ? lines[at].match(SLOT_LINE_RE) : null;
    if (match) {
      slot = match[1].trim() || null;
      lines.splice(0, at + 1);
    }
    out.push({ file: current.file, desc: lines.join("\n").trim(), slot });
  };
  for (const line of raw.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      flush();
      current = { file: heading[1].trim(), desc: [] };
    } else if (current) {
      current.desc.push(line);
    }
  }
  flush();
  return out;
}

/**
 * Serialize a list of image entries to the `## file` + description body format
 * consumed by parseImagesMd. Empty list → empty string (caller decides whether
 * to write or delete the file).
 */
export function serializeImagesMd(
  images: { file: string; desc: string; slot?: string | null }[],
): string {
  if (!images.length) return "";
  const blocks = images.map(({ file, desc, slot }) => {
    const lines = [`## ${file}`];
    if (slot) lines.push(`slot: ${slot}`);
    const body = desc.trim();
    if (body) lines.push(body);
    return lines.join("\n");
  });
  return blocks.join("\n\n") + "\n";
}

/**
 * Persist the gallery list. Writes images.md, or removes it when the list is
 * empty so we don't leave an empty header file behind.
 */
async function writeImagesMd(
  dirPath: string,
  images: ImageEntry[],
): Promise<void> {
  const path = `${dirPath}/images.md`;
  if (!images.length) {
    if (await fileExists(path)) await removeFile(path);
    return;
  }
  const temporary = `${dirPath}/.images-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serializeImagesMd(images));
    await renamePath(temporary, path);
  } catch (error) {
    await removeFile(temporary).catch(() => {});
    throw error;
  }
}

// Legacy callers pass an entry directory. Use the same destination lock as
// generation so automatic captions and manual gallery changes cannot race.
function withGalleryWrite<T>(dirPath: string, action: () => Promise<T>): Promise<T> {
  const match = /^(.*)\/\.ai-writer\/lore\/[^/]+\/[^/]+$/.exec(normalizePathSegments(dirPath));
  if (!match) return action();
  const root = match[1];
  const projectPath = !root || /^[a-z]:$/i.test(root) ? `${root}/` : root;
  return withLoreImageDestination({ projectPath, entryDir: dirPath }, action);
}

async function readImagesMdAsList(dirPath: string): Promise<ImageEntry[]> {
  try {
    const raw = await readFile(`${dirPath}/images.md`);
    return parseImagesMd(raw);
  } catch {
    return [];
  }
}

/**
 * Pick a filename that doesn't collide with anything already in the entity dir.
 *
 * Sanitised by the same rule as document assets rather than a local one: the
 * requested name is often the basename of a file the author picked on disk, so
 * on macOS it can legitimately contain `: * ? " < > |`. Written into the
 * project as-is, that repository cannot be checked out on Windows at all.
 */
async function uniqueImageName(dirPath: string, requested: string): Promise<string> {
  const safe = safeAssetName(requested, "image");
  if (!(await fileExists(`${dirPath}/${safe}`))) return safe;
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!(await fileExists(`${dirPath}/${candidate}`))) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Copy one image's bytes into the entity dir under a non-colliding name and
 * append the entry to images.md. Returns the saved filename.
 */
export async function addLoreImage(
  dirPath: string,
  requestedName: string,
  bytes: Uint8Array,
  desc = "",
  slot: string | null = null,
): Promise<string> {
  return withGalleryWrite(dirPath, async () => {
    const filename = await uniqueImageName(dirPath, requestedName);
    await writeBinaryFile(`${dirPath}/${filename}`, bytes);
    const existing = await readImagesMdAsList(dirPath);
    existing.push({ file: filename, desc, slot });
    await writeImagesMd(dirPath, existing);
    return filename;
  });
}

/** Scoped index reads let a generated candidate recover a previous interrupted save. */
export async function readGeneratedGallery(dirPath: string, projectPath: string): Promise<ImageEntry[]> {
  const path = `${dirPath}/images.md`;
  return await statPath(path, projectPath) ? parseImagesMd(await readFile(path, projectPath)) : [];
}

/** The caller holds the destination lock and supplies an immutable candidate filename. */
export async function addGeneratedLoreImage(
  dirPath: string, projectPath: string, filename: string, bytes: Uint8Array, desc: string,
): Promise<boolean> {
  if (safeAssetName(filename, "image") !== filename) throw new Error("Invalid generated gallery filename");
  const existing = await readGeneratedGallery(dirPath, projectPath);
  const alreadyListed = existing.some(entry => entry.file === filename);
  const destination = `${dirPath}/${filename}`;
  // Check the target even after an interrupted attempt. Do not follow a link
  // swapped in before retry, or rewrite bytes already present from this run.
  const info = await statPath(destination, projectPath);
  if (info?.isDir) throw new Error("The generated gallery filename is occupied by a folder");
  if (!info) {
    const temporary = `${dirPath}/.image-${crypto.randomUUID()}.tmp`;
    try {
      await writeBinaryFile(temporary, bytes);
      await renamePath(temporary, destination);
    } catch (error) {
      await removeFile(temporary).catch(() => {});
      throw error;
    }
  }
  if (alreadyListed) return false;
  await writeImagesMd(dirPath, [...existing, { file: filename, desc, slot: null }]);
  return true;
}

/** A late auto-description must not overwrite a hand-edited gallery entry. */
export async function fillGeneratedLoreDescription(
  dirPath: string, projectPath: string, file: string, expected: string, desc: string,
): Promise<boolean> {
  const images = await readGeneratedGallery(dirPath, projectPath);
  const entry = images.find(image => image.file === file);
  if (!entry || entry.desc !== expected || !desc.trim()) return false;
  entry.desc = desc;
  await writeImagesMd(dirPath, images);
  return true;
}

/**
 * Patch one image's entry — description and/or slot — in a single write.
 * Returns the updated entry, or null when the file is not listed in images.md.
 *
 * Omitted fields are carried through rather than rewritten — the same
 * discipline every facet write follows: an edit that only means to touch the
 * description must not silently unclassify the image, and vice versa.
 */
export async function updateLoreImageEntry(
  dirPath: string,
  file: string,
  patch: { desc?: string; slot?: string | null },
): Promise<ImageEntry | null> {
  return withGalleryWrite(dirPath, async () => {
    const existing = await readImagesMdAsList(dirPath);
    const idx = existing.findIndex((i) => i.file === file);
    if (idx === -1) return null;
    const next: ImageEntry = {
      ...existing[idx],
      ...("desc" in patch && patch.desc !== undefined ? { desc: patch.desc } : {}),
      ...("slot" in patch && patch.slot !== undefined ? { slot: patch.slot } : {}),
    };
    existing[idx] = next;
    await writeImagesMd(dirPath, existing);
    return next;
  });
}

/** Update one image's description. No-op if the file is not listed in images.md. */
export async function updateLoreImageDesc(
  dirPath: string,
  file: string,
  desc: string,
): Promise<void> {
  await updateLoreImageEntry(dirPath, file, { desc });
}

/**
 * Move one image into an image slot of the category's schema (or out of any, on
 * null). No-op if the file is not listed in images.md.
 */
export async function updateLoreImageSlot(
  dirPath: string,
  file: string,
  slot: string | null,
): Promise<void> {
  await updateLoreImageEntry(dirPath, file, { slot });
}

/**
 * Drop one image's entry from images.md WITHOUT touching the binary on disk.
 * Returns whether the entry was listed. The caller owns the file's fate — the
 * agent's delete tool moves it into backups, `removeLoreImage` erases it.
 */
export async function dropLoreImageEntry(dirPath: string, file: string): Promise<boolean> {
  return withGalleryWrite(dirPath, async () => {
    const existing = await readImagesMdAsList(dirPath);
    const next = existing.filter((i) => i.file !== file);
    if (next.length === existing.length) return false;
    await writeImagesMd(dirPath, next);
    return true;
  });
}

/**
 * Remove an image: drop the entry from images.md and delete the file on disk.
 * Both steps are best-effort — orphan entries or orphan files won't crash.
 */
export async function removeLoreImage(dirPath: string, file: string): Promise<void> {
  await withGalleryWrite(dirPath, async () => {
    const existing = await readImagesMdAsList(dirPath);
    const next = existing.filter((i) => i.file !== file);
    await writeImagesMd(dirPath, next);
    try { await removeFile(`${dirPath}/${file}`); } catch { /* file may already be gone */ }
  });
}

// ─── Avatar mutation ─────────────────────────────────────────────────────────

export const AVATAR_EXTS = ["png", "jpg", "jpeg", "webp"] as const;

/**
 * Replace the entity's avatar. Removes any existing `avatar.<ext>` (so we don't
 * accumulate stale files when the user switches formats) then writes the new
 * one. The scanner picks up the new path on the next refresh.
 */
/**
 * 摘掉条目的头像，返回真的删掉了没有。
 *
 * 存在的理由不是对称好看：在它之前，头像只能**换**不能**没有**——作者设错一次
 * 就再也回不到「这条没有头像」的状态，而卡片会一直挂着那张错的图。四个后缀全扫
 * 一遍，和 `setEntityAvatar` 同一个理由：手工建出来的文件夹里可能同时躺着
 * avatar.png 和 avatar.jpg，只删扫描器挑中的那一张，下一次扫描头像又回来了。
 */
export async function clearEntityAvatar(dirPath: string): Promise<boolean> {
  let removed = false;
  for (const e of AVATAR_EXTS) {
    const path = `${dirPath}/avatar.${e}`;
    if (await fileExists(path)) {
      try { await removeFile(path); removed = true; } catch { /* best-effort */ }
    }
  }
  return removed;
}

export async function setEntityAvatar(
  dirPath: string,
  bytes: Uint8Array,
  ext: string,
): Promise<void> {
  const normalizedExt = ext.toLowerCase().replace(/^\./, "");
  const existing = (await readDir(dirPath)).filter(entry =>
    !entry.isDirectory && AVATAR_EXTS.some(ext => entry.name.toLowerCase() === `avatar.${ext}`));
  const name = `avatar.${normalizedExt}`;
  const destination = existing.find(file => file.name.toLowerCase() === name)?.path ?? `${dirPath}/${name}`;
  const temporary = `${dirPath}/.avatar-${crypto.randomUUID()}.tmp`;
  try {
    await writeBinaryFile(temporary, bytes);
    await renamePath(temporary, destination);
  } catch (error) {
    await removeFile(temporary).catch(() => {});
    throw error;
  }
  for (const entry of existing) {
    if (entry.path !== destination) await removeFile(entry.path);
  }
}
