import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyLoreSplit, readSplitSource, splitDraftsForReview } from "../splitApply";
import type { LoreFileChange } from "../stateGroups";
import { splitLore } from "../splitter";
import { selectLore } from "../../context/loreSelect";
import { scanEntity } from "../entity";
import { splitFacetTool } from "../../agent/splitTools";
import type { AgentRuntimeOptions } from "../../agent/runtime";

const runModel = vi.hoisted(() => vi.fn<(opts: AgentRuntimeOptions) => Promise<void>>());
vi.mock("../../agent/runtime", () => ({ runAgent: runModel }));

const dir = "/project/entry";
const files = new Map<string, string>();
const entityFiles = (root = dir) => new Map([...files].filter(([path]) => path.startsWith(root + "/")));
const backup = vi.fn(async (path: string, raw: string) => { files.set(path, raw); });
const publish = vi.fn(async (cmd: string, args: {dir: string; files: LoreFileChange[]; roster: string[]}) => {
  expect(cmd).toBe("fs_publish_lore_batch");
  const dir = args.dir;
  const roster = [...entityFiles(dir).keys()].map((p) => p.slice(dir.length + 1))
    .filter((name) => name.endsWith(".md") && name !== "index.md" && name !== "images.md");
  if (roster.sort().join() !== [...args.roster].sort().join()) return false;
  if (args.files.some((f) => (files.get(dir + "/" + f.file) ?? null) !== f.expected)) return false;
  for (const change of args.files) {
    const path = dir + "/" + change.file;
    if (change.remove) files.delete(path);
    else if (change.content !== null) files.set(path, change.content);
  }
  return true;
});
vi.mock("@tauri-apps/api/core", async (load) => ({
  ...await load<typeof import("@tauri-apps/api/core")>(),
  invoke: (...args: Parameters<typeof publish>) => publish(...args),
}));
vi.mock("../../fs/fileio", () => ({
  readDir: async (root: string) => [...entityFiles(root).keys()].map((path) => ({ name: path.slice(root.length + 1), isDirectory: false })),
  fileExists: async (path: string) => files.has(path),
  readFile: async (path: string) => {
    if (!files.has(path)) throw Error("missing");
    return files.get(path)!;
  },
  makeDir: async () => {},
  writeFile: (...args: Parameters<typeof backup>) => backup(...args),
}));

const header = "---\r\nname: Ria\r\nvendor: keep this\r\n---\r\n";
const original = header + "original core\r\n";
const oldFacet = "---\nfacet: Original\n---\nOriginal prose";
const manifest = JSON.stringify({version: 2, groups: [], deleted: ["outfit"]});
function draft(title: string, group: string | null = null) {
  return { meta: {title, keys: [], priority: 0, mode: "auto" as const, group}, content: title + " body" };
}
beforeEach(() => {
  files.clear();
  vi.clearAllMocks();
  for (const [name, raw] of Object.entries({
    "index.md": original, "Look.md": oldFacet, "obsolete.md": oldFacet + " two",
    "NOTES.md": "attachment", "IMAGES.md": "---\nfacet: really the gallery\n---\n",
    "state-groups.json": manifest,
  })) files.set(dir + "/" + name, raw);
});

