import { appDataDir } from "@tauri-apps/api/path";
import { fileExists, readDir, removeFile, renamePath, statPath } from "../fs/fileio";
import { joinPath } from "../paths";
import { readPref, readPrefConfirmed, writePref } from "../prefs";

const LIMIT_PREF = "app:kbLocalBackupLimit";
const DEFAULT_LIMIT = 10;
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}-\d{4}-.+\.zip$(?!.)/s;

async function localBackupsDir(): Promise<string> {
  return joinPath(await appDataDir(), "backups");
}

export async function newBackupPath(stamp: string, project: string): Promise<string> {
  const id = crypto.randomUUID();
  const encoder = new TextEncoder();
  // Leave room for the optional companion file on filesystems with a
  // 255-byte component limit, without cutting a Unicode character in half.
  const budget = 255 - encoder.encode(`${stamp}--${id}.zip.profile.json`).length;
  let bytes = 0;
  let stem = "";
  for (const character of project) {
    bytes += encoder.encode(character).length;
    if (bytes > budget) break;
    stem += character;
  }
  return `${await localBackupsDir()}/${stamp}-${stem}-${id}.zip`;
}

function isBackupLimit(limit: number): boolean {
  return Number.isSafeInteger(limit) && limit >= 1;
}

function parseBackupLimit(value: string | null): number {
  const limit = Number(value);
  return isBackupLimit(limit) ? limit : DEFAULT_LIMIT;
}

export function readBackupLimit(): number {
  return parseBackupLimit(readPref(LIMIT_PREF));
}

export async function readBackupLimitConfirmed(): Promise<number> {
  return parseBackupLimit(await readPrefConfirmed(LIMIT_PREF));
}

export function writeBackupLimit(limit: number): void {
  if (!isBackupLimit(limit)) throw new RangeError("Invalid local backup limit");
  writePref(LIMIT_PREF, String(limit));
}

export async function cleanLocalBackups(limit: number): Promise<number> {
  if (!isBackupLimit(limit)) throw new RangeError("Invalid local backup limit");
  const root = await localBackupsDir();
  const pendingDir = joinPath(root, ".deleting");
  const isBackup = ({ isDirectory, name }: { isDirectory: boolean; name: string }) =>
    !isDirectory && BACKUP_NAME.test(name);

  // A moved ZIP is the durable record of a selected deletion. Keep it until
  // its companion is gone so a locked file or restart is recoverable on retry.
  const finishDeletion = async (name: string, pendingPath: string) => {
    const original = `${root}/${name}`;
    // A legacy writer may still reuse a filename. Preserve its companion.
    if (!await fileExists(original)) await removeFile(`${original}.profile.json`);
    await removeFile(pendingPath);
  };

  const pending = (await readDir(pendingDir)).filter(isBackup);
  for (const { name, path } of pending) await finishDeletion(name, path);

  const candidates = (await readDir(root)).filter(isBackup);
  if (candidates.length <= limit) return pending.length;

  // The timestamp in the name is local time and can go backwards when the
  // timezone or DST offset changes. Rank the archives by their epoch times.
  const backups: { name: string; path: string; modifiedMs: number }[] = [];
  for (const { name, path } of candidates) {
    const stat = await statPath(path);
    if (!stat || stat.isDir) continue;
    if (stat.modifiedMs === null) throw new Error(`Backup timestamp unavailable: ${name}`);
    backups.push({ name, path, modifiedMs: stat.modifiedMs });
  }
  backups.sort((a, b) => a.modifiedMs - b.modifiedMs || a.name.localeCompare(b.name, "en"));
  const excess = Math.max(0, backups.length - limit);
  for (const { name, path } of backups.slice(0, excess)) {
    const pendingPath = `${pendingDir}/${name}`;
    await renamePath(path, pendingPath);
    await finishDeletion(name, pendingPath);
  }
  return pending.length + excess;
}
