import { describe, expect, it } from "vitest";
import type { LoreEntity, LoreIndex } from "../../../lore/model";
import { emptySharedKnowledge, type StoryCastMember } from "../model";
import { mergeStoryKnowledge, storyContextSignature, type MergedStoryKnowledge } from "../knowledge";

function entity(dirPath: string, name: string, hiddenFacetFile?: string): LoreEntity {
  return {
    id: name,
    category: "characters",
    name,
    summary: "",
    aliases: [],
    avatarPath: null,
    collections: [],
    images: [],
    dirPath,
    mdFiles: ["index.md", ...(hiddenFacetFile ? [hiddenFacetFile] : [])],
    facets: hiddenFacetFile
      ? [{
          file: hiddenFacetFile,
          title: "秘密",
          slot: "",
          group: null,
          mode: "auto",
          priority: 0,
          keys: ["密信"],
          charCount: 100,
          hidden: true,
        }]
      : [],
  };
}

const LORE_HARBOR = "/proj/.ai-writer/lore/locations/harbor";
const LORE_LIN = "/proj/.ai-writer/lore/characters/lin";
const LORE_SHEN = "/proj/.ai-writer/lore/characters/shen";

const loreIndex: LoreIndex = {
  locations: [entity(LORE_HARBOR, "雾港", "secret.md")],
  characters: [entity(LORE_LIN, "林晚"), entity(LORE_SHEN, "沈砚")],
};

describe("mergeStoryKnowledge & storyContextSignature", () => {
  it("exposes shared pool entries even when cast member is restricted, while honoring private hidden overrides", () => {
    const member: Pick<StoryCastMember, "primaryDirPath" | "knowledge"> = {
      primaryDirPath: LORE_SHEN,
      knowledge: {
        mode: "restricted",
        pool: [
          {
            dirPath: LORE_HARBOR,
            core: "default",
            facets: { "secret.md": "hidden" },
          },
        ],
      },
    };
    const shared = {
      premise: "雾港封锁",
      notes: "码头的铃声是暗号",
      pool: [
        { dirPath: LORE_HARBOR, core: "resident" as const, facets: { "secret.md": "resident" as const } },
        { dirPath: LORE_LIN, core: "default" as const },
      ],
    };

    const merged: MergedStoryKnowledge = mergeStoryKnowledge(member, shared, loreIndex);
    // Restricted actor still sees LORE_HARBOR and LORE_LIN from shared pool.
    expect(merged.resolved.poolDirs.has(LORE_HARBOR)).toBe(true);
    expect(merged.resolved.poolDirs.has(LORE_LIN)).toBe(true);
    // Private override (`hidden`) beats shared `resident` on secret.md!
    expect(merged.resolved.hiddenAccess?.deniedFacets?.has(`${LORE_HARBOR}#secret.md`)).toBe(true);
    expect(merged.sharedResidentPaths).toContain(LORE_HARBOR);
    expect(merged.sharedResidentPaths).not.toContain(`${LORE_HARBOR}#secret.md`);
  });

  it("changes storyContextSignature when shared background or persona card changes", () => {
    const sharedA = { ...emptySharedKnowledge(), premise: "雨夜" };
    const sharedB = { ...emptySharedKnowledge(), premise: "雪夜" };
    const base = storyContextSignature({
      member: { name: "沈砚" },
      personaCard: "冷静",
      primaryText: "守灯人",
      shared: sharedA,
      boundText: "雾港",
    });
    const same = storyContextSignature({
      member: { name: "沈砚" },
      personaCard: "冷静",
      primaryText: "守灯人",
      shared: sharedA,
      boundText: "雾港",
    });
    const changed = storyContextSignature({
      member: { name: "沈砚" },
      personaCard: "冷静",
      primaryText: "守灯人",
      shared: sharedB,
      boundText: "雾港",
    });
    expect(base).toBe(same);
    expect(base).not.toBe(changed);

    const withSceneA = storyContextSignature({
      member: { name: "沈砚" },
      personaCard: "冷静",
      primaryText: "守灯人",
      shared: sharedA,
      boundText: "雾港",
      scenePremise: "码头大雨",
    });
    const withSceneB = storyContextSignature({
      member: { name: "沈砚" },
      personaCard: "冷静",
      primaryText: "守灯人",
      shared: sharedA,
      boundText: "雾港",
      scenePremise: "灯塔停电",
    });
    expect(withSceneA).not.toBe(withSceneB);
    expect(withSceneA).not.toBe(base);
  });

  it("ensures knowledge mode='all' unions shared + private pool + caller primary even with callerScope and keeps member primary facets", () => {
    const member: Pick<StoryCastMember, "primaryDirPath" | "knowledge"> = {
      primaryDirPath: LORE_SHEN,
      knowledge: {
        mode: "all",
        primaryFacets: { "secret.md": "hidden" },
        pool: [
          {
            dirPath: LORE_LIN,
            core: "resident",
          },
        ],
      },
    };
    const shared = {
      ...emptySharedKnowledge(),
      pool: [
        { dirPath: LORE_HARBOR, core: "default" as const, facets: { "secret.md": "resident" as const } },
        { dirPath: LORE_SHEN, core: "default" as const, facets: { "secret.md": "resident" as const } },
      ],
    };
    const idx: LoreIndex = {
      locations: [entity(LORE_HARBOR, "雾港", "secret.md")],
      characters: [entity(LORE_SHEN, "沈砚", "secret.md"), entity(LORE_LIN, "林晚")],
    };
    const callerScope = ["unrelated"];
    const merged = mergeStoryKnowledge(member, shared, idx, callerScope);
    expect(merged.resolved.effectiveScope).toBeNull();
    expect(merged.resolved.effectiveIndex.locations?.some((e) => e.dirPath === LORE_HARBOR)).toBe(true);
    expect(merged.resolved.effectiveIndex.characters?.some((e) => e.dirPath === LORE_SHEN)).toBe(true);
    expect(merged.resolved.effectiveIndex.characters?.some((e) => e.dirPath === LORE_LIN)).toBe(true);
    expect(merged.privateResidentPaths).toContain(LORE_LIN);
    expect(merged.resolved.hiddenAccess?.deniedFacets?.has(`${LORE_SHEN}#secret.md`)).toBe(true);
  });

  it("never propagates hidden facets from shared.pool onto member primaryDirPath", () => {
    const member: Pick<StoryCastMember, "primaryDirPath" | "knowledge"> = {
      primaryDirPath: LORE_SHEN,
      knowledge: { mode: "restricted", pool: [] },
    };
    const shared = {
      ...emptySharedKnowledge(),
      pool: [
        { dirPath: LORE_SHEN, core: "default" as const, facets: { "secret.md": "hidden" as const } },
      ],
    };
    const idx: LoreIndex = {
      characters: [entity(LORE_SHEN, "沈砚", "secret.md")],
    };
    const merged = mergeStoryKnowledge(member, shared, idx);
    expect(merged.resolved.hiddenAccess?.deniedFacets?.has(`${LORE_SHEN}#secret.md`) ?? false).toBe(false);
    expect(merged.sharedResidentPaths).toEqual([]);
  });
});
