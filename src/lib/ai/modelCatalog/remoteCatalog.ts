/**
 * Online model catalog — download, verify, update and remove official model
 * parameter packs published in `models/` on GitHub.
 *
 * Mirrors `src/lib/theme/catalog.ts`:
 * - Requests go through `lib/http.ts` with privacy purpose `"models"` (scoped
 *   to `"/"` per mirror host; never sends project data or API keys).
 * - Multi-source mirror fallback across jsDelivr / Fastly jsDelivr / GitHub Raw.
 * - Zero automatic background requests: fetched only when the author explicitly
 *   opens the Online Catalog tab or clicks 检查更新 / 刷新.
 * - Downloaded bytes are verified against pinned `size` + `sha256` and parsed
 *   through `validateModelPackText` (0 fatal problems + matching `pack.id`)
 *   before atomic `.part` + rename write into `<appDataDir>/models/`.
 * - Local sync state lives in `.catalog-installed.json` inside `modelsDir()`;
 *   dotfiles are ignored automatically by `scan.ts`.
 */
import { fetch as privacyFetch } from "../../http";
import { fileExists, readFile, removeFile, renamePath, writeFile } from "../../fs/fileio";
import { joinPath } from "../../paths";
import { builtinPackRawById } from "./builtins";
import { ensureModelsDir, MODEL_FILE_EXT, modelsDir } from "./scan";
import { reloadUserModelPacks } from "./store";
import { isSafePackId, validateModelPackText } from "./validate";

const fetch: typeof globalThis.fetch = (input, init) => privacyFetch(input, init, "models");

export const MODEL_CATALOG_GITHUB_URL = "https://github.com/Joycai/simple-ai-writer/tree/main/models";
const CATALOG_INDEX_FILE = "index.json";
export const MODEL_CATALOG_RECORD_FILE = ".catalog-installed.json";

const DEFAULT_MIRRORS = [
  (path: string) => `https://cdn.jsdelivr.net/gh/Joycai/simple-ai-writer@main/models/${path}`,
  (path: string) => `https://fastly.jsdelivr.net/gh/Joycai/simple-ai-writer@main/models/${path}`,
  (path: string) => `https://raw.githubusercontent.com/Joycai/simple-ai-writer/main/models/${path}`,
] as const;

const FRESH_MIRRORS = [
  (path: string) => `https://raw.githubusercontent.com/Joycai/simple-ai-writer/main/models/${path}`,
  (path: string, bust: number) => `https://cdn.jsdelivr.net/gh/Joycai/simple-ai-writer@main/models/${path}?t=${bust}`,
  (path: string, bust: number) => `https://fastly.jsdelivr.net/gh/Joycai/simple-ai-writer@main/models/${path}?t=${bust}`,
] as const;

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 20_000;

export interface CatalogModelPack {
  id: string;
  file: string;
  vendor: string;
  family?: string;
  name: string;
  desc?: { zh: string; en: string };
  version: string;
  modelCount: number;
  checkedAt?: string;
  size: number;
  sha256: string;
}

export interface ModelCatalogIndex {
  schemaVersion: number;
  packs: CatalogModelPack[];
}

export interface InstalledModelRecord {
  version: string;
  sha256: string;
  installedAt: string;
}

export type ModelCatalogStatus = "builtin-current" | "available" | "installed" | "update" | "modified";

export interface ModelCatalogItemState {
  status: ModelCatalogStatus;
  localSha256?: string;
  builtinSha256?: string;
  installedVersion?: string;
}

export type ModelCatalogErrorCode = "network" | "integrity" | "invalid" | "disk" | "privacy";

export class ModelCatalogError extends Error {
  constructor(readonly code: ModelCatalogErrorCode, message: string) {
    super(message);
    this.name = "ModelCatalogError";
  }
}