describe("applying a reviewed split", () => {
  it("backs up all originals, preserves CRLF metadata, and replaces the facet set in one publish", async () => {
    const snapshot = await readSplitSource(dir);
    const drafts = splitDraftsForReview(snapshot, [draft("Look", "outfit"), draft("LOOK", "shape"), draft("notes")]);
    expect(drafts[0].meta.group).toBeNull();
    await applyLoreSplit("/project", snapshot, "new core", drafts);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(files.get(dir + "/index.md")).toBe(header + "new core\r\n");
    expect(files.get(dir + "/Look.md")).toContain("Look body");
    expect(files.get(dir + "/Look.md")).not.toContain("stateGroup:");
    expect(files.get(dir + "/look-2.md")).toContain('stateGroup: "shape"');
    expect(files.get(dir + "/obsolete.md")).toBeUndefined();
    expect(files.get(dir + "/NOTES.md")).toBe("attachment");
    expect(files.get(dir + "/notes-2.md")).toContain("notes body");
    expect(files.get(dir + "/IMAGES.md")).toContain("really the gallery");
    expect(JSON.parse(files.get(dir + "/state-groups.json")!)).toMatchObject({
      deleted: ["outfit"], groups: [{id: "shape"}],
    });
    expect(backup.mock.calls.map(([path, bytes]) => [path.split("/").pop(), bytes])).toEqual([
      ["index.md", original], ["Look.md", oldFacet], ["obsolete.md", oldFacet + " two"],
    ]);
  });

  it("preserves an empty CRLF header and keeps thematic breaks in the body", async () => {
    files.set(dir + "/index.md", "---\r\n---\r\nold\r\n---\r\nbody");
    const snapshot = await readSplitSource(dir);
    expect(snapshot.body).toBe("old\r\n---\r\nbody");
    await applyLoreSplit("/project", snapshot, "new", [draft("look")]);
    expect(files.get(dir + "/index.md")).toBe("---\r\n---\r\nnew\r\n");
  });

  it("carries gallery links from an identified source to a renamed facet", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    const linked = oldFacet.replace("---\n", `---\nimageIds: [${JSON.stringify(id)}]\nmodelImageIds: [${JSON.stringify(id)}]\n`);
    files.set(dir + "/Look.md", linked);
    const snapshot = await readSplitSource(dir);
    const drafts = splitDraftsForReview(snapshot, [{ ...draft("Evening"), sourceFile: "Look.md" }, draft("Notes")]);
    await applyLoreSplit("/project", snapshot, "new", drafts);
    expect(files.get(dir + "/evening.md")).toContain(`modelImageIds: [${JSON.stringify(id)}]`);
    expect(files.get(dir + "/notes-2.md")).not.toContain(id);
  });

  it.each(["core", "facet", "roster", "manifest", "backup"])("preserves every original on a %s conflict or failure", async (failure) => {
    const snapshot = await readSplitSource(dir);
    if (failure === "core") files.set(dir + "/index.md", original + " edited");
    if (failure === "facet") files.set(dir + "/obsolete.md", oldFacet + " edited");
    if (failure === "roster") files.set(dir + "/newly-added.md", oldFacet);
    if (failure === "manifest") files.set(dir + "/state-groups.json", manifest + "\n");
    if (failure === "backup") backup.mockImplementationOnce(async (path, raw) => { files.set(path, raw); })
      .mockRejectedValueOnce(Error("backup write failed"));
    const before = entityFiles();
    await expect(applyLoreSplit("/project", snapshot, "new core", [draft("new")])).rejects.toThrow();
    expect(entityFiles()).toEqual(before);
    if (failure === "backup") expect(publish).not.toHaveBeenCalled();
  });

  it("keeps every original when a retired group is reintroduced in review", async () => {
    const snapshot = await readSplitSource(dir);
    const before = entityFiles();
    await expect(applyLoreSplit("/project", snapshot, "core", [draft("first"), draft("second", "outfit")])).rejects.toThrow();
    expect(entityFiles()).toEqual(before);
    expect(backup).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});

const magic = { id: "7204a89c-adff-4eb6-9f65-90a3ae941afc", name: "魔力形态", description: "当前魔法变身外貌" };
const other = { id: "second", name: "节气", description: "季节的体现" };

it.each(["tool", "json"])("keeps custom IDs and reviewed memberships through a %s split", async (transport) => {
  files.clear();
  const manifest = JSON.stringify({ version: 2, groups: [magic, other] });
  files.set(dir + "/state-groups.json", manifest);
  for (const title of ["少女", "成女", "长者", "术士", "精灵", "巫女", "女神"]) {
    files.set(dir + "/" + title + ".md", `---\nfacet: ${title}\nstateGroup: "${magic.id}"\n---\n${title}描述`);
  }
  const source = await readSplitSource(dir);
  const proposals = [
    { title: "少女", content: "少女描述", slot: "outfit" },
    { title: "新成女", content: "长大的外貌", sourceFile: "成女.md" },
    { title: "老年", content: "长者描述" },
    { title: "术士", content: "术士描述", group: magic.name },
    { title: "精灵", content: "精灵描述", slot: "outfit", group: "" },
    { title: "巫女", content: "巫女描述", group: other.id },
    { title: "女神", content: "女神描述" },
  ];
  runModel.mockImplementationOnce(async (opts) => {
    const prompt = opts.messages[1].content;
    expect(prompt).toContain(JSON.stringify(magic));
    expect(prompt).toContain(JSON.stringify({ sourceFile: "成女.md", group: magic.id }));
    if (transport === "json") opts.onOutputText(JSON.stringify({ core: "核心", facets: proposals }));
    else for (const proposal of proposals) await splitFacetTool(proposal.title, proposal, opts.toolContext);
  });
  const output = await splitLore({ entityName: "Ava", category: "characters", indexBody: "核心",
    existingFacets: source.existingFacets, stateGroups: source.definition.manifest.groups,
    baseUrl: "", apiKey: "", standard: "openai", modelId: "test" });
  const reviewed = splitDraftsForReview(source, output.facets);
  expect(reviewed.map((d) => d.meta.group)).toEqual([magic.id, magic.id, magic.id, magic.id, null, other.id, magic.id]);
  // The review may supply a display name, move a member, or clear an inherited group.
  reviewed[0].meta.group = magic.name;
  reviewed[6].meta.group = null;
  await applyLoreSplit("/project", source, "核心", reviewed);
  const saved = await readSplitSource(dir);
  expect(saved.definition.raw).toBe(manifest);
  expect(Object.fromEntries(saved.existingFacets.map((facet) => [facet.title, facet.group]))).toEqual({
    少女: magic.id, 新成女: magic.id, 老年: magic.id, 术士: magic.id, 精灵: null, 巫女: other.id, 女神: null,
  });
});

it("requires explicit identity when a label or inferred source has conflicting meanings", async () => {
  const duplicate = { ...other, name: magic.name };
  files.set(dir + "/state-groups.json", JSON.stringify({ version: 2, groups: [magic, duplicate] }));
  for (const [name, group] of [["Look.md", magic.id], ["obsolete.md", other.id]]) {
    files.set(dir + "/" + name, `---\nfacet: Red\nstateGroup: ${group}\n---\nsame body`);
  }
  const source = await readSplitSource(dir);
  const ambiguous = { ...draft("Red"), inheritGroup: true };
  expect(() => splitDraftsForReview(source, [ambiguous])).toThrow();
  expect(splitDraftsForReview(source, [{ ...ambiguous, sourceFile: "Look.md" }])[0].meta.group).toBe(magic.id);
  expect(() => splitDraftsForReview(source, [draft("Red", magic.name)])).toThrow();
  await expect(applyLoreSplit("/project", source, "core", [draft("Red", magic.name)])).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
});

it("retains two same-title sources through collection, retry, review and publication", async () => {
  files.clear();
  files.set(dir + "/young.md", "---\nfacet: Form\n---\nyoung body");
  files.set(dir + "/old.md", "---\nfacet: Form\n---\nold body");
  const source = await readSplitSource(dir);
  runModel.mockImplementationOnce(async (opts) => {
    for (const [file, content] of [["young.md", "draft body"], ["old.md", "old body"], ["young.md", "young body"]]) {
      await splitFacetTool(file, { title: "Form", sourceFile: file, content }, opts.toolContext);
    }
  });
  const output = await splitLore({ entityName: "Ava", indexBody: "Core", existingFacets: source.existingFacets,
    baseUrl: "", apiKey: "", standard: "openai", modelId: "test" });
  const reviewed = splitDraftsForReview(source, output.facets);
  expect(reviewed.map((entry) => entry.sourceFile)).toEqual(["young.md", "old.md"]);
  await applyLoreSplit("/project", source, "Core", reviewed);
  expect((await readSplitSource(dir)).existingFacets.map(({file, body}) => [file, body.trim()])).toEqual([
    ["young.md", "young body"], ["old.md", "old body"],
  ]);
});

it("keeps an unchanged member and gives a second draft from that source its own reviewed name", async () => {
  files.clear();
  files.set(dir + "/Wardrobe.md", "---\nfacet: Clothes\n---\nold wardrobe");
  const source = await readSplitSource(dir);
  const reviewed = splitDraftsForReview(source, [
    { ...draft("Outfit"), sourceFile: "Wardrobe.md" },
    { ...draft("Clothes"), sourceFile: "Wardrobe.md" },
  ]);
  reviewed[0].meta.title = "Evening";
  await applyLoreSplit("/project", source, "Core", reviewed);
  const saved = await readSplitSource(dir);
  expect(saved.existingFacets.map(({file, title}) => [file, title]).sort()).toEqual([
    ["Wardrobe.md", "Clothes"], ["evening.md", "Evening"],
  ]);
});

it.each([false, true])("keeps POSIX pins with case-distinct filenames (reverse order: %s)", async (reverse) => {
  files.clear();
  const entries = [["Red.md", "Red", "scarlet silk"], ["red.md", "red", "burgundy wool"]];
  for (const [file, title, body] of entries) files.set(dir + "/" + file, `---\nfacet: ${title}\n---\n${body}`);
  const source = await readSplitSource(dir);
  const proposals = source.existingFacets.map((f) => ({
    ...draft(f.title), content: f.body, sourceFile: reverse ? undefined : f.file,
  }));
  if (reverse) proposals.reverse();
  const reviewed = splitDraftsForReview(source, [draft("RED"), ...proposals]);
  await applyLoreSplit("/project", source, "Core", reviewed);
  const entity = await scanEntity("characters", "Ava", dir);
  expect(entity.facets.map((f) => f.file).sort()).toEqual(["Red.md", "red-2.md", "red.md"]);
  for (const [file, , body] of entries) {
    const selected = await selectLore("", { characters: [entity] }, [dir + "#" + file]);
    expect(selected.text).toContain(body);
    expect(selected.text).not.toContain(entries.find(([other]) => other !== file)![2]);
  }
});

it.each([String.raw`C:\Book\Hero`, String.raw`\\Server\Share\Hero`])(
  "reserves a Windows source spelling and resolves its existing pin after split at %s", async (root) => {
    files.clear();
    files.set(root + "/Red.md", "---\nfacet: Dress\n---\nscarlet silk");
    const source = await readSplitSource(root);
    const reviewed = splitDraftsForReview(source, [draft("Red"), { ...draft("Dress"), sourceFile: "Red.md", content: "scarlet silk" }]);
    await applyLoreSplit("/project", source, "Core", reviewed);
    const entity = await scanEntity("characters", "Hero", root);
    expect(entity.facets.map((f) => f.file).sort()).toEqual(["Red.md", "red-2.md"]);
    const selected = await selectLore("", {characters: [entity]}, [root.toLowerCase() + "#red.md"]);
    expect(selected.text).toContain("scarlet silk");
    expect(selected.text).not.toContain("Red body");
  },
);

it.each([false, true])("keeps an explicit same-title source ahead of title inference (new first: %s)", async (newFirst) => {
  files.clear();
  files.set(dir + "/state-groups.json", JSON.stringify({ version: 2, groups: [magic] }));
  files.set(dir + "/Red.md", `---\nfacet: Red\nstateGroup: ${magic.id}\n---\noriginal scarlet`);
  const source = await readSplitSource(dir);
  const proposals = [
    {title: "Red", sourceFile: "Red.md", content: "original scarlet"},
    {title: "Red", content: "new crimson"},
  ];
  if (newFirst) proposals.reverse();
  runModel.mockImplementationOnce(async (opts) => {
    for (const proposal of proposals) await splitFacetTool(proposal.content, proposal, opts.toolContext);
  });
  const output = await splitLore({ entityName: "Ava", indexBody: "Core", existingFacets: source.existingFacets,
    stateGroups: source.definition.manifest.groups, baseUrl: "", apiKey: "", standard: "openai", modelId: "test" });
  const reviewed = splitDraftsForReview(source, output.facets);
  await applyLoreSplit("/project", source, "Core", reviewed);
  const saved = await readSplitSource(dir);
  expect(saved.existingFacets.map(({file, body, group}) => [file, body.trim(), group]).sort()).toEqual([
    ["Red.md", "original scarlet", magic.id], ["red-2.md", "new crimson", null],
  ]);
  const entity = await scanEntity("characters", "Ava", dir);
  const pinned = await selectLore("", {characters: [entity]}, [dir + "#Red.md"]);
  expect(pinned.text).toContain("original scarlet");
  expect(pinned.text).not.toContain("new crimson");
});
