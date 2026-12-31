import { describe, expect, it } from "vitest";
import type { LoreEntity } from "../model";
import { wallSearch } from "../wallSearch";

const entry = (id: string, category = "characters"): LoreEntity => ({
  id, category, dirPath: "/fixture/" + id, name: "Mika " + id, aliases: ["NORA", "北山"],
  summary: "River 谷", collections: [], avatarPath: null, mdFiles: [], images: [], facets: [],
});

describe("wall search", () => {
  it("preserves field boundaries, scope order, whitespace and category filtering", () => {
    const entries = [entry("8"), entry("5", "locations"), entry("2")];
    const search = wallSearch(entries);
    expect(search("  ")).toBe(entries);
    expect(search("mIKA")).toEqual(entries);
    expect(search("Nora", "characters")).toEqual([entries[0], entries[2]]);
    expect(search("北山", "locations")).toEqual([entries[1]]);
    expect(search("riVER 谷")).toEqual(entries);
    expect(search("Nora北山")).toEqual([]);
    expect(search(" Mika")).toEqual([]);
    expect(search("", "missing")).toEqual([]);
  });

  it("replaces stale matches even if the path has not changed", () => {
    const before = entry("7");
    const after = { ...before, name: "Lynn", aliases: [], summary: "New" };
    const oldSearch = wallSearch([before]);
    const current = wallSearch([after]);
    for (const key of ["Mika", "北山", "谷"]) {
      expect(oldSearch(key)).toEqual([before]);
      expect(current(key)).toEqual([]);
    }
    expect(current("New")).toEqual([after]);
  });
});