export interface ModelCatalogUpdateSummary {
  catalog: ModelCatalogIndex;
  states: Record<string, ModelCatalogItemState>;
  updateCount: number;
  modifiedCount: number;
  installedCount: number;
}

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let sessionCache: ModelCatalogIndex | null = null;
let builtinHashCache: Map<string, string> | null = null;

/** Clear the in-memory session cache (used by tests). */
export function clearModelCatalogCache(): void {
  sessionCache = null;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function builtinHashes(): Promise<Map<string, string>> {
  if (builtinHashCache) return builtinHashCache;
  const encoder = new TextEncoder();
  const out = new Map<string, string>();
  for (const [id, text] of builtinPackRawById().entries()) {
    out.set(id, await sha256Hex(encoder.encode(text)));
  }
  builtinHashCache = out;
  return out;
}

function isSafeModelFileName(file: string): boolean {
  return (
    file.endsWith(MODEL_FILE_EXT)
    && !file.includes("/")
    && !file.includes("\\")
    && !file.includes("..")
    && !file.startsWith(".")
  );
}

function isCatalogModelPack(value: unknown): value is CatalogModelPack {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !isSafePackId(v.id)) return false;
  if (typeof v.file !== "string" || !isSafeModelFileName(v.file)) return false;
  if (v.file !== `${v.id}${MODEL_FILE_EXT}`) return false;
  if (typeof v.vendor !== "string" || !v.vendor) return false;
  const fam = v.family;
  if (fam !== undefined && typeof fam !== "string") return false;
  if (typeof v.name !== "string" || !v.name) return false;
  if (v.desc !== undefined) {
    if (!v.desc || typeof v.desc !== "object") return false;
    const desc = v.desc as Record<string, unknown>;
    if (typeof desc.zh !== "string" || typeof desc.en !== "string") return false;
  }
  if (typeof v.version !== "string" || !v.version) return false;
  if (typeof v.modelCount !== "number" || !Number.isFinite(v.modelCount) || !Number.isInteger(v.modelCount) || v.modelCount < 0) return false;
  if (v.checkedAt !== undefined && typeof v.checkedAt !== "string") return false;
  if (typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(v.sha256)) return false;
  if (typeof v.size !== "number" || !Number.isFinite(v.size) || v.size <= 0) return false;
  return true;
}

