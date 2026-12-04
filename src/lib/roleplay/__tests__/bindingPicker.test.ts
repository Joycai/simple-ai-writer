import { describe, expect, it } from "vitest";
import { UNGROUPED } from "../../lore/collections";
import type { LoreEntity } from "../../lore/model";
import { pathKey } from "../../paths";
import { bindingSelection, matchesBindingFilter } from "../bindingPicker";

const keeper: LoreEntity = {
  id: "keeper", category: "people", dirPath: "D:/Lore/Light#Keeper", name: "守灯人", aliases: ["沈汐"],
  summary: "守卫灯塔", avatarPath: null, collections: ["North Harbour", "航线"],
  mdFiles: ["index.md", "watch.md"], images: [],
  facets: [{ file: "watch.md", title: "值守规程", keys: ["换灯"], slot: null,
    group: null, priority: 0, mode: "auto", charCount: 24 }],
};

describe("roleplay binding picker", () => {
  it("intersects collection, category and text filters across multigroup entries", () => {
    expect(matchesBindingFilter(keeper, "people", "north HARBOUR", "航线")).toBe(true);
    expect(matchesBindingFilter(keeper, "people", "", "值守")).toBe(true);
    expect(matchesBindingFilter(keeper, "people", "航线", "换灯")).toBe(true);
    expect(matchesBindingFilter(keeper, "place", "航线", "沈汐")).toBe(false);
    expect(matchesBindingFilter(keeper, "people", UNGROUPED, "")).toBe(false);
    expect(matchesBindingFilter({ ...keeper, collections: [] }, "", UNGROUPED, "沈汐")).toBe(true);
  });

  it("retains stale paths while deduplicating legacy disk spellings and distinguishing the headword from its facet", () => {
    const rawFacet = "d:\\LORE\\light#keeper#WATCH.md";
    const facet = keeper.dirPath + "#watch.md";
    const missing = keeper.dirPath + "#deleted.md";
    const { byKey, tokens, boundDirs } = bindingSelection([rawFacet, facet, keeper.dirPath, missing], [keeper]);
    expect(byKey.get(pathKey(facet))?.paths).toEqual([rawFacet, facet]);
    expect(byKey.get(pathKey(facet))?.facet?.file).toBe("watch.md");
    expect(byKey.get(pathKey(missing))?.entity).toBeUndefined();
    expect(byKey.get(pathKey(missing))?.paths).toEqual([missing]);
    expect(byKey.get(pathKey(keeper.dirPath))?.entity).toBe(keeper);
    expect(boundDirs).toEqual(new Set([keeper.dirPath]));
    expect(tokens).toBe(24 + keeper.summary.length + 400);
  });
});
