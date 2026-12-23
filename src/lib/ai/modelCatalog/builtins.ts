import { RESERVED_MODEL_FILES } from "./scan";
import type { RawPackInput } from "./types";
import { validateModelPackText } from "./validate";

const RAW_MODULES = import.meta.glob<string>("../../../../models/*.json", {
  eager: true,
  query: "?raw",
  import: "default",
});

function baseName(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

let cachedFiles: readonly RawPackInput[] | null = null;
let cachedRawById: ReadonlyMap<string, string> | null = null;

/** Eagerly bundled built-in model packs from repo-root `models/*.json`. */
export function builtinModelPackFiles(): readonly RawPackInput[] {
  if (cachedFiles) return cachedFiles;
  const files: RawPackInput[] = [];
  for (const [path, text] of Object.entries(RAW_MODULES)) {
    const fileName = baseName(path);
    if (fileName.startsWith(".") || RESERVED_MODEL_FILES.has(fileName)) continue;
    files.push({ fileName, text });
  }
  files.sort((a, b) => a.fileName.localeCompare(b.fileName));
  cachedFiles = files;
  return files;
}

/** Raw JSON text keyed by `pack.id` for every valid built-in pack (used by online sync state check). */
export function builtinPackRawById(): ReadonlyMap<string, string> {
  if (cachedRawById) return cachedRawById;
  const map = new Map<string, string>();
  for (const file of builtinModelPackFiles()) {
    const { pack } = validateModelPackText(file.text, file.fileName);
    if (pack) map.set(pack.pack.id, file.text);
  }
  cachedRawById = map;
  return map;
}