/** Validate raw `models/index.json`. Built-in IDs are intentionally allowed so remote updates can supersede them. */
export function parseModelCatalogIndex(raw: unknown): ModelCatalogIndex {
  if (!raw || typeof raw !== "object") {
    throw new ModelCatalogError("invalid", "model catalog index is not an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.packs)) {
    throw new ModelCatalogError("invalid", "unsupported model catalog schemaVersion");
  }
  const packs: CatalogModelPack[] = [];
  const seen = new Set<string>();
  for (const item of obj.packs) {
    if (!isCatalogModelPack(item)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    packs.push({ ...item, sha256: item.sha256.toLowerCase() });
  }
  return { schemaVersion: 1, packs };
}

/**
 * 5-state classification comparing remote, local user file, bundled built-in, and install record.
 * - Local file present:
 *   - matches remote -> `installed`
 *   - differs, matches install record -> `update`
 *   - differs, no matching install record -> `modified`
 * - No local file:
 *   - built-in matches remote -> `builtin-current`
 *   - built-in differs from remote -> `update`
 *   - not built-in -> `available`
 */
export function classifyModelPackStatus(
  item: Pick<CatalogModelPack, "sha256">,
  localSha256: string | undefined,
  builtinSha256: string | undefined,
  record: Pick<InstalledModelRecord, "sha256"> | undefined,
): ModelCatalogStatus {
  const remote = item.sha256.toLowerCase();
  if (localSha256) {
    const local = localSha256.toLowerCase();
    if (local === remote) return "installed";
    if (record && record.sha256.toLowerCase() === local) return "update";
    return "modified";
  }
  if (builtinSha256) {
    return builtinSha256.toLowerCase() === remote ? "builtin-current" : "update";
  }
  return "available";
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
        throw new ModelCatalogError("privacy", error instanceof Error ? error.message : String(error));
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
    throw new ModelCatalogError("integrity", `${relPath}: downloaded bytes did not match expected sha256`);
  }
  throw new ModelCatalogError("network", `${relPath}: no model catalog mirror reachable`);
}

async function onDisk<T>(what: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    throw new ModelCatalogError("disk", `${what}: ${error instanceof Error ? error.message : String(error)}`);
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

/** Fetch `models/index.json`, using session cache unless `bypassCache` is true. */
export async function fetchModelCatalog(opts: { bypassCache?: boolean } = {}): Promise<ModelCatalogIndex> {
  if (sessionCache && !opts.bypassCache) return sessionCache;
  const bytes = await fetchFromMirrors(CATALOG_INDEX_FILE, { bypassCache: opts.bypassCache });
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new ModelCatalogError("invalid", `invalid catalog JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const index = parseModelCatalogIndex(parsed);
  sessionCache = index;
  return index;
}

async function readCatalogRecords(): Promise<Record<string, InstalledModelRecord>> {
  if (!isTauri()) return {};
  try {
    const path = joinPath(await modelsDir(), MODEL_CATALOG_RECORD_FILE);
    if (!(await fileExists(path))) return {};
    const parsed = JSON.parse(await readFile(path)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, InstalledModelRecord> = {};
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

async function writeCatalogRecords(records: Record<string, InstalledModelRecord>): Promise<void> {
  const dir = await ensureModelsDir();
  const path = joinPath(dir, MODEL_CATALOG_RECORD_FILE);
  const text = JSON.stringify(records, null, 2) + "\n";
  await onDisk(MODEL_CATALOG_RECORD_FILE, () => writeAside(path, text));
}

let recordQueue: Promise<void> = Promise.resolve();

async function mutateCatalogRecords(
  mutator: (records: Record<string, InstalledModelRecord>) => boolean | void,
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

export async function inspectModelCatalogStates(
  items: readonly CatalogModelPack[],
): Promise<Record<string, ModelCatalogItemState>> {
  const states: Record<string, ModelCatalogItemState> = {};
  const builtins = await builtinHashes();
  if (!isTauri()) {
    for (const item of items) {
      const builtinSha256 = builtins.get(item.id);
      states[item.id] = {
        status: classifyModelPackStatus(item, undefined, builtinSha256, undefined),
        ...(builtinSha256 ? { builtinSha256 } : {}),
      };
    }
    return states;
  }
  const dir = await modelsDir();
  const records = await readCatalogRecords();
  const encoder = new TextEncoder();
  await Promise.all(items.map(async (item) => {
    const filePath = joinPath(dir, `${item.id}${MODEL_FILE_EXT}`);
    let localSha256: string | undefined;
    try {
      if (await fileExists(filePath)) {
        const text = await readFile(filePath);
        localSha256 = await sha256Hex(encoder.encode(text));
      }
    } catch {
      localSha256 = undefined;
    }
    const builtinSha256 = builtins.get(item.id);
    const record = records[item.id];
    const status = classifyModelPackStatus(item, localSha256, builtinSha256, record);
    states[item.id] = {
      status,
      ...(localSha256 ? { localSha256 } : {}),
      ...(builtinSha256 ? { builtinSha256 } : {}),
      ...(record?.version ? { installedVersion: record.version } : {}),
    };
  }));
  return states;
}

/** Explicit update check: bypasses cache and compares remote index against local & built-in packs. */
export async function checkModelCatalogUpdates(): Promise<ModelCatalogUpdateSummary> {
  const catalog = await fetchModelCatalog({ bypassCache: true });
  const states = await inspectModelCatalogStates(catalog.packs);
  let updateCount = 0;
  let modifiedCount = 0;
  let installedCount = 0;
  for (const item of catalog.packs) {
    const st = states[item.id]?.status;
    if (st === "update") updateCount++;
    else if (st === "modified") modifiedCount++;
    if (st === "installed" || st === "modified") installedCount++;
  }
  return { catalog, states, updateCount, modifiedCount, installedCount };
}

/** Download, verify integrity + schema validity, write atomically, record state, and refresh registry. */
export async function installCatalogModelPack(item: CatalogModelPack): Promise<void> {
  if (!isSafePackId(item.id) || !isSafeModelFileName(item.file) || item.file !== `${item.id}${MODEL_FILE_EXT}`) {
    throw new ModelCatalogError("invalid", `unsafe model pack identifier: ${item.id}`);
  }
  const expectedSha = item.sha256.toLowerCase();
  const bytes = await fetchFromMirrors(encodeURIComponent(item.file), {
    bypassCache: true,
    verify: async (b) => b.length === item.size && (await sha256Hex(b)) === expectedSha,
  });
  const text = new TextDecoder().decode(bytes);
  const validation = validateModelPackText(text, item.file);
  if (!validation.pack || validation.problems.some((p) => p.fatal)) {
    throw new ModelCatalogError("invalid", `${item.file}: failed model pack schema validation`);
  }
  if (validation.pack.pack.id !== item.id) {
    throw new ModelCatalogError("invalid", `${item.file}: pack.id "${validation.pack.pack.id}" does not match "${item.id}"`);
  }
  const dir = await ensureModelsDir();
  const dest = joinPath(dir, `${item.id}${MODEL_FILE_EXT}`);
  await onDisk(item.file, () => writeAside(dest, text));
  await mutateCatalogRecords((records) => {
    records[item.id] = {
      version: item.version,
      sha256: expectedSha,
      installedAt: new Date().toISOString(),
    };
  });
  await reloadUserModelPacks();
}

/** Remove a user model pack file (restoring built-in if one exists), clear its sync record, and refresh registry. */
export async function removeCatalogModelPack(id: string, fileName?: string): Promise<void> {
  if (fileName) {
    if (!isSafeModelFileName(fileName)) {
      throw new ModelCatalogError("invalid", `unsafe model pack file name: ${fileName}`);
    }
  } else if (!isSafePackId(id)) {
    throw new ModelCatalogError("invalid", `unsafe model pack identifier: ${id}`);
  }
  const targetName = fileName ?? `${id}${MODEL_FILE_EXT}`;
  const dir = await modelsDir();
  const dest = joinPath(dir, targetName);
  if (await fileExists(dest)) {
    await onDisk(targetName, () => removeFile(dest));
  }
  if (isSafePackId(id)) {
    await mutateCatalogRecords((records) => {
      if (!(id in records)) return false;
      delete records[id];
      return true;
    });
  }
  await reloadUserModelPacks();
}

/** Export either a built-in pack's raw JSON or a clean starter custom pack template. */
export function exportModelPackTemplate(packId?: string): string {
  if (packId) {
    const raw = builtinPackRawById().get(packId);
    if (raw) return raw;
  }
  return `${JSON.stringify({
    schemaVersion: 1,
    pack: {
      id: "custom-models",
      vendor: "Custom",
      name: "Custom Models",
      desc: {
        zh: "用户自定义模型参数包示例。",
        en: "Example user-defined model parameter pack.",
      },
      version: "1.0.0",
    },
    defaults: {
      type: "multimodal",
      modalities: {
        input: ["text", "image"],
        output: ["text"],
      },
    },
    models: [
      {
        id: "my-model-1",
        name: "My Model 1",
        limits: {
          contextSize: 128000,
          maxOutput: 16384,
        },
        thinking: {
          mode: "optional",
          effortFamily: "openai",
          levels: ["off", "low", "medium", "high"],
        },
        tools: {
          strictJsonSchema: true,
        },
      },
    ],
  }, null, 2)}\n`;
}
