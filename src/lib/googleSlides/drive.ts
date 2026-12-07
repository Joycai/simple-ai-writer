/**
 * Google Drive v3 operations for uploading `.pptx` files into Google Slides,
 * recovering uncertain uploads without duplication, checking access permissions,
 * and exporting Google Slides back to `.pptx` safely.
 */

import { copyPath, fileExists, makeDir, removeFile, writeBinaryFile } from "../fs/fileio";
import { baseName, dirName } from "../paths";
import { getDb } from "../project";
import {
  clearPendingUpload,
  computeFileSha256,
  getPendingUpload,
  googleSlidesEditUrl,
  normalizeBindingRelativePath,
  readBoundedProjectBytes,
  setPendingUpload,
  sha256Hex,
  upsertSlideBinding,
  type ProjectDbLike,
  type SlideBinding,
} from "./bindings";
import { GOOGLE_DRIVE_API_BASE, GOOGLE_DRIVE_UPLOAD_BASE, readGoogleSlidesAccount } from "./config";
import { GoogleSlidesError, isGoogleSlidesError } from "./errors";
import { isGoogleSlidesEnabled } from "./flag";
import { googleApiFetch } from "./oauth";

const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const GOOGLE_SLIDES_MIME = "application/vnd.google-apps.presentation";
const GOOGLE_DRIVE_EXPORT_MAX_BYTES = 10 * 1024 * 1024;

interface DriveFileAccess {
  id: string;
  name: string;
  editUrl: string;
  mimeType: string;
  canEdit: boolean;
  canDownload: boolean;
}

function assertEnabledAndAuthorized() {
  if (!isGoogleSlidesEnabled()) {
    throw new GoogleSlidesError(
      "beta_disabled",
      "Google Slides lab integration is disabled.",
    );
  }
  const account = readGoogleSlidesAccount();
  if (!account) {
    throw new GoogleSlidesError(
      "not_authorized",
      "Google account is not connected.",
    );
  }
  return account;
}

/** Verify the cloud presentation exists, is not trashed, and is accessible to the active account. */
export async function checkDriveFileAccess(
  driveFileId: string,
  signal?: AbortSignal,
): Promise<DriveFileAccess> {
  const editUrl = googleSlidesEditUrl(driveFileId);
  const url = `${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}?fields=${encodeURIComponent(
    "id,name,trashed,webViewLink,mimeType,capabilities(canEdit,canDownload)",
  )}`;
  const res = await googleApiFetch(
    url,
    { method: "GET", signal },
    { editUrl, presentationId: driveFileId },
  );
  const data = (await res.json()) as {
    id?: string;
    name?: string;
    trashed?: boolean;
    webViewLink?: string;
    mimeType?: string;
    capabilities?: { canEdit?: boolean; canDownload?: boolean };
  };
  if (!data.id || data.trashed) {
    throw new GoogleSlidesError(
      "remote_not_found",
      "The cloud presentation was deleted or moved to trash in Google Drive.",
      { editUrl, presentationId: driveFileId },
    );
  }
  const canEdit = data.capabilities?.canEdit !== false;
  const canDownload = data.capabilities?.canDownload !== false;
  if (!canEdit && !canDownload) {
    throw new GoogleSlidesError(
      "permission_denied",
      "The active Google account does not have permission to access this presentation.",
      { editUrl, presentationId: driveFileId },
    );
  }
  return {
    id: data.id,
    name: data.name || "Untitled presentation",
    editUrl: data.webViewLink || googleSlidesEditUrl(data.id),
    mimeType: data.mimeType || GOOGLE_SLIDES_MIME,
    canEdit,
    canDownload,
  };
}

/** Look up a previously tagged upload in Google Drive to prevent duplicate decks after uncertain network failures. */
async function findUploadedDeckByToken(
  uploadToken: string,
  signal?: AbortSignal,
): Promise<{ id: string; name: string; editUrl: string } | null> {
  const safeToken = uploadToken.replace(/[^A-Za-z0-9_-]/g, "");
  if (!safeToken) return null;
  const q = `appProperties has { key='sawUploadToken' and value='${safeToken}' } and trashed = false`;
  const url = `${GOOGLE_DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(
    "files(id,name,webViewLink,trashed)",
  )}&pageSize=5`;
  const res = await googleApiFetch(url, { method: "GET", signal });
  const data = (await res.json()) as {
    files?: { id?: string; name?: string; webViewLink?: string; trashed?: boolean }[];
  };
  const match = data.files?.find((f) => f.id && !f.trashed);
  if (!match?.id) return null;
  return {
    id: match.id,
    name: match.name || "Untitled presentation",
    editUrl: match.webViewLink || googleSlidesEditUrl(match.id),
  };
}

