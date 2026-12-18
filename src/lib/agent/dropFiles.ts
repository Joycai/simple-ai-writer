/**
 * Pure classification and validation for files dropped onto composer boxes.
 *
 * Only images (PNG, JPEG, WebP, GIF) and `.txt` plain-text files are accepted;
 * every other file type or directory is rejected with a clear name list.
 */

import { PASTE_IMAGE_EXT } from "./pasteImages";

/** 2 MiB ceiling for a dropped `.txt` file before reading it into memory. */
export const MAX_DROP_TEXT_BYTES = 2 * 1024 * 1024;

export type DroppedFileSpec =
  | { kind: "image"; ext: string }
  | { kind: "text"; ext: "txt" };

interface DropCandidate {
  name: string;
  type: string;
  isDirectory?: boolean;
}

const DROP_IMAGE_EXT: Readonly<Record<string, string>> = {
  png: "png",
  jpg: "jpg",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
};

function lowerExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

function isPlainTextOrEmptyMime(mime: string): boolean {
  const lower = mime.trim().toLowerCase();
  return (
    lower === "" ||
    lower === "text/plain" ||
    lower.startsWith("text/plain;") ||
    lower === "application/octet-stream"
  );
}

/**
 * Decide whether a dropped entry is an allowed attachment (PNG/JPEG/WebP/GIF
 * image or `.txt` text file), or `null` if unsupported.
 */
export function classifyDroppedFile(file: DropCandidate): DroppedFileSpec | null {
  if (file.isDirectory) return null;

  const mime = file.type.trim().toLowerCase();
  const ext = lowerExtension(file.name);

  if (mime in PASTE_IMAGE_EXT) {
    return { kind: "image", ext: PASTE_IMAGE_EXT[mime] };
  }

  if ((mime === "" || mime === "application/octet-stream") && ext in DROP_IMAGE_EXT) {
    return { kind: "image", ext: DROP_IMAGE_EXT[ext] };
  }

  if (ext === "txt" && isPlainTextOrEmptyMime(mime)) {
    return { kind: "text", ext: "txt" };
  }

  return null;
}

/**
 * Partition dropped files into supported attachments and rejected names.
 */
export function partitionDroppedFiles<T extends DropCandidate>(
  files: readonly T[],
): { accepted: { file: T; spec: DroppedFileSpec }[]; rejected: string[] } {
  const accepted: { file: T; spec: DroppedFileSpec }[] = [];
  const rejected: string[] = [];
  for (const file of files) {
    const spec = classifyDroppedFile(file);
    if (spec) accepted.push({ file, spec });
    else rejected.push(sanitizeDropFileName(file.name, "?"));
  }
  return { accepted, rejected };
}

/**
 * True when a drag event carries OS files (`"Files"` in `DataTransfer.types`).
 * Internal `FileTree` drags carry `"text/plain"` and return false here.
 */
export function hasDraggedFiles(dt: Pick<DataTransfer, "types"> | null | undefined): boolean {
  if (!dt?.types) return false;
  return Array.from(dt.types).includes("Files");
}

/** Strip directory segments and control characters from a dropped filename. */
export function sanitizeDropFileName(name: string, fallback: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex -- intentionally strip ASCII control chars from OS names
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned || fallback;
}
