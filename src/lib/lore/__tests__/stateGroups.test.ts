import { beforeEach, describe, expect, it, vi } from "vitest";
import { authoredGroupId, stateGroupChoices } from "../model";
import { scanEntity, serializeFacetFrontmatter } from "../entity";
import { resolveLorePins } from "../resolvePins";
import { editStateGroup, saveEditedFacet, publishFacet, STATE_GROUPS_FILE } from "../stateGroups";

const files = new Map<string, string>();
const publish = vi.fn(async ({ path, expected, content }: { path: string; expected: string | null; content: string }) => {
  if ((files.get(path) ?? null) !== expected) return false;
  files.set(path, content);
  return true;
});
interface Batch { dir: string; roster: string[] | null; files: {file: string; expected: string | null; content: string | null}[] }
const batch = vi.fn(async ({dir, roster, files: writes}: Batch) => {
  const actual = [...files.keys()].filter((path) => path.startsWith(dir + "/") && path.endsWith(".md")).map((p) => p.slice(dir.length + 1));
  if (roster && actual.sort().join() !== [...roster].sort().join()) return false;
  if (writes.some((f) => (files.get(dir + "/" + f.file) ?? null) !== f.expected)) return false;
  for (const f of writes) if (f.content !== null) files.set(dir + "/" + f.file, f.content);
  return true;
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: (cmd: string, args: Batch & Parameters<typeof publish>[0]) => cmd === "fs_publish_lore_batch" ? batch(args) : publish(args),
}));
vi.mock("../../fs/fileio", () => ({
  fileExists: (file: string) => Promise.resolve(files.has(file)),
  readFile: async (file: string) => {
    if (!files.has(file)) throw Error("missing");
    return files.get(file)!;
  },
  readDir: async (dir: string) => [...files.keys()].filter((file) => file.startsWith(dir + "/"))
    .map((file) => ({ name: file.slice(dir.length + 1), isDirectory: false })),
}));

const legacy = "---\r\nfacet: Silk\r\ngroup: outfit\r\nextra: raw\r\nmode: manual\r\n---\r\n\r\n  group: body text\r\n";
const scan = (name: string) => scanEntity("characters", name, "/" + name);
beforeEach(() => {
  files.clear();
  publish.mockClear();
});

