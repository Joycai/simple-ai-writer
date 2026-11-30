import { beforeEach, describe, expect, it, vi } from "vitest";
import { fileExists, readDir, removeFile, renamePath, statPath, type DirEntry } from "../../fs/fileio";
import { baseName } from "../../paths";
import { readPref, readPrefConfirmed, writePref } from "../../prefs";
import { cleanLocalBackups, newBackupPath, readBackupLimit, readBackupLimitConfirmed, writeBackupLimit } from "../backups";

vi.mock("@tauri-apps/api/path", () => ({ appDataDir: async () => "/app-data" }));
vi.mock("../../fs/fileio", () => ({
  fileExists: vi.fn(), readDir: vi.fn(), removeFile: vi.fn(), renamePath: vi.fn(), statPath: vi.fn(),
}));
vi.mock("../../prefs", () => ({ readPref: vi.fn(), readPrefConfirmed: vi.fn(), writePref: vi.fn() }));

function entry(name: string, isDirectory = false) {
  return { name, path: `/app-data/backups/${name}`, isDirectory };
}

function pendingPath(name: string) {
  return `/app-data/backups/.deleting/${name}`;
}

function listBackups(backups: DirEntry[]) {
  vi.mocked(readDir).mockImplementation(async (path) => path === "/app-data/backups" ? backups : []);
}

beforeEach(() => vi.resetAllMocks());

describe("local knowledge base backup cleanup", () => {
  it("deletes excess backups oldest first and leaves unrelated entries alone", async () => {
    const oldest = entry("2025-12-31-2359-project\\name.zip");
    const oldestProfile = entry(`${oldest.name}.profile.json`);
    const middle = entry("2026-01-01-0001-project.zip");
    const newest = entry("2026-01-02-0001-other-project.zip");
    listBackups([
      middle, newest, entry("notes.zip"), entry("2025-12-30-2359-directory.zip", true), oldest, oldestProfile,
      entry(`${newest.name}.profile.json`),
    ]);
    vi.mocked(statPath).mockImplementation(async (path) => ({
      isDir: false, size: 1, modifiedMs: [oldest.path, middle.path, newest.path].indexOf(path),
    }));

    expect(await cleanLocalBackups(1)).toBe(2);
    expect(readDir).toHaveBeenCalledWith("/app-data/backups");
    expect(vi.mocked(renamePath).mock.calls).toEqual([
      [oldest.path, pendingPath(oldest.name)], [middle.path, pendingPath(middle.name)],
    ]);
    expect(vi.mocked(removeFile).mock.calls).toEqual([
      [oldestProfile.path], [pendingPath(oldest.name)], [`${middle.path}.profile.json`], [pendingPath(middle.name)],
    ]);
  });

  it("keeps the newest archive when the local clock goes backwards", async () => {
    const oldest = entry("2026-11-01-0159-project.zip");
    const newest = entry("2026-11-01-0101-project.zip");
    listBackups([newest, oldest]);
    vi.mocked(statPath).mockImplementation(async (path) => ({
      isDir: false, size: 1, modifiedMs: path === oldest.path ? 1 : 2,
    }));

    expect(await cleanLocalBackups(1)).toBe(1);
    expect(vi.mocked(renamePath).mock.calls).toEqual([[oldest.path, pendingPath(oldest.name)]]);
  });

  it("leaves all backups intact when it cannot determine which ones are oldest", async () => {
    listBackups([
      entry("2026-01-01-0001-project.zip"), entry("2026-01-02-0001-project.zip"),
    ]);
    vi.mocked(statPath).mockResolvedValue({ isDir: false, size: 1, modifiedMs: null });

    await expect(cleanLocalBackups(1)).rejects.toThrow("Backup timestamp unavailable");
    expect(removeFile).not.toHaveBeenCalled();
  });

  it("does not touch the filesystem for an invalid limit or delete below the limit", async () => {
    await expect(cleanLocalBackups(0)).rejects.toThrow(RangeError);
    expect(readDir).not.toHaveBeenCalled();

    listBackups([entry("2026-01-02-0001-project.zip")]);
    expect(await cleanLocalBackups(2)).toBe(0);
    expect(removeFile).not.toHaveBeenCalled();
  });

  it("retries an interrupted deletion even when the retained ZIP count is within the limit", async () => {
    const oldest = entry("2026-01-01-0001-project.zip");
    const newest = entry("2026-01-02-0001-project.zip");
    listBackups([oldest, newest]);
    vi.mocked(statPath).mockImplementation(async (path) => ({
      isDir: false, size: 1, modifiedMs: path === oldest.path ? 1 : 2,
    }));
    vi.mocked(removeFile).mockRejectedValueOnce(new Error("Profile is locked"));

    await expect(cleanLocalBackups(1)).rejects.toThrow("Profile is locked");
    expect(renamePath).toHaveBeenCalledWith(oldest.path, pendingPath(oldest.name));
    expect(removeFile).not.toHaveBeenCalledWith(pendingPath(oldest.name));

    listBackups([newest]);
    vi.mocked(readDir).mockResolvedValueOnce([{ ...oldest, path: pendingPath(oldest.name) }]);
    expect(await cleanLocalBackups(1)).toBe(1);
    expect(vi.mocked(removeFile).mock.calls).toEqual([
      [`${oldest.path}.profile.json`], [`${oldest.path}.profile.json`], [pendingPath(oldest.name)],
    ]);
  });

  it("preserves the companion of a legacy backup recreated at the original path", async () => {
    const backup = entry("2026-01-01-0001-project.zip");
    listBackups([backup]);
    vi.mocked(readDir).mockResolvedValueOnce([{ ...backup, path: pendingPath(backup.name) }]);
    vi.mocked(fileExists).mockResolvedValue(true);

    expect(await cleanLocalBackups(1)).toBe(1);
    expect(vi.mocked(removeFile).mock.calls).toEqual([[pendingPath(backup.name)]]);
  });

  it("leaves room for the companion suffix within the filesystem component limit", async () => {
    const path = await newBackupPath("2026-01-02-0001", "项目😀".repeat(30));
    const name = baseName(path);
    expect(new TextEncoder().encode(`${name}.profile.json`).length).toBeLessThanOrEqual(255);
    expect(name).toMatch(/^2026-01-02-0001-项目😀/u);
    expect(name).not.toContain("\uFFFD");
  });

  it("preserves a literal backslash in a POSIX project name", async () => {
    const path = await newBackupPath("2026-01-02-0001", "project\\name");
    expect(baseName(path)).toMatch(/^2026-01-02-0001-project\\name-/);
  });

  it("defaults to ten and persists a valid machine-local limit", () => {
    vi.mocked(readPref).mockReturnValue("1.5");
    expect(readBackupLimit()).toBe(10);
    writeBackupLimit(4);
    expect(writePref).toHaveBeenCalledWith("app:kbLocalBackupLimit", "4");
    vi.mocked(readPref).mockReturnValue("4");
    expect(readBackupLimit()).toBe(4);
  });

  it("confirms the saved limit from the shared preference database", async () => {
    vi.mocked(readPref).mockReturnValue("10");
    vi.mocked(readPrefConfirmed).mockResolvedValue("20");
    expect(await readBackupLimitConfirmed()).toBe(20);
    expect(readPrefConfirmed).toHaveBeenCalledWith("app:kbLocalBackupLimit");
  });
});