function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  fileBytes: Uint8Array,
): { contentType: string; body: Uint8Array } {
  const boundary = `saw_slides_${crypto.randomUUID().replace(/-/g, "")}`;
  const encoder = new TextEncoder();
  const preamble = encoder.encode(
    `--${boundary}\r\n`
      + "Content-Type: application/json; charset=UTF-8\r\n\r\n"
      + `${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\n`
      + `Content-Type: ${PPTX_MIME}\r\n\r\n`,
  );
  const epilogue = encoder.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(preamble.length + fileBytes.length + epilogue.length);
  body.set(preamble, 0);
  body.set(fileBytes, preamble.length);
  body.set(epilogue, preamble.length + fileBytes.length);
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body,
  };
}

interface UploadPptxResult {
  binding: SlideBinding;
  reusedExisting: boolean;
}

/**
 * Upload a project `.pptx` file to Google Drive, converting it to a Google
 * Slides presentation and persisting the binding in `project.db`.
 */
export async function uploadPptxToSlides(params: {
  projectPath: string;
  absPath: string;
  db?: ProjectDbLike;
  signal?: AbortSignal;
}): Promise<UploadPptxResult> {
  const account = assertEnabledAndAuthorized();
  if (!/\.pptx$/i.test(params.absPath)) {
    throw new Error("Only .pptx files can be opened in Google Slides.");
  }
  const db = params.db ?? (await getDb(params.projectPath));
  const relativePath = normalizeBindingRelativePath(params.projectPath, params.absPath);
  const localSha256 = await computeFileSha256(params.projectPath, params.absPath);

  const pending = await getPendingUpload(db, relativePath);
  let uploadToken = crypto.randomUUID().replace(/-/g, "");
  if (
    pending
    && pending.localSha256 === localSha256
    && pending.accountId === account.accountId
  ) {
    uploadToken = pending.uploadToken;
    const existing = await findUploadedDeckByToken(uploadToken, params.signal);
    if (existing) {
      const now = Date.now();
      const binding: SlideBinding = {
        relativePath,
        driveFileId: existing.id,
        editUrl: existing.editUrl,
        accountId: account.accountId,
        accountEmail: account.email,
        localSha256,
        remoteTitle: existing.name,
        createdAt: now,
        updatedAt: now,
      };
      await upsertSlideBinding(db, binding);
      await clearPendingUpload(db, relativePath);
      return { binding, reusedExisting: true };
    }
  } else {
    await setPendingUpload(db, {
      relativePath,
      uploadToken,
      localSha256,
      accountId: account.accountId,
      createdAt: Date.now(),
    });
  }

  const fileBytes = await readBoundedProjectBytes(params.projectPath, params.absPath);
  const title = baseName(params.absPath).replace(/\.pptx$/i, "") || "Presentation";
  const multipart = buildMultipartRelatedBody(
    {
      name: title,
      mimeType: GOOGLE_SLIDES_MIME,
      appProperties: {
        sawUploadToken: uploadToken,
        sawRelativePath: relativePath,
      },
    },
    fileBytes,
  );

  let uploaded: { id?: string; name?: string; webViewLink?: string };
  try {
    const url = `${GOOGLE_DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=${encodeURIComponent(
      "id,name,webViewLink",
    )}`;
    const res = await googleApiFetch(url, {
      method: "POST",
      headers: { "Content-Type": multipart.contentType },
      body: multipart.body as unknown as BodyInit,
      signal: params.signal,
    });
    uploaded = (await res.json()) as { id?: string; name?: string; webViewLink?: string };
  } catch (err) {
    if (isGoogleSlidesError(err, "network_error")) {
      const recovered = await findUploadedDeckByToken(uploadToken, params.signal).catch(() => null);
      if (recovered) {
        const now = Date.now();
        const binding: SlideBinding = {
          relativePath,
          driveFileId: recovered.id,
          editUrl: recovered.editUrl,
          accountId: account.accountId,
          accountEmail: account.email,
          localSha256,
          remoteTitle: recovered.name,
          createdAt: now,
          updatedAt: now,
        };
        await upsertSlideBinding(db, binding);
        await clearPendingUpload(db, relativePath);
        return { binding, reusedExisting: true };
      }
      throw new GoogleSlidesError(
        "upload_uncertain",
        "Upload interrupted before Google responded. Retry to verify whether the presentation was already created.",
        { cause: err },
      );
    }
    throw err;
  }

  if (!uploaded.id) {
    throw new GoogleSlidesError("api_error", "Google Drive did not return a file ID for the uploaded deck.");
  }

  const now = Date.now();
  const binding: SlideBinding = {
    relativePath,
    driveFileId: uploaded.id,
    editUrl: uploaded.webViewLink || googleSlidesEditUrl(uploaded.id),
    accountId: account.accountId,
    accountEmail: account.email,
    localSha256,
    remoteTitle: uploaded.name || title,
    createdAt: now,
    updatedAt: now,
  };
  await upsertSlideBinding(db, binding);
  await clearPendingUpload(db, relativePath);
  return { binding, reusedExisting: false };
}

