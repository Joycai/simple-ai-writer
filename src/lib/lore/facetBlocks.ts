/** Shared grouping for the management and reading views. State groups follow
 * first appearance; their members are ordered by retrieval priority. */
import type { LoreFacet } from "./model";

export type FacetBlock =
  | { kind: "facet"; facet: LoreFacet }
  | { kind: "group"; group: string; facets: LoreFacet[] };

export function buildFacetBlocks(facets: readonly LoreFacet[]): FacetBlock[] {
  const blocks: FacetBlock[] = [];
  const byGroup = new Map<string, LoreFacet[]>();
  for (const f of facets) {
    if (!f.group) { blocks.push({ kind: "facet", facet: f }); continue; }
    const existing = byGroup.get(f.group);
    if (existing) { existing.push(f); continue; }
    const list = [f];
    byGroup.set(f.group, list);
    blocks.push({ kind: "group", group: f.group, facets: list });
  }
  for (const list of byGroup.values()) list.sort((a, b) => b.priority - a.priority);
  return blocks;
}
