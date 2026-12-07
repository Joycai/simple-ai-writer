import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDbLike } from "../bindings";

const h = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  apiFetch: vi.fn(),
  enabled: true,
  account: { accountId: "acc-1", email: "author@example.com", connectedAt: 1 },
}));

vi.mock("../../fs/fileio", () => ({
  fileExists: vi.fn(async (p: string) => h.files.has(p)),
  makeDir: vi.fn(async () => {}),
  readFileHead: vi.fn(async (p: string) => {
    const b = h.files.get(p);
    if (!b) throw new Error(`Missing file: ${p}`);
    return { size: b.length, head: b.slice(0, 64) };
  }),
  readFileRange: vi.fn(async (p: string, offset: number, maxBytes: number) => {
    const b = h.files.get(p);
    if (!b) throw new Error(`Missing file: ${p}`);
    return b.slice(offset, offset + maxBytes);
  }),
  writeBinaryFile: vi.fn(async (p: string, data: Uint8Array) => {
    h.files.set(p, new Uint8Array(data));
  }),
  copyPath: vi.fn(async (from: string, to: string) => {
    const b = h.files.get(from);
    if (!b) throw new Error(`Missing file: ${from}`);
    h.files.set(to, new Uint8Array(b));
  }),
  replaceFile: vi.fn(async (from: string, to: string) => {
    const b = h.files.get(from);
    if (!b) throw new Error(`Missing staged file: ${from}`);
    h.files.set(to, new Uint8Array(b));
    h.files.delete(from);
  }),
  removeFile: vi.fn(async (p: string) => {
    h.files.delete(p);
  }),
}));

vi.mock("../flag", () => ({ isGoogleSlidesEnabled: () => h.enabled }));
vi.mock("../config", async (orig) => {
  const actual = await orig<typeof import("../config")>();
  return { ...actual, readGoogleSlidesAccount: () => h.account };
});
vi.mock("../oauth", () => ({ googleApiFetch: h.apiFetch }));

import { computeFileSha256 } from "../bindings";
import { pullPptxFromSlides, uploadPptxToSlides } from "../drive";
import { classifyGoogleApiError, GoogleSlidesError } from "../errors";

function createFakeDb(): ProjectDbLike {
  const bindings = new Map<string, Record<string, unknown>>();
  const pending = new Map<string, Record<string, unknown>>();
  return {
    execute: async (sql: string, args: unknown[] = []) => {
      if (sql.includes("INSERT OR REPLACE INTO google_slides_bindings")) {
        const [
          relative_path, drive_file_id, edit_url, account_id, account_email,
          local_sha256, remote_title, created_at, updated_at,
        ] = args;
        bindings.set(String(relative_path), {
          relative_path, drive_file_id, edit_url, account_id, account_email,
          local_sha256, remote_title, created_at, updated_at,
        });
      } else if (sql.includes("INSERT OR REPLACE INTO google_slides_pending_uploads")) {
        const [relative_path, upload_token, local_sha256, account_id, created_at] = args;
        pending.set(String(relative_path), {
          relative_path, upload_token, local_sha256, account_id, created_at,
        });
      } else if (sql.includes("DELETE FROM google_slides_pending_uploads")) {
        pending.delete(String(args[0]));
      }
    },
    select: async <T>(sql: string, args: unknown[] = []): Promise<T> => {
      if (sql.includes("FROM google_slides_bindings WHERE relative_path")) {
        const row = bindings.get(String(args[0]));
        return (row ? [row] : []) as unknown as T;
      }
      if (sql.includes("FROM google_slides_pending_uploads WHERE relative_path")) {
        const row = pending.get(String(args[0]));
        return (row ? [row] : []) as unknown as T;
      }
      return [] as unknown as T;
    },
  };
}

const VALID_ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
const UPDATED_ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9, 9]);

beforeEach(() => {
  h.files.clear();
  h.apiFetch.mockReset();
  h.enabled = true;
});

