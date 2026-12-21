/**
 * Online theme catalog — download, verify, update and remove official external
 * themes published in `themes/` on GitHub.
 *
 * Mirrors `fontPacks.ts` conventions:
 * - Requests go through `lib/http.ts` with privacy purpose `"themes"` (no
 *   project data, scoped to `"/"` per mirror host).
 * - Multi-source mirror fallback across jsDelivr / Fastly jsDelivr / GitHub Raw.
 * - Zero automatic background requests: the index is fetched only when the
 *   author opens the catalog drawer or clicks 检查更新 / 刷新.
 * - Downloaded bytes are verified against pinned `size` + `sha256` and (when a
 *   CSSOM is present) validated through `validateThemeText` before being
 *   written atomically via `.part` + rename.
 * - Local install state lives in `.catalog-installed.json` inside
 *   `themesDir()`; because it starts with `.` and is not `.css`, `scan.ts`
 *   ignores it automatically.
 *
 * Lib layer: no store imports. UI calls `useThemeStore.getState().reload()`
 * after install / update / remove so the grids and active theme repaint.
 */
import { fetch as privacyFetch } from "../http";
import { fileExists, readFile, removeFile, renamePath, writeFile } from "../fs/fileio";
import { joinPath } from "../paths";
import { CONTENT_IDS } from "./contentColors";
import { TOKEN_CONTRACT } from "./contractData";
import {
  BUILTIN_MARKDOWN_IDS,
  BUILTIN_UI_IDS,
  THEME_FILE_EXT,
  readThemeMeta,
  type ThemeKind,
} from "./manifest";
import { ensureThemesDir, themesDir } from "./scan";
import type { ColorScheme } from "./scheme";
import { validateThemeText } from "./validate";

const fetch: typeof globalThis.fetch = (input, init) => privacyFetch(input, init, "themes");

export const CATALOG_GITHUB_URL = "https://github.com/Joycai/simple-ai-writer/tree/main/themes";
const CATALOG_INDEX_FILE = "index.json";
export const CATALOG_RECORD_FILE = ".catalog-installed.json";

const DEFAULT_MIRRORS = [
  (path: string) => `https://cdn.jsdelivr.net/gh/Joycai/simple-ai-writer@main/themes/${path}`,
  (path: string) => `https://fastly.jsdelivr.net/gh/Joycai/simple-ai-writer@main/themes/${path}`,
  (path: string) => `https://raw.githubusercontent.com/Joycai/simple-ai-writer/main/themes/${path}`,
] as const;

const FRESH_MIRRORS = [
  (path: string) => `https://raw.githubusercontent.com/Joycai/simple-ai-writer/main/themes/${path}`,
  (path: string, bust: number) => `https://cdn.jsdelivr.net/gh/Joycai/simple-ai-writer@main/themes/${path}?t=${bust}`,
  (path: string, bust: number) => `https://fastly.jsdelivr.net/gh/Joycai/simple-ai-writer@main/themes/${path}?t=${bust}`,
] as const;

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 20_000;

interface CatalogThemePreview {
  bg: string;
  surface: string;
  text: string;
  accent: string;
  border: string;
}

export interface CatalogTheme {
  id: string;
  file: string;
  kind: ThemeKind;
  scheme?: ColorScheme;
  extends: string;
  name: string;
  desc: { zh: string; en: string };
  version: string;
  author?: string;
  sha256: string;
  size: number;
  preview?: CatalogThemePreview;
  pair?: string;
}

interface ThemeCatalogIndex {
  schemaVersion: number;
  themes: CatalogTheme[];
}

interface InstalledCatalogRecord {
  version: string;
  sha256: string;
  installedAt: string;
}

type CatalogItemStatus = "available" | "installed" | "update" | "modified";

export interface CatalogItemState {
  status: CatalogItemStatus;
  localSha256?: string;
  installedVersion?: string;
}

export type ThemeCatalogErrorCode = "network" | "integrity" | "invalid" | "disk" | "privacy";

export class ThemeCatalogError extends Error {
  constructor(readonly code: ThemeCatalogErrorCode, message: string) {
    super(message);
    this.name = "ThemeCatalogError";
  }
}

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let sessionCache: ThemeCatalogIndex | null = null;

