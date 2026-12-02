/**
 * Entity gallery: the images.md format (parse/serialize/mutate) and avatar
 * replacement. Text descriptions keep galleries useful for text-only models.
 */

import { fileExists, readBinaryFile, readDir, readFile, removeFile, renamePath, statPath, writeBinaryFile, writeFile } from "../fs/fileio";
import { isImagePath } from "../fs/images";
import { safeAssetName } from "../image/assets";
import { normalizePathSegments } from "../paths";
import { withLoreImageDestination } from "./avatarDraft";
import type { LoreEntity, LoreFacet, LoreImage } from "./model";
import type { LoreFileChange } from "./stateGroups";
import i18n from "../../i18n";

/** One images.md entry: the file, its description, and its image slot. */
interface ImageEntry {
  file: string;
  desc: string;
  id?: string;
  /** Image slot of the category's type schema; null when unclassified. */
  slot: string | null;
}

/** `slot: portrait` as the block's first line — see `parseImagesMd`. */
const SLOT_LINE_RE = /^slot:\s*(.+?)\s*$/i;
const IMAGE_ID_LINE_RE = /^image-id:\s*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*$/i;

/** Resolve IDs against this entry only. Duplicate IDs in a damaged manifest
 * are ambiguous and render as missing, just like entries without a file. */
export function resolveFacetImages(entity: Pick<LoreEntity, "images">, facet: Pick<LoreFacet, "imageIds">): LoreImage[] {
  if (!facet.imageIds?.length) return [];
  const byId = new Map<string, LoreImage | null>();
  for (const image of entity.images) {
    if (!image.id) continue;
    const usable = !byId.has(image.id) && isEntryImagePath(image.file) && !isReservedAvatarFile(image.file);
    byId.set(image.id, usable ? image : null);
  }
  return [...new Set(facet.imageIds)].flatMap((id) => {
    const image = byId.get(id);
    return image ? [image] : [];
  });
}

function isEntryImagePath(file: string): boolean {
  return !/[:\0]/.test(file) && file.split(/[/\\]/).every(part => part && part !== "." && part !== "..");
}

function isReservedAvatarFile(file: string): boolean {
  return AVATAR_EXTS.some(ext => file.toLowerCase() === `avatar.${ext}`);
}

/**
 * Parse an `images.md` body where each `## <filename>` heading marks an image
 * and the following lines (until the next heading) form its description.
 * Tolerant of leading/trailing whitespace and entries without descriptions.
 *
 * An image's **slot** rides as a `slot: <id>` line at the very start of its
 * block, before the description. Only the first line counts, so a description
 * that happens to contain "slot:" further down is left alone. An optional
 * image-id line follows the slot, or begins the block without a slot.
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
    const id = lines[at]?.match(IMAGE_ID_LINE_RE)?.[1];
    if (id) lines.splice(at, 1);
    out.push({ file: current.file, desc: lines.join("\n").trim(), slot, ...(id && { id }) });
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
  images: { file: string; desc: string; slot?: string | null; id?: string }[],
): string {
  if (!images.length) return "";
  const blocks = images.map(({ file, desc, slot, id }) => {
    const lines = [`## ${file}`];
    if (slot) lines.push(`slot: ${slot}`);
    if (id) lines.push(`image-id: ${id}`);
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

/** Serialize gallery writes and entry relocation with image generation. */
export function withGalleryWrite<T>(dirPath: string, action: () => Promise<T>): Promise<T> {
  const match = /^(.*)\/\.ai-writer\/lore\/[^/]+\/[^/]+$/.exec(normalizePathSegments(dirPath));
  if (!match) return action();
  const root = match[1];
  const projectPath = !root || /^[a-z]:$/i.test(root) ? `${root}/` : root;
  return withLoreImageDestination({ projectPath, entryDir: dirPath }, action);
}

async function readImagesMdAsList(dirPath: string): Promise<ImageEntry[]> {
  const path = `${dirPath}/images.md`;
  return await fileExists(path) ? parseImagesMd(await readFile(path, dirPath)) : [];
}

/** Read a stable gallery identity while its registry and binary are protected. */
export function withCurrentGalleryImage<T>(
  dirPath: string, id: string, use: (image: LoreImage) => Promise<T>,
): Promise<T | undefined> {
  return withGalleryWrite(dirPath, async () => {
    const entries = (await readImagesMdAsList(dirPath)).filter(image => image.id === id);
    if (entries.length !== 1) return undefined;
    const image = entries[0];
    if (!isEntryImagePath(image.file) || isReservedAvatarFile(image.file) || !isImagePath(image.file)) return undefined;
    const absPath = `${dirPath}/${image.file}`;
    const info = await statPath(absPath, dirPath);
    if (!info || info.isDir) return undefined;
    return use({ ...image, absPath });
  });
}

/**
 * Pick a filename that doesn't collide with anything already in the entity dir.
 *
 * Sanitised by the same rule as document assets rather than a local one: the
 * requested name is often the basename of a file the author picked on disk, so
 * on macOS it can legitimately contain `: * ? " < > |`. Written into the
 * project as-is, that repository cannot be checked out on Windows at all.
 */
