import { builtinModelPackFiles } from "./builtins";
import { compileModelRegistry } from "./compile";
import { modelsDir, scanModelFiles } from "./scan";
import type { ModelRegistry, RawPackInput } from "./types";

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let registry: ModelRegistry | null = null;
let version = 0;
let reloadSeq = 0;
const listeners = new Set<() => void>();

function notify(): void {
  version++;
  for (const listener of listeners) listener();
}

function ensureBuilt(): ModelRegistry {
  if (!registry) {
    registry = compileModelRegistry(builtinModelPackFiles(), []);
  }
  return registry;
}

/** Synchronous access to the currently active merged model registry. */
export function currentModelRegistry(): ModelRegistry {
  return ensureBuilt();
}

export function modelRegistryVersion(): number {
  return version;
}

export function subscribeModelRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-scan `<appDataDir>/models/*.json` and atomically swap the live registry. */
export async function reloadUserModelPacks(): Promise<ModelRegistry> {
  const seq = ++reloadSeq;
  let userFiles: RawPackInput[] = [];
  if (isTauri()) {
    const dir = await modelsDir();
    userFiles = await scanModelFiles(dir);
  }
  if (seq !== reloadSeq) return ensureBuilt();
  registry = compileModelRegistry(builtinModelPackFiles(), userFiles);
  notify();
  return registry;
}

/** Test seam: replace user packs in memory without Tauri disk IPC. */
export function setUserModelPackTextsForTest(userFiles: readonly RawPackInput[]): ModelRegistry {
  registry = compileModelRegistry(builtinModelPackFiles(), userFiles);
  notify();
  return registry;
}

/** Test seam: restore the registry to built-in packs only. */
export function resetModelRegistryForTest(): void {
  registry = null;
  notify();
}