/** Clear the in-memory session cache (used by tests). */
export function clearCatalogCache(): void {
  sessionCache = null;
}

function isReservedThemeId(id: string, kind: ThemeKind): boolean {
  if (kind === "ui") return BUILTIN_UI_IDS.includes(id);
  if (kind === "markdown-color") return CONTENT_IDS.includes(id);
  return BUILTIN_MARKDOWN_IDS.includes(id);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isSafeThemeFileName(file: string): boolean {
  return (
    file.endsWith(THEME_FILE_EXT)
    && !file.includes("/")
    && !file.includes("\\")
    && !file.includes("..")
    && !file.startsWith(".")
  );
}

function isSafeThemeId(id: string): boolean {
  return (
    id.length > 0
    && !id.includes("/")
    && !id.includes("\\")
    && !id.includes("..")
    && !id.startsWith(".")
  );
}

function isPreview(value: unknown): value is CatalogThemePreview {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return ["bg", "surface", "text", "accent", "border"].every((k) => typeof p[k] === "string" && p[k].length > 0);
}

function isCatalogTheme(value: unknown): value is CatalogTheme {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !isSafeThemeId(v.id)) return false;
  if (typeof v.file !== "string" || !isSafeThemeFileName(v.file)) return false;
  if (v.file !== `${v.id}${THEME_FILE_EXT}`) return false;
  if (v.kind !== "ui" && v.kind !== "markdown" && v.kind !== "markdown-color") return false;
  if (v.scheme !== undefined && v.scheme !== "light" && v.scheme !== "dark") return false;
  if ((v.kind === "ui" || v.kind === "markdown-color") && !v.scheme) return false;
  if (typeof v.extends !== "string" || !v.extends) return false;
  if (typeof v.name !== "string" || !v.name) return false;
  if (!v.desc || typeof v.desc !== "object") return false;
  const desc = v.desc as Record<string, unknown>;
  if (typeof desc.zh !== "string" || typeof desc.en !== "string") return false;
  if (typeof v.version !== "string" || !v.version) return false;
  if (v.author !== undefined && typeof v.author !== "string") return false;
  if (typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(v.sha256)) return false;
  if (typeof v.size !== "number" || !Number.isFinite(v.size) || v.size <= 0) return false;
  if (v.preview !== undefined && !isPreview(v.preview)) return false;
  if (v.pair !== undefined && typeof v.pair !== "string") return false;
  return true;
}

/** Validate raw catalog JSON and drop any entry targeting a reserved built-in id. */
export function parseCatalogIndex(raw: unknown): ThemeCatalogIndex {
  if (!raw || typeof raw !== "object") {
    throw new ThemeCatalogError("invalid", "catalog index is not an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.themes)) {
    throw new ThemeCatalogError("invalid", "unsupported catalog schemaVersion");
  }
  const themes: CatalogTheme[] = [];
  const seen = new Set<string>();
  for (const item of obj.themes) {
    if (!isCatalogTheme(item)) continue;
    if (isReservedThemeId(item.id, item.kind)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    themes.push({
      ...item,
      sha256: item.sha256.toLowerCase(),
    });
  }
  return { schemaVersion: 1, themes };
}

/**
 * Determine a theme's local status from disk hash and `.catalog-installed.json`.
 * - No local file -> `available`
 * - Local hash matches remote -> `installed`
 * - Local hash differs, matches the last catalog install record -> `update`
 * - Local hash differs and no matching install record (hand-edited or manually placed) -> `modified`
 */
export function classifyThemeStatus(
  item: Pick<CatalogTheme, "sha256">,
  localSha256: string | undefined,
  record: Pick<InstalledCatalogRecord, "sha256"> | undefined,
): CatalogItemStatus {
  if (!localSha256) return "available";
  const remote = item.sha256.toLowerCase();
  const local = localSha256.toLowerCase();
  if (local === remote) return "installed";
  if (record && record.sha256.toLowerCase() === local) return "update";
  return "modified";
}

function isPrivacyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.startsWith("PRIVACY_") || msg.includes("PRIVACY_CONSENT_REQUIRED") || msg.includes("PRIVACY_REDIRECT_BLOCKED");
}

function makeAbortInit(): RequestInit {
  const init: Record<string, unknown> = { connectTimeout: CONNECT_TIMEOUT_MS };
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  }
  return init as RequestInit;
}