async function uniqueImageName(dirPath: string, requested: string, gallery: readonly ImageEntry[]): Promise<string> {
  const safe = safeAssetName(requested, "image");
  // A missing picture can still have an ID and linked facets. Keep its
  // filename reserved, so a new upload cannot make those links point to it.
  const nameKey = (name: string) => name.normalize("NFC").toLowerCase();
  const listed = new Set(gallery.map(entry => nameKey(entry.file)));
  const taken = (name: string) => isReservedAvatarFile(name) || listed.has(nameKey(name)) || fileExists(`${dirPath}/${name}`);
  if (!(await taken(safe))) return safe;
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!(await taken(candidate))) return candidate;
  }
  return `${stem}-${crypto.randomUUID()}${ext}`;
}

export type FacetImageDraft = (
  | { kind: "id"; id: string }
  | { kind: "existing"; file: string; expectedId: string | null }
  | { kind: "upload"; requestedName: string; bytes: Uint8Array }
) & { sendToModel?: boolean };

type FacetImageLink = { id: string; sendToModel?: boolean };

/** Register new links while holding the same destination lock as imports,
 * captions and deletes. The caller commits images.md and the facet together. */
export async function withFacetImageDrafts<T>(
  dirPath: string,
  drafts: readonly FacetImageDraft[],
  publish: (links: readonly FacetImageLink[], gallery?: LoreFileChange) => Promise<T>,
): Promise<T> {
  return withGalleryWrite(dirPath, async () => {
    const selectionChanged = () => new Error(i18n.t("lore.facetImages.selectionChanged"));
    if (!await fileExists(dirPath)) throw selectionChanged();
    if (drafts.every(draft => draft.kind === "id")) {
      return publish(drafts);
    }
    const path = `${dirPath}/images.md`;
    const expected = await fileExists(path) ? await readFile(path, dirPath) : null;
    const entries = parseImagesMd(expected ?? "");
    const links: FacetImageLink[] = [];
    const written: string[] = [];
    let changed = false;
    const stage = async (file: string, id: string, bytes: Uint8Array) => {
      const destination = `${dirPath}/${file}`;
      const temporary = `${dirPath}/.image-${id}.tmp`;
      written.push(temporary);
      await writeBinaryFile(temporary, bytes);
      await renamePath(temporary, destination);
      written[written.length - 1] = destination;
    };
    try {
      for (const draft of drafts) {
        if (draft.kind === "id") {
          links.push(draft);
        } else if (draft.kind === "existing") {
          const matching = entries.filter(entry => entry.file === draft.file);
          if (matching.length !== 1 || !isEntryImagePath(draft.file) || !isImagePath(draft.file)) throw selectionChanged();
          const entry = matching[0];
          if ((entry.id ?? null) !== draft.expectedId) throw selectionChanged();
          const info = await statPath(`${dirPath}/${draft.file}`, dirPath).catch(() => null);
          if (!info || info.isDir) throw selectionChanged();
          if (!entry.id) {
            entry.id = crypto.randomUUID();
            changed = true;
          } else if (entries.some(other => other !== entry && other.id === entry.id)) {
            throw selectionChanged();
          }
          if (isReservedAvatarFile(entry.file)) {
            // Old manifests may have listed the avatar itself. Copy it to an
            // independent gallery path before a facet can depend on it.
            const bytes = await readBinaryFile(`${dirPath}/${entry.file}`, dirPath);
            entry.file = await uniqueImageName(dirPath, entry.file, entries);
            await stage(entry.file, entry.id, bytes);
            changed = true;
          }
          links.push({ id: entry.id, sendToModel: draft.sendToModel });
        } else {
          const dot = draft.requestedName.lastIndexOf(".");
          if (dot < 0 || !isImagePath(draft.requestedName) || !draft.bytes.length) throw selectionChanged();
          const extension = draft.requestedName.slice(dot);
          const stem = safeAssetName(draft.requestedName.slice(0, dot), "image").slice(0, 60 - extension.length);
          const file = await uniqueImageName(dirPath, stem + extension, entries);
          const id = crypto.randomUUID();
          await stage(file, id, draft.bytes);
          entries.push({ file, desc: "", slot: null, id });
          links.push({ id, sendToModel: draft.sendToModel });
          changed = true;
        }
      }
      return await publish(links, {
        file: "images.md",
        expected,
        content: changed ? serializeImagesMd(entries) : null,
      });
    } catch (error) {
      // Uploaded files are invisible until the manifest commits.
      await Promise.all(written.map(file => removeFile(file).catch(() => {})));
      throw error;
    }
  });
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
  return (await registerLoreImage(dirPath, requestedName, bytes, desc, slot)).file;
}

export function registerLoreImage(
  dirPath: string, requestedName: string, bytes: Uint8Array, desc: string, slot: string | null,
): Promise<ImageEntry> {
  return withGalleryWrite(dirPath, async () => {
    const existing = await readImagesMdAsList(dirPath);
    return appendGalleryImage(dirPath, requestedName, bytes, { desc, slot }, existing);
  });
}

