import type { LoreEntity, LoreFacet } from "../lore/model";
import { entityCollections, passesFilter } from "../lore/collections";
import { resolveLorePins } from "../lore/resolvePins";
import { facetKey } from "../context/loreSelect";
import { pathKey } from "../paths";

/** Filter only this picker. Explicit bindings can reach entries outside the project's retrieval scope. */
export function matchesBindingFilter(entity: LoreEntity, category: string, collection: string, query: string) {
  if ((category && entity.category !== category) || !passesFilter(entity, collection || null)) return false;
  if (!query) return true;
  const matches = (text: string) => text.toLowerCase().includes(query);
  return matches(entity.name) || entity.aliases.some(matches) || entityCollections(entity).some(matches)
    || (entity.facets ?? []).some(facet => matches(facet.title) || facet.keys.some(matches));
}

/** Keep the raw spelling for removals, including dead pins. The checkbox key always uses the disk spelling. */
export function bindingSelection(paths: readonly string[], entries: LoreEntity[]) {
  const resolved = resolveLorePins(paths, entries);
  const byKey = new Map<string, { paths: string[]; entity?: LoreEntity; facet?: LoreFacet }>();
  let tokens = 0;
  for (const raw of paths) {
    const hit = resolved.get(raw);
    const key = pathKey(hit?.facetFile ? facetKey(hit.entity.dirPath, hit.facetFile) : hit?.entity.dirPath ?? raw);
    const existing = byKey.get(key);
    if (existing) {
      existing.paths.push(raw);
      continue;
    }
    const facet = hit?.entity.facets?.find(item => item.file === hit.facetFile);
    byKey.set(key, { paths: [raw], entity: hit?.entity, facet });
    // Same character estimate as the original picker; opening this tab never reads facet bodies.
    if (hit) tokens += Math.max(1, facet?.charCount ?? (hit.entity.summary.length + 400));
  }
  const boundDirs = new Set(Array.from(resolved.values(), pin => pin.entity.dirPath));
  return { byKey, tokens, boundDirs };
}
