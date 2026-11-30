import { pathKey, toPosixPath } from "../paths";
import type { LoreEntity } from "./model";

/** A bare directory wins over a facet pin with the same spelling. Only hashes
 * in the final component can be delimiters: both directories and filenames
 * can themselves contain hashes. */
export function* lorePinCandidates(raw: string) {
  yield { dirPath: raw, facetFile: null };
  const path = toPosixPath(raw);
  const lastSlash = path.lastIndexOf("/");
  for (let hash = path.lastIndexOf("#"); hash > lastSlash && hash > 0; hash = path.lastIndexOf("#", hash - 1)) {
    if (hash + 1 < path.length) yield { dirPath: path.slice(0, hash), facetFile: path.slice(hash + 1) };
  }
}

interface ResolvedLorePin {
  entity: LoreEntity;
  facetFile: string | null;
}

export function resolveLorePins(paths: readonly string[], entries: Iterable<LoreEntity>) {
  const result = new Map<string, ResolvedLorePin>();
  if (!paths.length) return result;
  const byDir = new Map(Array.from(entries, (entry) => [pathKey(entry.dirPath), entry] as const));
  for (const raw of paths) {
    for (const { dirPath, facetFile } of lorePinCandidates(raw)) {
      const entity = byDir.get(pathKey(dirPath));
      if (!entity) continue;
      if (facetFile === null) {
        result.set(raw, { entity, facetFile });
        break;
      }
      // Apply the case rules of the *full* path, then return the spelling on disk.
      const fileKey = pathKey(entity.dirPath + "/" + facetFile);
      const facet = entity.facets?.find((f) => pathKey(entity.dirPath + "/" + f.file) === fileKey);
      if (facet) {
        result.set(raw, { entity, facetFile: facet.file });
        break;
      }
    }
  }
  return result;
}