describe("Drive PPTX upload, recovery, and export pull-back", () => {
  it("uploads PPTX to Google Slides and recovers uncertain network drops without duplicate creation", async () => {
    const db = createFakeDb();
    h.files.set("/proj/deck.pptx", VALID_ZIP_BYTES);

    // Simulate network drop on upload POST, followed by successful recovery query matching sawUploadToken
    h.apiFetch
      .mockRejectedValueOnce(new GoogleSlidesError("network_error", "dropped"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            files: [
              {
                id: "drive-id-1",
                name: "deck",
                webViewLink: "https://docs.google.com/presentation/d/drive-id-1/edit",
                trashed: false,
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const res = await uploadPptxToSlides({
      projectPath: "/proj",
      absPath: "/proj/deck.pptx",
      db,
    });
    expect(res.reusedExisting).toBe(true);
    expect(res.binding.driveFileId).toBe("drive-id-1");
    expect(res.binding.relativePath).toBe("deck.pptx");
  });

  it("pulls back as copy by default and preserves local original + numbered collisions", async () => {
    const db = createFakeDb();
    h.files.set("/proj/deck.pptx", VALID_ZIP_BYTES);
    h.files.set("/proj/deck (Google Slides).pptx", VALID_ZIP_BYTES);
    const localSha = await computeFileSha256("/proj", "/proj/deck.pptx");

    h.apiFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "drive-1",
            name: "deck",
            trashed: false,
            webViewLink: "https://docs.google.com/presentation/d/drive-1/edit",
            capabilities: { canEdit: true, canDownload: true },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(UPDATED_ZIP_BYTES, { status: 200 }));

    const pulled = await pullPptxFromSlides({
      projectPath: "/proj",
      sourceAbsPath: "/proj/deck.pptx",
      binding: {
        relativePath: "deck.pptx",
        driveFileId: "drive-1",
        editUrl: "https://docs.google.com/presentation/d/drive-1/edit",
        accountId: "acc-1",
        accountEmail: "author@example.com",
        localSha256: localSha,
        remoteTitle: "deck",
        createdAt: 1,
        updatedAt: 1,
      },
      mode: "copy",
      db,
    });

    expect(pulled.path).toBe("/proj/deck (Google Slides 2).pptx");
    expect(pulled.backupPath).toBeNull();
    expect(h.files.get("/proj/deck.pptx")).toEqual(VALID_ZIP_BYTES);
    expect(h.files.get("/proj/deck (Google Slides 2).pptx")).toEqual(UPDATED_ZIP_BYTES);
  });

  it("refuses replace when local file changed externally and leaves original intact", async () => {
    const db = createFakeDb();
    h.files.set("/proj/deck.pptx", VALID_ZIP_BYTES);
    const oldSha = await computeFileSha256("/proj", "/proj/deck.pptx");
    // Simulate local file modified after confirmation
    h.files.set("/proj/deck.pptx", new Uint8Array([0x50, 0x4b, 7, 7, 7, 7]));

    h.apiFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "drive-1",
            name: "deck",
            trashed: false,
            capabilities: { canEdit: true, canDownload: true },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(UPDATED_ZIP_BYTES, { status: 200 }));

    await expect(
      pullPptxFromSlides({
        projectPath: "/proj",
        sourceAbsPath: "/proj/deck.pptx",
        binding: {
          relativePath: "deck.pptx",
          driveFileId: "drive-1",
          editUrl: "https://docs.google.com/presentation/d/drive-1/edit",
          accountId: "acc-1",
          accountEmail: "author@example.com",
          localSha256: oldSha,
          remoteTitle: "deck",
          createdAt: 1,
          updatedAt: 1,
        },
        mode: "replace",
        expectedTargetSha256: oldSha,
        db,
      }),
    ).rejects.toMatchObject({ code: "local_file_changed" });

    // Local modified bytes were never overwritten
    expect(h.files.get("/proj/deck.pptx")).toEqual(new Uint8Array([0x50, 0x4b, 7, 7, 7, 7]));
  });

  it("backs up previous file before atomic replace when target fingerprint matches", async () => {
    const db = createFakeDb();
    h.files.set("/proj/deck.pptx", VALID_ZIP_BYTES);
    const oldSha = await computeFileSha256("/proj", "/proj/deck.pptx");

    h.apiFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "drive-1",
            name: "deck",
            trashed: false,
            capabilities: { canEdit: true, canDownload: true },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(UPDATED_ZIP_BYTES, { status: 200 }));

    const pulled = await pullPptxFromSlides({
      projectPath: "/proj",
      sourceAbsPath: "/proj/deck.pptx",
      binding: {
        relativePath: "deck.pptx",
        driveFileId: "drive-1",
        editUrl: "https://docs.google.com/presentation/d/drive-1/edit",
        accountId: "acc-1",
        accountEmail: "author@example.com",
        localSha256: oldSha,
        remoteTitle: "deck",
        createdAt: 1,
        updatedAt: 1,
      },
      mode: "replace",
      expectedTargetSha256: oldSha,
      db,
    });

    expect(pulled.backupPath).toBeTruthy();
    expect(h.files.get(pulled.backupPath!)).toEqual(VALID_ZIP_BYTES);
    expect(h.files.get("/proj/deck.pptx")).toEqual(UPDATED_ZIP_BYTES);
  });

  it("classifies 403 exportSizeLimitExceeded with cloud edit URL", () => {
    const err = classifyGoogleApiError(
      403,
      JSON.stringify({
        error: {
          code: 403,
          message: "This file is too large to be exported.",
          errors: [{ reason: "exportSizeLimitExceeded" }],
        },
      }),
      { editUrl: "https://docs.google.com/presentation/d/big/edit", presentationId: "big" },
    );
    expect(err.code).toBe("export_size_limit");
    expect(err.editUrl).toBe("https://docs.google.com/presentation/d/big/edit");
  });
});
