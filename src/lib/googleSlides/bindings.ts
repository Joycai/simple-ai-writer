/**
 * Project-scoped persistence for Google Slides ↔ PPTX bindings, uncertain
 * upload recovery tokens, and partial Agent presentation creations.
 *
 * Stored in `.ai-writer/project.db`. Never stores OAuth credentials or secrets.
 */

import { readFileHead, readFileRange } from "../fs/fileio";
import { projectRelative } from "../paths";

export interface SlideBinding {
  relativePath: string;
  driveFileId: string;
  editUrl: string;
  accountId: string;
  accountEmail: string;
  localSha256: string;
  remoteTitle: string;
  createdAt: number;
  updatedAt: number;
}

interface PendingUploadRecord {
  relativePath: string;
  uploadToken: string;
  localSha256: string;
  accountId: string;
  createdAt: number;
}

interface PresentationCreationRecord {
  requestKey: string;
  presentationId: string;
  editUrl: string;
  accountId: string;
  title: string;
  populated: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectDbLike {
  execute: (sql: string, args?: unknown[]) => Promise<unknown>;
  select: <T>(sql: string, args?: unknown[]) => Promise<T>;
}

const MAX_READ_BYTES = 128 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;

export function googleSlidesEditUrl(fileId: string): string {
  return `https://docs.google.com/presentation/d/${encodeURIComponent(fileId)}/edit`;
}

/** Create Google Slides non-credential project tables cleanly on open. */
export async function ensureGoogleSlidesSchema(db: ProjectDbLike): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS google_slides_bindings (
      relative_path TEXT PRIMARY KEY,
      drive_file_id TEXT NOT NULL,
      edit_url TEXT NOT NULL,
      account_id TEXT NOT NULL,
      account_email TEXT NOT NULL DEFAULT '',
      local_sha256 TEXT NOT NULL,
      remote_title TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS google_slides_pending_uploads (
      relative_path TEXT PRIMARY KEY,
      upload_token TEXT NOT NULL,
      local_sha256 TEXT NOT NULL,
      account_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS google_slides_creations (
      request_key TEXT PRIMARY KEY,
      presentation_id TEXT NOT NULL,
      edit_url TEXT NOT NULL,
      account_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      populated INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
}

interface BindingRow {
  relative_path: string;
  drive_file_id: string;
  edit_url: string;
  account_id: string;
  account_email: string;
  local_sha256: string;
  remote_title: string;
  created_at: number;
  updated_at: number;
}

function rowToBinding(r: BindingRow): SlideBinding {
  return {
    relativePath: r.relative_path,
    driveFileId: r.drive_file_id,
    editUrl: r.edit_url,
    accountId: r.account_id,
    accountEmail: r.account_email,
    localSha256: r.local_sha256,
    remoteTitle: r.remote_title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function listSlideBindings(db: ProjectDbLike): Promise<SlideBinding[]> {
  await ensureGoogleSlidesSchema(db);
  const rows = await db.select<BindingRow[]>(
    `SELECT relative_path, drive_file_id, edit_url, account_id, account_email, local_sha256, remote_title, created_at, updated_at
     FROM google_slides_bindings ORDER BY updated_at DESC`,
  );
  return rows.map(rowToBinding);
}

export async function getSlideBinding(db: ProjectDbLike, relativePath: string): Promise<SlideBinding | null> {
  await ensureGoogleSlidesSchema(db);
  const rows = await db.select<BindingRow[]>(
    `SELECT relative_path, drive_file_id, edit_url, account_id, account_email, local_sha256, remote_title, created_at, updated_at
     FROM google_slides_bindings WHERE relative_path = ? LIMIT 1`,
    [relativePath],
  );
  return rows[0] ? rowToBinding(rows[0]) : null;
}

export async function upsertSlideBinding(db: ProjectDbLike, binding: SlideBinding): Promise<void> {
  await ensureGoogleSlidesSchema(db);
  await db.execute(
    `INSERT OR REPLACE INTO google_slides_bindings
     (relative_path, drive_file_id, edit_url, account_id, account_email, local_sha256, remote_title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      binding.relativePath,
      binding.driveFileId,
      binding.editUrl,
      binding.accountId,
      binding.accountEmail,
      binding.localSha256,
      binding.remoteTitle,
      binding.createdAt,
      binding.updatedAt,
    ],
  );
}

export async function deleteSlideBinding(db: ProjectDbLike, relativePath: string): Promise<void> {
  await ensureGoogleSlidesSchema(db);
  await db.execute(`DELETE FROM google_slides_bindings WHERE relative_path = ?`, [relativePath]);
}

interface PendingUploadRow {
  relative_path: string;
  upload_token: string;
  local_sha256: string;
  account_id: string;
  created_at: number;
}

export async function getPendingUpload(
  db: ProjectDbLike,
  relativePath: string,
): Promise<PendingUploadRecord | null> {
  await ensureGoogleSlidesSchema(db);
  const rows = await db.select<PendingUploadRow[]>(
    `SELECT relative_path, upload_token, local_sha256, account_id, created_at
     FROM google_slides_pending_uploads WHERE relative_path = ? LIMIT 1`,
    [relativePath],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    relativePath: r.relative_path,
    uploadToken: r.upload_token,
    localSha256: r.local_sha256,
    accountId: r.account_id,
    createdAt: r.created_at,
  };
}

export async function setPendingUpload(db: ProjectDbLike, rec: PendingUploadRecord): Promise<void> {
  await ensureGoogleSlidesSchema(db);
  await db.execute(
    `INSERT OR REPLACE INTO google_slides_pending_uploads
     (relative_path, upload_token, local_sha256, account_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [rec.relativePath, rec.uploadToken, rec.localSha256, rec.accountId, rec.createdAt],
  );
}

export async function clearPendingUpload(db: ProjectDbLike, relativePath: string): Promise<void> {
  await ensureGoogleSlidesSchema(db);
  await db.execute(`DELETE FROM google_slides_pending_uploads WHERE relative_path = ?`, [relativePath]);
}

interface CreationRow {
  request_key: string;
  presentation_id: string;
  edit_url: string;
  account_id: string;
  title: string;
  populated: number;
  created_at: number;
  updated_at: number;
}

export async function getCreationRecord(
  db: ProjectDbLike,
  requestKey: string,
): Promise<PresentationCreationRecord | null> {
  await ensureGoogleSlidesSchema(db);
  const rows = await db.select<CreationRow[]>(
    `SELECT request_key, presentation_id, edit_url, account_id, title, populated, created_at, updated_at
     FROM google_slides_creations WHERE request_key = ? LIMIT 1`,
    [requestKey],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    requestKey: r.request_key,
    presentationId: r.presentation_id,
    editUrl: r.edit_url,
    accountId: r.account_id,
    title: r.title,
    populated: r.populated !== 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function upsertCreationRecord(
  db: ProjectDbLike,
  rec: PresentationCreationRecord,
): Promise<void> {
  await ensureGoogleSlidesSchema(db);
  await db.execute(
    `INSERT OR REPLACE INTO google_slides_creations
     (request_key, presentation_id, edit_url, account_id, title, populated, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      rec.requestKey,
      rec.presentationId,
      rec.editUrl,
      rec.accountId,
      rec.title,
      rec.populated ? 1 : 0,
      rec.createdAt,
      rec.updatedAt,
    ],
  );
}

export async function markCreationPopulated(db: ProjectDbLike, requestKey: string): Promise<void> {
  await ensureGoogleSlidesSchema(db);
  await db.execute(
    `UPDATE google_slides_creations SET populated = 1, updated_at = ? WHERE request_key = ?`,
    [Date.now(), requestKey],
  );
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Bounded streaming read of a project file's bytes, rejecting files over 128 MB. */
export async function readBoundedProjectBytes(
  projectPath: string,
  absPath: string,
): Promise<Uint8Array> {
  const { size } = await readFileHead(absPath, 0, projectPath);
  if (size > MAX_READ_BYTES) {
    throw new Error("PPTX file exceeds the 128 MB size limit.");
  }
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += READ_CHUNK_BYTES) {
    const count = Math.min(READ_CHUNK_BYTES, size - offset);
    const part = await readFileRange(absPath, offset, count, projectPath);
    if (part.length !== count) {
      throw new Error("File changed while reading; please try again.");
    }
    bytes.set(part, offset);
  }
  if ((await readFileHead(absPath, 0, projectPath)).size !== size) {
    throw new Error("File changed while reading; please try again.");
  }
  return bytes;
}

export async function computeFileSha256(projectPath: string, absPath: string): Promise<string> {
  return sha256Hex(await readBoundedProjectBytes(projectPath, absPath));
}

export function normalizeBindingRelativePath(projectPath: string, absPath: string): string {
  const rel = projectRelative(projectPath, absPath);
  if (!rel || rel === absPath) {
    throw new Error("File path must be inside the active project.");
  }
  return rel;
}
