import { appDataDir } from "@tauri-apps/api/path";
import { readDir, removeFile } from "../fs/fileio";
import { joinPath } from "../paths";
import { readPref, writePref } from "../prefs";

const LIMIT_PREF = "app:kbLocalBackupLimit";
const DEFAULT_LIMIT = 10;
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}-\d{4}-.+\.zip$/s;

export async function localBackupsDir(): Promise<string> {
  return joinPath(await appDataDir(), "backups");
}

function isBackupLimit(limit: number): boolean {
  return Number.isSafeInteger(limit) && limit >= 1;
}

export function readBackupLimit(): number {
  const limit = Number(readPref(LIMIT_PREF));
  return isBackupLimit(limit) ? limit : DEFAULT_LIMIT;
}

export function writeBackupLimit(limit: number): void {
  if (!isBackupLimit(limit)) throw new RangeError("Invalid local backup limit");
  writePref(LIMIT_PREF, String(limit));
}

export async function cleanLocalBackups(limit: number): Promise<number> {
  if (!isBackupLimit(limit)) throw new RangeError("Invalid local backup limit");
  const root = await localBackupsDir();
  const backups = (await readDir(root))
    .filter(({ isDirectory, name }) => !isDirectory && BACKUP_NAME.test(name))
    // The archive name starts with a fixed-width local timestamp. The project
    // suffix provides a stable tie-break when multiple backups share a minute.
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  const excess = Math.max(0, backups.length - limit);
  for (const { path } of backups.slice(0, excess)) {
    await removeFile(path);
  }
  return excess;
}