describe("state group migration", () => {
  it("renames a group containing case-distinct POSIX filenames without changing either member", async () => {
    const group = { id: "dress-id", name: "Outfit", description: "Currently worn" };
    files.set("/a/" + STATE_GROUPS_FILE, JSON.stringify({ version: 2, groups: [group] }));
    const originals = new Map([
      ["Red.md", "---\nfacet: Scarlet\nstateGroup: dress-id\n---\nsilk"],
      ["red.md", "---\r\nfacet: Crimson\r\nstateGroup: dress-id\r\n---\r\nsatin"],
    ]);
    for (const [name, raw] of originals) files.set("/a/" + name, raw);
    const entity = await scan("a");
    const renamed = { ...group, name: "Wardrobe" };
    await editStateGroup(entity, renamed, new Set(entity.facets.map((f) => f.file)));
    const refreshed = await scan("a");
    expect(refreshed.stateGroups).toEqual([renamed]);
    expect(refreshed.mdFiles.sort()).toEqual(["Red.md", "red.md"]);
    expect(refreshed.facets.map((f) => [f.file, f.group]).sort()).toEqual([["Red.md", group.id], ["red.md", group.id]]);
    for (const [name, raw] of originals) expect(files.get("/a/" + name)).toBe(raw);
  });

  it.each([String.raw`C:\Book\Hero`, String.raw`\\Server\Share\Hero`])(
    "preserves the spelling of a Windows member across scan, group rename and pin lookup at %s", async (dir) => {
      const raw = "---\nfacet: Scarlet\nstateGroup: outfit\n---\nsilk";
      files.set(dir + "/Red.md", raw);
      files.set(dir + "/avatar.PNG", "portrait");
      const scanAtPath = () => scanEntity("characters", "Hero", dir);
      const entity = await scanAtPath();
      const renamed = { ...entity.stateGroups![0], name: "Wardrobe" };
      await editStateGroup(entity, renamed, new Set(["Red.md"]));
      const refreshed = await scanAtPath();
      expect(refreshed.stateGroups).toEqual([renamed]);
      expect(refreshed.facets).toMatchObject([{ file: "Red.md", group: "outfit" }]);
      expect(refreshed.avatarPath).toBe(dir + "/avatar.PNG");
      const pin = dir.toLowerCase() + "#red.md";
      expect(resolveLorePins([pin], [refreshed]).get(pin)?.facetFile).toBe("Red.md");
      expect(files.get(dir + "/Red.md")).toBe(raw);
    },
  );

  it("migrates same-named groups per entry and preserves unknown metadata and exact prose", async () => {
    files.set("/a/look.md", legacy);
    files.set("/b/look.md", legacy);
    files.set("/a/plain.md", "---\nfacet: Voice\nslot: outfit\n---\nhello");
    const a = await scan("a");
    const b = await scan("b");
    const [group] = a.stateGroups!;
    expect(group).toMatchObject({ id: "outfit", description: expect.any(String) });
    expect(a.facets.find((f) => f.file === "look.md")).toMatchObject({ group: group.id, mode: "manual" });
    expect(a.facets.find((f) => f.file === "plain.md")?.group).toBeNull();
    expect(files.get("/a/look.md")).toBe(legacy.replace("group: outfit", "stateGroup: outfit"));
    await editStateGroup(a, { ...group, name: "Wardrobe" }, new Set(["look.md"]));
    publish.mockClear();
    expect((await scan("a")).stateGroups?.[0]).toMatchObject({ id: group.id, name: "Wardrobe" });
    expect((await scan("b")).stateGroups).toEqual(b.stateGroups);
    expect(publish).not.toHaveBeenCalled();
  });

  it("retries interrupted member replacement without overwriting author changes", async () => {
    files.set("/a/look.md", legacy);
    files.set("/a/" + STATE_GROUPS_FILE, JSON.stringify({ version: 1, groups: [{ id: "outfit", name: "Wear", description: "Clothes worn." }] }));
    publish.mockImplementationOnce(async () => {
      files.set("/a/look.md", legacy + "new prose");
      return false;
    });
    expect(await scan("a")).toMatchObject({ stateGroupMigrationPending: true });
    expect((await scan("a")).stateGroupMigrationPending).toBeUndefined();
    expect(files.get("/a/look.md")).toBe(legacy.replace("group: outfit", "stateGroup: outfit") + "new prose");
    expect((await scan("a")).stateGroups).toHaveLength(1);
  });

  it("provides in-memory definitions for read-only imported legacy files", async () => {
    files.set("/a/look.md", legacy);
    publish.mockRejectedValueOnce(Error("read-only"));
    const entity = await scan("a");
    expect(entity.stateGroupMigrationPending).toBe(true);
    expect(entity.stateGroups?.[0].id).toBe(entity.facets[0].group);
    expect(files.get("/a/look.md")).toBe(legacy);
    expect((await scan("a")).stateGroupMigrationPending).toBeUndefined();
  });

  it("moves a facet between groups and removes a group without rewriting its prose", async () => {
    files.set("/a/look.md", legacy);
    const group = (await scan("a")).stateGroups![0];
    const shape = { id: "shape", name: "Shape", description: "Actual appearance." };
    await editStateGroup(await scan("a"), shape, new Set(["look.md"]));
    await editStateGroup(await scan("a"), group, new Set(), true);
    expect((await scan("a")).stateGroups).toEqual([shape]);
    await editStateGroup(await scan("a"), shape, new Set(), true);
    expect(files.get("/a/look.md")).toBe(legacy.replace("group: outfit\r\n", ""));
    expect((await scan("a")).stateGroups).toEqual([]);
  });

  it("round-trips quoted block-indicator titles and legacy group IDs through a scan", async () => {
    const raw = serializeFacetFrontmatter({ title: ">", group: "|2", priority: 0, keys: [], mode: "auto" }) + "\nprose";
    files.set("/a/glyph.md", raw.replace("stateGroup:", "group:"));
    files.set("/a/block.md", "---\nfacet: > # folded text\n  label\n---\nattachment");
    const entity = await scan("a");
    expect(entity.facets).toMatchObject([{ file: "glyph.md", title: ">", group: "|2" }]);
    expect(entity.stateGroups).toMatchObject([{ id: "|2" }]);
    expect(files.get("/a/glyph.md")).toBe(raw);
    expect((await scan("a")).facets).toEqual(entity.facets);
  });

  it("ignores nested group fields and block scalar lines on read, migration and membership edits", async () => {
    const vendor = "vendor:\n  group: publisher\nnotes: |\n  stateGroup: paragraph\n  group: quoted";
    const ordinary = "---\nfacet: Ordinary\n" + vendor + "\n---\noriginal";
    files.set("/a/plain.md", ordinary);
    files.set("/a/attachment.md", "---\nvendor:\n  facet: hidden\n  group: x\n---\nasset");
    expect((await scan("a")).facets).toMatchObject([{ file: "plain.md", group: null }]);
    expect(publish).not.toHaveBeenCalled();
    const raw = "---\nfacet: Dress\ngroup: outfit\n" + vendor + "\n---\noriginal";
    files.set("/a/look.md", raw);
    expect((await scan("a")).facets.find((f) => f.file === "look.md")?.group).toBe("outfit");
    expect(files.get("/a/look.md")).toBe(raw.replace("group: outfit", "stateGroup: outfit"));
    await editStateGroup(await scan("a"), (await scan("a")).stateGroups![0], new Set());
    expect(files.get("/a/look.md")).toBe(raw.replace("group: outfit\n", ""));
    await editStateGroup(await scan("a"), (await scan("a")).stateGroups![0], new Set(["plain.md"]));
    expect(files.get("/a/plain.md")).toBe(ordinary.replace("\n---\noriginal", '\nstateGroup: "outfit"\n---\noriginal'));
  });

  it.each(["\n", "\r\n"])("migrates and edits a uniformly indented root mapping (%j)", async (eol) => {
    const raw = [
      "---", "# Author's note", "", "  vendor:", "    facet: Hidden", "    group: hidden",
      "  notes: |", "    stateGroup: prose", "  facet: Silk", "  group: outfit",
      "  mode: always", "  keys: [silk]", "---", "  group: body text", "",
    ].join(eol);
    const attachment = ["---", "  notes: |", "    facet: Hidden", "    group: outfit", "---", "Notes."].join(eol);
    files.set("/a/look.md", raw);
    files.set("/a/notes.md", attachment);
    const entry = await scan("a");
    expect(entry.facets).toMatchObject([{ title: "Silk", group: "outfit", keys: ["silk"], mode: "always" }]);
    expect(files.get("/a/look.md")).toBe(raw.replace("  group: outfit", "  stateGroup: outfit"));
    const group = entry.stateGroups![0];
    await editStateGroup(entry, group, new Set());
    const detached = raw.replace("  group: outfit" + eol, "");
    expect(files.get("/a/look.md")).toBe(detached);
    await editStateGroup(await scan("a"), group, new Set(["look.md"]));
    expect(files.get("/a/look.md")).toBe(detached.replace(eol + "---" + eol,
      eol + '  stateGroup: "outfit"' + eol + "---" + eol));
    expect((await scan("a")).facets).toMatchObject([{ title: "Silk", group: "outfit" }]);
    expect(files.get("/a/notes.md")).toBe(attachment);
  });

  it("rejects deletion if a second window added a group member, before clearing any old member", async () => {
    files.set("/a/look.md", legacy);
    let first = await scan("a");
    const renamed = { ...first.stateGroups![0], name: "Weekend clothes", description: "What she is wearing." };
    await editStateGroup(first, renamed, new Set(["look.md"]));
    first = await scan("a");
    const raw = files.get("/a/look.md")!;
    await saveEditedFacet("/a", "new.md", null, raw, renamed, renamed);
    await expect(editStateGroup(first, renamed, new Set(), true)).rejects.toThrow();
    expect((await scan("a")).stateGroups).toEqual([renamed]);
    expect(files.get("/a/look.md")).toBe(raw);
    expect(files.get("/a/new.md")).toBe(raw);
  });

  it("rejects a late edit or new facet referencing a deleted group, including stale imported metadata", async () => {
    files.set("/a/look.md", legacy);
    const first = await scan("a");
    const group = first.stateGroups![0];
    const raw = files.get("/a/look.md")!;
    await editStateGroup(first, group, new Set(), true);
    await expect(saveEditedFacet("/a", "look.md", raw, raw + "old", group, group)).rejects.toThrow();
    await expect(saveEditedFacet("/a", "late.md", null, raw, group, group)).rejects.toThrow();
    await expect(publishFacet("/a", "late.md", group.id, raw, null)).rejects.toThrow();
    files.set("/a/imported.md", raw);
    const result = await scan("a");
    expect(result.stateGroups).toEqual([]);
    expect(result.facets.every((f) => f.group === null)).toBe(true);
    await editStateGroup(result, group, new Set(["look.md"]));
    const recreated = await scan("a");
    expect(recreated.stateGroups).toHaveLength(1);
    expect(recreated.stateGroups![0].id).not.toBe(group.id);
    expect(recreated.facets.find((f) => f.file === "imported.md")?.group).toBeNull();
  });

  it("routes new default and picker choices to the recreated preset across a rename and another deletion", async () => {
    files.set("/a/look.md", legacy);
    const first = await scan("a");
    const old = first.stateGroups![0];
    await editStateGroup(first, old, new Set(), true);
    const newFile = "---\nfacet: Coat\nstateGroup: outfit\n---\nWool";
    // Recreate through the facet editor, then use the group manager to rename it.
    await saveEditedFacet("/a", "coat.md", null, newFile, old);
    const recreated = await scan("a");
    const replacement = recreated.stateGroups![0];
    expect(replacement).toMatchObject({ preset: "outfit" });
    expect(replacement.id).not.toBe("outfit");
    await editStateGroup(recreated, { ...replacement, name: "Gala", description: "Dress code" }, new Set(["coat.md"]));
    const groups = (await scan("a")).stateGroups!;
    expect(stateGroupChoices(groups)).toEqual([replacement.id, "appearance"]);
    const current = groups.find((g) => g.id === authoredGroupId("outfit", groups))!;
    const extra = newFile.replace("outfit", current.id);
    await saveEditedFacet("/a", "extra.md", null, extra, current, current);
    expect((await scan("a")).facets.find((f) => f.file === "extra.md")?.group).toBe(current.id);
    await editStateGroup(await scan("a"), current, new Set(), true);
    await editStateGroup(await scan("a"), old, new Set());
    const [next] = (await scan("a")).stateGroups!;
    expect(next.id).not.toBe(current.id);
    expect(authoredGroupId("outfit", [next])).toBe(next.id);
    files.set("/a/import.md", extra);
    expect((await scan("a")).facets.find((f) => f.file === "import.md")?.group).toBeNull();
  });

  it("upgrades a recognizable old recreated preset once, preserving its name and stale imports", async () => {
    const id = crypto.randomUUID();
    const old = { id, name: "Outfit", description: "My rules" };
    const path = "/a/" + STATE_GROUPS_FILE;
    files.set(path, JSON.stringify({ version: 1, groups: [old], deleted: ["outfit"] }));
    files.set("/a/look.md", legacy);
    const scanned = await scan("a");
    expect(scanned.stateGroups).toEqual([{ ...old, preset: "outfit" }]);
    expect(scanned.facets[0].group).toBeNull();
    expect(JSON.parse(files.get(path)!)).toMatchObject({ version: 2, groups: scanned.stateGroups });
    // A custom definition created under v2 cannot be adopted by its label.
    files.set(path, JSON.stringify({ version: 2, groups: [old], deleted: ["outfit"] }));
    expect((await scan("a")).stateGroups).toEqual([old]);
  });

  it("can retry a rejected batch without losing or partially applying its edits", async () => {
    files.set("/a/a.md", legacy); files.set("/a/b.md", legacy);
    const first = await scan("a"); const group = first.stateGroups![0];
    const before = new Map(files);
    batch.mockResolvedValueOnce(false);
    await expect(editStateGroup(first, group, new Set(), true)).rejects.toThrow();
    expect(files).toEqual(before);
    await editStateGroup(first, group, new Set(), true);
    expect((await scan("a")).stateGroups).toEqual([]);
  });

  it("refuses a stale rename and preserves a malformed manifest for repair", async () => {
    files.set("/a/look.md", legacy);
    const first = await scan("a");
    const group = first.stateGroups![0];
    await editStateGroup(first, { ...group, name: "Second" }, new Set(["look.md"]));
    await expect(editStateGroup(first, { ...group, name: "Stale" }, new Set())).rejects.toThrow();
    files.set("/a/" + STATE_GROUPS_FILE, "{bad");
    expect((await scan("a")).stateGroupMigrationPending).toBe(true);
    expect(files.get("/a/" + STATE_GROUPS_FILE)).toBe("{bad");
  });
});
