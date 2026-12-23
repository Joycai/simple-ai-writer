/**
 * The installation-level models folder — `<appDataDir>/models/`.
 *
 * Symmetric with `src/lib/theme/scan.ts`: no project-level directory by design.
 * Only `*.json` files are loaded; dotfiles (like `.catalog-installed.json`) and
 * reserved repository metadata files (`index.json`, `schema.json`) are skipped.
 */
import { fileExists, makeDir, readDir, readFile } from "../../fs/fileio";
import { joinPath } from "../../paths";
import type { RawPackInput } from "./types";

const MODELS_DIR_NAME = "models";
export const MODEL_FILE_EXT = ".json";
export const RESERVED_MODEL_FILES = new Set(["index.json", "schema.json"]);

let cachedDir: string | null = null;

export async function modelsDir(): Promise<string> {
  if (cachedDir) return cachedDir;
  const { appDataDir } = await import("@tauri-apps/api/path");
  cachedDir = joinPath(await appDataDir(), MODELS_DIR_NAME);
  return cachedDir;
}

/** Reset cached directory path (used by tests). */
export function resetModelsDirCacheForTest(): void {
  cachedDir = null;
}

/** Create the installation models folder if missing; returns its path. */
export async function ensureModelsDir(): Promise<string> {
  const dir = await modelsDir();
  if (!(await fileExists(dir))) await makeDir(dir);
  return dir;
}

export function isModelPackFileName(name: string): boolean {
  return (
    name.endsWith(MODEL_FILE_EXT)
    && !name.startsWith(".")
    && !RESERVED_MODEL_FILES.has(name)
  );
}

/** Read every user `*.json` model pack file in `dir`. Missing folder = empty list. */
export async function scanModelFiles(dir: string): Promise<RawPackInput[]> {
  let entries;
  try {
    entries = await readDir(dir);
  } catch {
    return [];
  }
  const out: RawPackInput[] = [];
  for (const e of entries) {
    if (e.isDirectory || !isModelPackFileName(e.name)) continue;
    try {
      out.push({ fileName: e.name, text: await readFile(e.path) });
    } catch (err) {
      out.push({ fileName: e.name, text: "", readError: String(err) });
    }
  }
  out.sort((a, b) => a.fileName.localeCompare(b.fileName));
  return out;
}
