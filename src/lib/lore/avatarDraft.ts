import { projectFileLock, readDir, readFile, removeDir, removeFile, renamePath, statPath, writeBinaryFile, writeFile } from "../fs/fileio";
import { normalizePathSegments, pathKey, projectRelative, toPosixPath } from "../paths";
import type { LoreAvatarTarget } from "./avatarSources";
import type { GeneratedImage } from "../ai/image";

export type AvatarCount = 1 | 2 | 3 | 4;
export interface AvatarDraftSettings {
  modelId: string | null;
  instruction: string;
  count: AvatarCount;
  selectedId: string | null;
  /** Null follows the current model's default reference selection. */
  referenceFiles: string[] | null;
  /** Null includes all entry facets; an array restricts to those facet files. */
  facetFiles: string[] | null;
}

export interface AvatarCandidate {
  id: string;
  path: string;
  layer?: string;
}

type BatchStatus = "running" | "complete" | "partial" | "failed";
export interface AvatarBatchRecord {
  id: string;
  startedAt: number;
  modelId: string;
  instruction: string;
  requested: AvatarCount;
  referenceFiles: string[];
  status: BatchStatus;
  issue?: "request" | "output" | "storage";
  layers?: Record<string, NonNullable<GeneratedImage["layer"]>>;
}
export interface AvatarBatch extends Omit<AvatarBatchRecord, "status"> {
  status: BatchStatus | "interrupted";
  candidates: AvatarCandidate[];
  missing: number;
}
export interface LoreAvatarDraft {
  settings: AvatarDraftSettings;
  batches: AvatarBatch[];
  busy: boolean;
}

export interface AvatarAddress extends LoreAvatarTarget {
  purpose: "avatar" | "gallery";
  key: string;
  draftDir: string;
  locksDir: string;
}

export function avatarAddress(target: LoreAvatarTarget, purpose: AvatarAddress["purpose"] = "avatar"): AvatarAddress {
  const root = normalizePathSegments(target.projectPath);
  const projectPath = /^[a-z]:$/i.test(root) ? `${root}/` : root;
  const metadata = `${projectPath.replace(/\/$/, "")}/.ai-writer`;
  const relative = projectRelative(`${metadata}/lore`, target.entryDir);
  if (!/^(?:\/|[a-z]:\/)/i.test(toPosixPath(target.projectPath)) || !relative || !/^[^/]+\/[^/]+$/.test(relative)) {
    throw new Error("Invalid knowledge-base entry path");
  }
  const entryDir = `${metadata}/lore/${relative}`;
  const dirName = purpose === "avatar" ? "lore-avatar" : "lore-gallery";
  const draftDir = `${metadata}/tmp/${dirName}/${relative}`;
  return { projectPath, entryDir, purpose, draftDir, locksDir: `${metadata}/tmp/${dirName}-locks/${relative}`, key: pathKey(draftDir) };
}

const defaultAvatarSettings = (): AvatarDraftSettings => ({
  modelId: null, instruction: "", count: 1, selectedId: null, referenceFiles: null, facetFiles: null,
});

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CANDIDATE_FILE = /^[1-4]\.(?:png|jpe?g|webp)$/;
const GALLERY_CANDIDATE_FILE = /^[1-9]\d{0,2}\.(?:png|jpe?g|webp|gif)$/;
const validCandidateFile = (address: AvatarAddress, file: string) =>
  (address.purpose === "gallery" ? GALLERY_CANDIDATE_FILE : CANDIDATE_FILE).test(file);
const locks = new Map<string, Promise<unknown>>();
const busy = new Set<string>();
const running = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

export function subscribeToAvatarDraft(address: AvatarAddress, listener: () => void): () => void {
  const group = listeners.get(address.key) ?? new Set();
  group.add(listener);
  listeners.set(address.key, group);
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(address.key);
  };
}

export function avatarDraftChanged(address: AvatarAddress): void {
  for (const listener of listeners.get(address.key) ?? []) {
    try { listener(); } catch (error) { console.warn("[lore avatar] listener failed", error); }
  }
}

async function withAvatarDraftLock<T>(address: AvatarAddress, action: () => Promise<T>): Promise<T> {
  const next = (locks.get(address.key) ?? Promise.resolve()).catch(() => {}).then(action);
  locks.set(address.key, next);
  try { return await next; }
  finally { if (locks.get(address.key) === next) locks.delete(address.key); }
}

async function withFileLock<T>(address: AvatarAddress, suffix: string, wait: boolean, action: () => Promise<T>): Promise<T> {
  const path = `${address.locksDir}/${suffix}.lock`;
  const token = crypto.randomUUID();
  if (!await projectFileLock(path, address.projectPath, { action: "acquire", token, wait })) {
    throw new Error("This avatar draft already has an active operation");
  }
  try { return await action(); }
  finally { await projectFileLock(path, address.projectPath, { action: "release", token }); }
}

export function withAvatarDraftWrite<T>(address: AvatarAddress, action: () => Promise<T>): Promise<T> {
  return withAvatarDraftLock(address, () => withFileLock(address, "draft", true, action));
}

/** Both destinations can write avatar.<ext>; serialize those writes across both draft modes. */
export function withLoreImageDestination<T>(target: LoreAvatarTarget, action: () => Promise<T>): Promise<T> {
  return withFileLock(avatarAddress(target), "destination", true, action);
}

/** Acquire synchronously, before validation or keychain/network work can yield. */
export async function withAvatarOperation<T>(address: AvatarAddress, action: () => Promise<T>): Promise<T> {
  if (busy.has(address.key)) throw new Error("This avatar draft already has an active operation");
  busy.add(address.key);
  avatarDraftChanged(address);
  try { return await withFileLock(address, "operation", false, action); }
  finally {
    busy.delete(address.key);
    avatarDraftChanged(address);
  }
}