async function fetchFromMirrors(
  relPath: string,
  opts: {
    bypassCache?: boolean;
    verify?: (bytes: Uint8Array) => Promise<boolean>;
  } = {},
): Promise<Uint8Array> {
  const bust = Date.now();
  const mirrors = opts.bypassCache ? FRESH_MIRRORS : DEFAULT_MIRRORS;
  let unreachable = 0;
  let mismatched = 0;
  for (const makeUrl of mirrors) {
    const url = makeUrl(relPath, bust);
    let bytes: Uint8Array;
    try {
      const res = await fetch(url, makeAbortInit());
      if (!res.ok) {
        unreachable++;
        continue;
      }
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (error) {
      if (isPrivacyError(error)) {
        throw new ThemeCatalogError("privacy", error instanceof Error ? error.message : String(error));
      }
      unreachable++;
      continue;
    }
    if (opts.verify && !(await opts.verify(bytes))) {
      mismatched++;
      continue;
    }
    return bytes;
  }
  if (mismatched > 0 && unreachable === 0) {
    throw new ThemeCatalogError("integrity", `${relPath}: downloaded bytes did not match expected sha256`);
  }
  throw new ThemeCatalogError("network", `${relPath}: no theme mirror reachable`);
}

async function onDisk<T>(what: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    throw new ThemeCatalogError("disk", `${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeAside(path: string, content: string): Promise<void> {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  const tmp = `${path}.${suffix}.part`;
  await writeFile(tmp, content);
  try {
    await renamePath(tmp, path);
  } catch (error) {
    await removeFile(tmp).catch(() => {});
    throw error;
  }
}

/** Fetch `themes/index.json`, using the session cache unless `bypassCache` is true. */
export async function fetchThemeCatalog(opts: { bypassCache?: boolean } = {}): Promise<ThemeCatalogIndex> {
  if (sessionCache && !opts.bypassCache) return sessionCache;
  const bytes = await fetchFromMirrors(CATALOG_INDEX_FILE, { bypassCache: opts.bypassCache });
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new ThemeCatalogError("invalid", `invalid catalog JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const index = parseCatalogIndex(parsed);
  sessionCache = index;
  return index;
}

async function readCatalogRecords(): Promise<Record<string, InstalledCatalogRecord>> {
  if (!isTauri()) return {};
  try {
    const path = joinPath(await themesDir(), CATALOG_RECORD_FILE);
    if (!(await fileExists(path))) return {};
    const parsed = JSON.parse(await readFile(path)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, InstalledCatalogRecord> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as Record<string, unknown>;
      if (typeof rec.version === "string" && typeof rec.sha256 === "string" && typeof rec.installedAt === "string") {
        out[k] = { version: rec.version, sha256: rec.sha256.toLowerCase(), installedAt: rec.installedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function writeCatalogRecords(records: Record<string, InstalledCatalogRecord>): Promise<void> {
  const dir = await ensureThemesDir();
  const path = joinPath(dir, CATALOG_RECORD_FILE);
  const text = JSON.stringify(records, null, 2) + "\n";
  await onDisk(CATALOG_RECORD_FILE, () => writeAside(path, text));
}

let recordQueue: Promise<void> = Promise.resolve();

async function mutateCatalogRecords(
  mutator: (records: Record<string, InstalledCatalogRecord>) => boolean | void,
): Promise<void> {
  let runError: unknown;
  const next = recordQueue.then(async () => {
    try {
      const records = await readCatalogRecords();
      if (mutator(records) === false) return;
      await writeCatalogRecords(records);
    } catch (error) {
      runError = error;
    }
  });
  recordQueue = next;
  await next;
  if (runError !== undefined) throw runError;
}

export async function inspectCatalogStates(items: CatalogTheme[]): Promise<Record<string, CatalogItemState>> {
  const states: Record<string, CatalogItemState> = {};
  if (!isTauri()) {
    for (const item of items) states[item.id] = { status: "available" };
    return states;
  }
  const dir = await themesDir();
  const records = await readCatalogRecords();
  const encoder = new TextEncoder();
  await Promise.all(items.map(async (item) => {
    const filePath = joinPath(dir, `${item.id}${THEME_FILE_EXT}`);
    let localSha256: string | undefined;
    try {
      if (await fileExists(filePath)) {
        const text = await readFile(filePath);
        localSha256 = await sha256Hex(encoder.encode(text));
      }
    } catch {
      localSha256 = undefined;
    }
    const record = records[item.id];
    const status = classifyThemeStatus(item, localSha256, record);
    states[item.id] = {
      status,
      ...(localSha256 ? { localSha256 } : {}),
      ...(record?.version ? { installedVersion: record.version } : {}),
    };
  }));
  return states;
}

export interface CatalogUpdateSummary {
  catalog: ThemeCatalogIndex;
  states: Record<string, CatalogItemState>;
  updateCount: number;
  modifiedCount: number;
  installedCount: number;
}

/** Explicit update check: always bypasses cache and compares against local files. */
export async function checkCatalogUpdates(): Promise<CatalogUpdateSummary> {
  const catalog = await fetchThemeCatalog({ bypassCache: true });
  const states = await inspectCatalogStates(catalog.themes);
  let updateCount = 0;
  let modifiedCount = 0;
  let installedCount = 0;
  for (const item of catalog.themes) {
    const st = states[item.id]?.status;
    if (st === "update") updateCount++;
    else if (st === "modified") modifiedCount++;
    if (st && st !== "available") installedCount++;
  }
  return { catalog, states, updateCount, modifiedCount, installedCount };
}

/** Download, verify integrity + validity, write atomically and record install metadata. */
export async function installCatalogTheme(item: CatalogTheme): Promise<void> {
  if (!isSafeThemeId(item.id) || !isSafeThemeFileName(item.file) || item.file !== `${item.id}${THEME_FILE_EXT}`) {
    throw new ThemeCatalogError("invalid", `unsafe theme identifier: ${item.id}`);
  }
  if (isReservedThemeId(item.id, item.kind)) {
    throw new ThemeCatalogError("invalid", `reserved theme id: ${item.id}`);
  }
  const expectedSha = item.sha256.toLowerCase();
  const bytes = await fetchFromMirrors(encodeURIComponent(item.file), {
    bypassCache: true,
    verify: async (b) => b.length === item.size && (await sha256Hex(b)) === expectedSha,
  });
  const text = new TextDecoder().decode(bytes);
  if (typeof document !== "undefined" && typeof CSSStyleSheet !== "undefined") {
    const validation = validateThemeText(text, item.id, TOKEN_CONTRACT);
    const meta = readThemeMeta(validation.meta).meta;
    if (!meta) {
      throw new ThemeCatalogError("invalid", `${item.file}: missing required theme metadata`);
    }
  }
  const dir = await ensureThemesDir();
  const dest = joinPath(dir, `${item.id}${THEME_FILE_EXT}`);
  await onDisk(item.file, () => writeAside(dest, text));
  await mutateCatalogRecords((records) => {
    records[item.id] = {
      version: item.version,
      sha256: expectedSha,
      installedAt: new Date().toISOString(),
    };
  });
}

/** Remove a theme CSS file from `themesDir()` and drop its record from `.catalog-installed.json`. */
export async function removeCatalogTheme(id: string): Promise<void> {
  if (!isSafeThemeId(id)) {
    throw new ThemeCatalogError("invalid", `unsafe theme identifier: ${id}`);
  }
  const dir = await themesDir();
  const dest = joinPath(dir, `${id}${THEME_FILE_EXT}`);
  if (await fileExists(dest)) {
    await onDisk(`${id}${THEME_FILE_EXT}`, () => removeFile(dest));
  }
  await mutateCatalogRecords((records) => {
    if (!(id in records)) return false;
    delete records[id];
    return true;
  });
}
