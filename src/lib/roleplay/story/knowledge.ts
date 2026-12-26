/**
 * Story shared knowledge merging & signature baseline (`storyContextSignature`).
 *
 * Rules (D2 & HLD §5.2):
 * 1. `sharedKnowledge.pool` is visible to every AI cast member even when the member
 *    runs with `mode: "restricted"`.
 * 2. When both shared pool and private pool mention the same entry (`dirPath`),
 *    private facet overrides win (`hidden` beats shared `resident`).
 * 3. `storyContextSignature` covers author-editable background, shared knowledge, primary
 *    lore, persona card, and private bindings — deliberately excluding PlayerStance so
 *    switching stances never invalidates prompt cache.
 */

import { hashText } from "../../agent/backup";
import { facetKey } from "../../context/loreSelect";
import type { LoreScope } from "../../lore/collections";
import type { LoreIndex } from "../../lore/model";
import { isSamePath, pathKey, toPosixPath } from "../../paths";
import {
  cleanFacetOverrides,
  defaultCharacterKnowledge,
  resolveCharacterKnowledge,
  sanitizeKnowledge,
  type ResolvedCharacterKnowledge,
} from "../knowledge";
import type { FacetVisibility, KnowledgePoolEntry, RoleKnowledgeConfig } from "../model";
import type { StoryCastMember, StorySharedKnowledge } from "./model";

export interface MergedStoryKnowledge {
  resolved: ResolvedCharacterKnowledge;
  sharedResidentPaths: string[];
  privateResidentPaths: string[];
  mergedConfig: RoleKnowledgeConfig;
  sharedHash: string;
}

function mergeFacetOverrides(
  sharedFacets?: Record<string, FacetVisibility>,
  privateFacets?: Record<string, FacetVisibility>,
): Record<string, FacetVisibility> | undefined {
  if (!sharedFacets && !privateFacets) return undefined;
  return cleanFacetOverrides({ ...(sharedFacets ?? {}), ...(privateFacets ?? {}) });
}

export function mergeStoryKnowledge(
  member: Pick<StoryCastMember, "primaryDirPath" | "knowledge">,
  shared: StorySharedKnowledge,
  loreIndex: LoreIndex,
  callerScope?: LoreScope,
): MergedStoryKnowledge {
  const priv = sanitizeKnowledge(member.knowledge ?? defaultCharacterKnowledge(), member.primaryDirPath);
  const byKey = new Map<string, { shared?: KnowledgePoolEntry; priv?: KnowledgePoolEntry }>();

  for (const s of shared.pool) {
    const dir = toPosixPath(s.dirPath);
    if (!dir) continue;
    if (member.primaryDirPath && isSamePath(dir, member.primaryDirPath)) continue;
    byKey.set(pathKey(dir), { shared: { ...s, dirPath: dir } });
  }
  for (const p of priv.pool) {
    const dir = toPosixPath(p.dirPath);
    if (!dir) continue;
    if (member.primaryDirPath && isSamePath(dir, member.primaryDirPath)) continue;
    const key = pathKey(dir);
    const prev = byKey.get(key);
    byKey.set(key, { ...prev, priv: { ...p, dirPath: dir } });
  }

  const mergedPool: KnowledgePoolEntry[] = [];
  const sharedResidentPaths: string[] = [];
  const privateResidentPaths: string[] = [];

  if (member.primaryDirPath && priv.primaryFacets) {
    for (const [file, vis] of Object.entries(priv.primaryFacets)) {
      if (vis === "resident") privateResidentPaths.push(facetKey(toPosixPath(member.primaryDirPath), file));
    }
  }

  for (const { shared: sEntry, priv: pEntry } of byKey.values()) {
    const dir = pEntry?.dirPath ?? sEntry!.dirPath;
    const mergedFacets = mergeFacetOverrides(sEntry?.facets, pEntry?.facets);
    const core =
      pEntry?.core === "resident" || sEntry?.core === "resident" ? "resident" : "default";
    mergedPool.push(mergedFacets ? { dirPath: dir, core, facets: mergedFacets } : { dirPath: dir, core });

    // Partition resident paths by origin for TurnTrace & prelude rendering.
    if (core === "resident") {
      if (pEntry?.core === "resident") privateResidentPaths.push(dir);
      else sharedResidentPaths.push(dir);
    }
    if (mergedFacets) {
      for (const [file, vis] of Object.entries(mergedFacets)) {
        if (vis !== "resident") continue;
        const path = facetKey(dir, file);
        if (pEntry?.facets?.[file] === "resident") privateResidentPaths.push(path);
        else sharedResidentPaths.push(path);
      }
    }
  }

  const mergedConfig: RoleKnowledgeConfig = sanitizeKnowledge(
    {
      mode: priv.mode,
      ...(priv.primaryFacets ? { primaryFacets: priv.primaryFacets } : {}),
      pool: mergedPool,
    },
    member.primaryDirPath,
  );

  const resolved = resolveCharacterKnowledge(
    {
      kind: "character",
      primaryDirPath: member.primaryDirPath,
      boundPaths: [],
      knowledge: mergedConfig,
    },
    loreIndex,
    null,
    callerScope,
  );

  return {
    resolved,
    sharedResidentPaths,
    privateResidentPaths,
    mergedConfig,
    sharedHash: hashText(JSON.stringify({
      premise: shared.premise.trim(),
      notes: shared.notes.trim(),
      pool: shared.pool,
    })),
  };
}

export function storyContextSignature(input: {
  member: Pick<StoryCastMember, "name">;
  personaCard: string;
  primaryText: string;
  shared: StorySharedKnowledge;
  boundText: string;
}): string {
  return [
    input.member.name,
    input.boundText,
    input.personaCard.trim(),
    input.primaryText.trim(),
    input.shared.premise.trim(),
    input.shared.notes.trim(),
  ].join("\n\u0001\n");
}