function batchDir(address: AvatarAddress, id: string): string {
  if (!UUID.test(id)) throw new Error("Invalid avatar batch identifier");
  return `${address.draftDir}/${id}`;
}

export function setAvatarBatchRunning(address: AvatarAddress, id: string, active: boolean): void {
  const key = batchDir(address, id);
  if (active) running.add(key);
  else running.delete(key);
}

async function readJson<T>(address: AvatarAddress, path: string): Promise<T | undefined> {
  if (!await statPath(path, address.projectPath)) return undefined;
  return JSON.parse(await readFile(path, address.projectPath)) as T;
}

async function writeAtomic(address: AvatarAddress, path: string, write: (tmp: string) => Promise<void>): Promise<void> {
  // This check also refuses linked parent directories when the target is new.
  await statPath(path, address.projectPath);
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await write(tmp);
    await renamePath(tmp, path);
  } catch (error) {
    await removeFile(tmp).catch(() => {});
    throw error;
  }
}

export function writeAvatarSettings(address: AvatarAddress, settings: AvatarDraftSettings): Promise<void> {
  return writeAtomic(address, `${address.draftDir}/settings.json`, path => writeFile(path, JSON.stringify(settings)));
}

export function writeAvatarBatch(address: AvatarAddress, record: AvatarBatchRecord): Promise<void> {
  return writeAtomic(address, `${batchDir(address, record.id)}/batch.json`, path => writeFile(path, JSON.stringify(record)));
}

export function writeAvatarCandidate(
  address: AvatarAddress, batchId: string, file: string, bytes: Uint8Array,
): Promise<void> {
  if (!validCandidateFile(address, file)) throw new Error("Invalid image candidate filename");
  return writeAtomic(address, `${batchDir(address, batchId)}/${file}`, path => writeBinaryFile(path, bytes));
}

export async function readAvatarSettings(address: AvatarAddress): Promise<AvatarDraftSettings> {
  return { ...defaultAvatarSettings(), ...await readJson<Partial<AvatarDraftSettings>>(address, `${address.draftDir}/settings.json`) };
}

export async function readGallerySettings<T extends AvatarDraftSettings>(address: AvatarAddress, defaults: T): Promise<T> {
  return { ...defaults, ...await readJson<Partial<T>>(address, `${address.draftDir}/settings.json`) };
}

export function readAvatarBatch<T extends AvatarBatchRecord>(address: AvatarAddress, id: string): Promise<T | undefined> {
  return readJson<T>(address, `${batchDir(address, id)}/batch.json`);
}

export async function findAvatarCandidate(address: AvatarAddress, id: string | null): Promise<AvatarCandidate | null> {
  if (!id) return null;
  const parts = id.split("/");
  const [batchId, file] = parts;
  if (parts.length !== 2 || !UUID.test(batchId) || !validCandidateFile(address, file)) return null;
  const dir = batchDir(address, batchId);
  const record = await readJson<AvatarBatchRecord>(address, `${dir}/batch.json`);
  if (record?.id !== batchId) return null;
  const path = `${dir}/${file}`;
  const info = await statPath(path, address.projectPath);
  return info && !info.isDir ? { id, path } : null;
}

export async function readAvatarDraft(address: AvatarAddress): Promise<LoreAvatarDraft> {
  const settings = await readAvatarSettings(address);
  const localActive = busy.has(address.key);
  const remoteActive = !localActive && await projectFileLock(`${address.locksDir}/operation.lock`, address.projectPath, { action: "probe" });
  const batches: AvatarBatch[] = [];
  if (await statPath(address.draftDir, address.projectPath)) {
    for (const dir of await readDir(address.draftDir)) {
      if (!dir.isDirectory || !UUID.test(dir.name)) continue;
      const record = await readJson<AvatarBatchRecord>(address, `${dir.path}/batch.json`);
      if (!record || record.id !== dir.name) continue;
      const candidateFiles = (await readDir(dir.path)).filter(file => !file.isDirectory && validCandidateFile(address, file.name))
        .sort((a, b) => parseInt(a.name, 10) - parseInt(b.name, 10));
      const checked = await Promise.all(candidateFiles.map(async file => {
        const info = await statPath(file.path, address.projectPath).catch(() => null);
        const layer = record.layers?.[file.name];
        return info && !info.isDir ? { id: `${record.id}/${file.name}`, path: file.path,
          ...(layer ? { layer: layer.name || layer.description || file.name } : {}) } : null;
      }));
      const candidates = checked.filter(item => item !== null);
      const status = record.status === "running" && !remoteActive && !running.has(batchDir(address, record.id)) ? "interrupted" : record.status;
      batches.push({ ...record, status, candidates, missing: Math.max(0, record.requested - candidates.length) });
    }
  }
  batches.sort((a, b) => b.startedAt - a.startedAt);
  if (settings.selectedId && !batches.some(batch => batch.candidates.some(item => item.id === settings.selectedId))) {
    settings.selectedId = null;
  }
  return { settings, batches, busy: localActive || remoteActive };
}

/** Detach atomically after a successful avatar write so reopening starts fresh. */
export async function clearAvatarDraft(address: AvatarAddress): Promise<void> {
  const detached = `${address.draftDir}.${crypto.randomUUID()}.cleared`;
  await renamePath(address.draftDir, detached);
  await removeDir(detached).catch(error => console.warn("[lore avatar] could not remove applied draft", error));
}