/** Export a Google Slides presentation into PowerPoint `.pptx` bytes (subject to Drive's 10 MB API cap). */
async function exportSlidesToPptxBytes(
  driveFileId: string,
  editUrl: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const url = `${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}/export?mimeType=${encodeURIComponent(
    PPTX_MIME,
  )}`;
  const res = await googleApiFetch(
    url,
    { method: "GET", signal },
    { editUrl, presentationId: driveFileId },
  );
  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length > GOOGLE_DRIVE_EXPORT_MAX_BYTES) {
    throw new GoogleSlidesError(
      "export_size_limit",
      "The exported presentation exceeds Google Drive's 10 MB limit. Please download it directly from Google Slides.",
      { editUrl, presentationId: driveFileId },
    );
  }
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new GoogleSlidesError(
      "api_error",
      "Google Drive returned an incomplete or invalid PPTX export.",
      { editUrl, presentationId: driveFileId },
    );
  }
  return bytes;
}

/** Pick an unused sibling `.pptx` copy path beside `sourceAbsPath`. */
async function nextCopyPptxPath(sourceAbsPath: string): Promise<string> {
  const dir = dirName(sourceAbsPath);
  const stem = baseName(sourceAbsPath).replace(/\.pptx$/i, "");
  const prefix = dir ? `${dir}/` : "";
  const first = `${prefix}${stem} (Google Slides).pptx`;
  if (!(await fileExists(first))) return first;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${prefix}${stem} (Google Slides ${i}).pptx`;
    if (!(await fileExists(candidate))) return candidate;
  }
  return `${prefix}${stem} (Google Slides ${Date.now()}).pptx`;
}

interface PullPptxResult {
  path: string;
  backupPath: string | null;
  sha256: string;
  updatedBinding: SlideBinding;
}

/**
 * Pull a bound Google Slides deck back into the project as a `.pptx` file.
 *
 * Defaults to creating a new copy; replacing the original backs up the prior
 * file into `.ai-writer/backups/` and verifies the target SHA-256 right before
 * writing so concurrent edits are never silently overwritten.
 */
export async function pullPptxFromSlides(params: {
  projectPath: string;
  sourceAbsPath: string;
  binding: SlideBinding;
  mode: "copy" | "replace";
  expectedTargetSha256?: string;
  db?: ProjectDbLike;
  signal?: AbortSignal;
}): Promise<PullPptxResult> {
  assertEnabledAndAuthorized();
  const db = params.db ?? (await getDb(params.projectPath));

  const access = await checkDriveFileAccess(params.binding.driveFileId, params.signal);
  const bytes = await exportSlidesToPptxBytes(access.id, access.editUrl, params.signal);
  const exportedSha256 = await sha256Hex(bytes);

  const target = params.mode === "replace"
    ? params.sourceAbsPath
    : await nextCopyPptxPath(params.sourceAbsPath);

  if (params.mode === "replace") {
    const exists = await fileExists(target);
    if (!exists) {
      throw new GoogleSlidesError(
        "local_file_changed",
        "The local PPTX file was moved or deleted before pull-back could replace it.",
      );
    }
    const expected = params.expectedTargetSha256 ?? params.binding.localSha256;
    const currentSha = await computeFileSha256(params.projectPath, target);
    if (currentSha !== expected) {
      throw new GoogleSlidesError(
        "local_file_changed",
        "The local PPTX file changed after binding or confirmation. Save as a copy or confirm overwrite again.",
      );
    }
  }

  const staged = `${target}.${crypto.randomUUID()}.tmp`;
  let backupPath: string | null = null;
  try {
    await writeBinaryFile(staged, bytes);
    params.signal?.throwIfAborted();

    if (params.mode === "replace") {
      const expected = params.expectedTargetSha256 ?? params.binding.localSha256;
      const currentSha = await computeFileSha256(params.projectPath, target);
      if (currentSha !== expected) {
        throw new GoogleSlidesError(
          "local_file_changed",
          "The local PPTX file changed while downloading the export.",
        );
      }
      const backupDir = `${params.projectPath}/.ai-writer/backups`;
      await makeDir(backupDir);
      const flat = params.binding.relativePath.replace(/\//g, "-");
      backupPath = `${backupDir}/google-slides-${Date.now()}-${flat}`;
      await copyPath(target, backupPath);
      if ((await computeFileSha256(params.projectPath, backupPath)) !== currentSha) {
        throw new GoogleSlidesError(
          "local_file_changed",
          "Backup verification failed before overwriting the local PPTX.",
        );
      }
    }

    const { replaceFile } = await import("../fs/fileio");
    await replaceFile(staged, target);
  } finally {
    await removeFile(staged).catch(() => {});
  }

  const now = Date.now();
  const updatedBinding: SlideBinding = {
    ...params.binding,
    editUrl: access.editUrl,
    remoteTitle: access.name,
    localSha256: params.mode === "replace" ? exportedSha256 : params.binding.localSha256,
    updatedAt: now,
  };
  await upsertSlideBinding(db, updatedBinding);

  return {
    path: target,
    backupPath,
    sha256: exportedSha256,
    updatedBinding,
  };
}