/** Copy the currently listed image and its stable ID without racing a gallery edit. */
export function readGalleryImageForCopy(dirPath: string, file: string, expectedId: string | null) {
  return withGalleryWrite(dirPath, async () => {
    const images = await readImagesMdAsList(dirPath);
    const entries = images.filter(image => image.file === file);
    if (entries.length !== 1 || !isEntryImagePath(file)) throw new Error("The source gallery image has changed.");
    const image = entries[0];
    if ((image.id ?? null) !== expectedId) throw new Error("The source gallery image has changed.");
    if (image.id && images.some(other => other !== image && other.id === image.id)) {
      throw new Error("The source gallery contains conflicting image IDs.");
    }
    return { image, bytes: await readBinaryFile(`${dirPath}/${file}`, dirPath) };
  });
}

/** Carry identity to the destination so facet copies can resolve their links. */
export function copyGalleryImage(dirPath: string, requested: string, bytes: Uint8Array, source: ImageEntry) {
  return withGalleryWrite(dirPath, async () => {
    const images = await readImagesMdAsList(dirPath);
    const sameId = source.id ? images.filter(image => image.id === source.id) : [];
    if (sameId.length) {
      if (sameId.length === 1 && isEntryImagePath(sameId[0].file) && !isReservedAvatarFile(sameId[0].file)) {
        const current = await readBinaryFile(`${dirPath}/${sameId[0].file}`, dirPath).catch(() => null);
        if (current?.length === bytes.length && bytes.every((byte, index) => current[index] === byte)) {
          return { image: sameId[0], reused: true };
        }
      }
      throw new Error("The destination gallery already has this image ID with different or unavailable content.");
    }
    return { image: await appendGalleryImage(dirPath, requested, bytes, source, images), reused: false };
  });
}

/** The caller holds the destination lock. */
async function appendGalleryImage(
  dirPath: string, requested: string, bytes: Uint8Array, source: Omit<ImageEntry, "file">, existing: ImageEntry[],
): Promise<ImageEntry> {
  if (!await fileExists(dirPath)) throw new Error(i18n.t("lore.detail.entryMoved"));
  const file = await uniqueImageName(dirPath, requested, existing);
  const entry: ImageEntry = { file, desc: source.desc, slot: source.slot, id: source.id ?? crypto.randomUUID() };
  const path = `${dirPath}/${file}`;
  try {
    await writeBinaryFile(path, bytes);
    await writeImagesMd(dirPath, [...existing, entry]);
  } catch (error) {
    await removeFile(path).catch(() => {});
    throw error;
  }
  return entry;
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
  if (!await fileExists(dirPath)) throw new Error(i18n.t("lore.detail.entryMoved"));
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
  await writeImagesMd(dirPath, [...existing, { file: filename, desc, slot: null, id: crypto.randomUUID() }]);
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

/** Move a gallery image into backups and retire its manifest entry under one lock. */
export async function retireLoreImage(
  dirPath: string,
  file: string,
  expectedId: string | null,
  backup: () => Promise<{ mdBackup: string | null; binBackup: string | null }>,
) {
  return withGalleryWrite(dirPath, async () => {
    const existing = await readImagesMdAsList(dirPath);
    const entry = existing.find(image => image.file === file);
    if (!entry || (entry.id ?? null) !== expectedId) return null;
    const next = existing.filter((i) => i.file !== file);
    const paths = await backup();
    try {
      await writeImagesMd(dirPath, next);
    } catch (error) {
      if (paths.binBackup) {
        try {
          await renamePath(paths.binBackup, `${dirPath}/${file}`);
        } catch (restoreError) {
          throw new Error(`Could not restore the gallery image. The backup is at ${paths.binBackup}. ${String(restoreError)}`);
        }
      }
      throw error;
    }
    return paths;
  });
}

/**
 * Remove an image: drop the entry from images.md and delete the file on disk.
 * Both steps are best-effort — orphan entries or orphan files won't crash.
 */
export async function removeLoreImage(dirPath: string, file: string, expectedId: string | null): Promise<void> {
  await withGalleryWrite(dirPath, async () => {
    const existing = await readImagesMdAsList(dirPath);
    const entries = existing.filter(image => image.file === file);
    if (entries.length !== 1 || (entries[0].id ?? null) !== expectedId) {
      throw new Error(i18n.t("lore.facetImages.selectionChanged"));
    }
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
  return withGalleryWrite(dirPath, async () => {
    let removed = false;
    for (const e of AVATAR_EXTS) {
      const path = `${dirPath}/avatar.${e}`;
      if (await fileExists(path)) {
        try { await removeFile(path); removed = true; } catch { /* best-effort */ }
      }
    }
    return removed;
  });
}

export function setEntityAvatar(dirPath: string, bytes: Uint8Array, ext: string): Promise<void> {
  return withGalleryWrite(dirPath, () => writeEntityAvatar(dirPath, bytes, ext));
}

/** For composite writes that already hold the gallery destination lock. */
export async function writeEntityAvatar(
  dirPath: string,
  bytes: Uint8Array,
  ext: string,
): Promise<void> {
  if (!await fileExists(dirPath)) throw new Error(i18n.t("lore.detail.entryMoved"));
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
