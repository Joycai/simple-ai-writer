import { beforeEach, describe, expect, it, vi } from "vitest";
import { readDir, removeFile } from "../../fs/fileio";
import { readPref, writePref } from "../../prefs";
import { cleanLocalBackups, readBackupLimit, writeBackupLimit } from "../backups";

vi.mock("@tauri-apps/api/path", () => ({ appDataDir: async () => "/app-data" }));
vi.mock("../../fs/fileio", () => ({ readDir: vi.fn(), removeFile: vi.fn() }));
vi.mock("../../prefs", () => ({ readPref: vi.fn(), writePref: vi.fn() }));

function entry(name: string, isDirectory = false) {
  return { name, path: `/app-data/backups/${name}`, isDirectory };
}

beforeEach(() => vi.resetAllMocks());

describe("local knowledge base backup cleanup", () => {
  it("deletes excess backups oldest first and leaves unrelated entries alone", async () => {
    const oldest = entry("2025-12-31-2359-project.zip");
    const middle = entry("2026-01-01-0001-project.zip");
    const newest = entry("2026-01-02-0001-other-project.zip");
    vi.mocked(readDir).mockResolvedValue([
      middle, newest, entry("notes.zip"), entry("2025-12-30-2359-directory.zip", true), oldest,
    ]);

    expect(await cleanLocalBackups(1)).toBe(2);
    expect(readDir).toHaveBeenCalledWith("/app-data/backups");
    expect(vi.mocked(removeFile).mock.calls).toEqual([[oldest.path], [middle.path]]);
  });

  it("does not touch the filesystem for an invalid limit or delete below the limit", async () => {
    await expect(cleanLocalBackups(0)).rejects.toThrow(RangeError);
    expect(readDir).not.toHaveBeenCalled();

    vi.mocked(readDir).mockResolvedValue([entry("2026-01-02-0001-project.zip")]);
    expect(await cleanLocalBackups(2)).toBe(0);
    expect(removeFile).not.toHaveBeenCalled();
  });

  it("defaults to ten and persists a valid machine-local limit", () => {
    vi.mocked(readPref).mockReturnValue("1.5");
    expect(readBackupLimit()).toBe(10);
    writeBackupLimit(4);
    expect(writePref).toHaveBeenCalledWith("app:kbLocalBackupLimit", "4");
    vi.mocked(readPref).mockReturnValue("4");
    expect(readBackupLimit()).toBe(4);
  });
});
