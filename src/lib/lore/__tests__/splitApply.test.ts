import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyLoreSplit, readSplitSource, splitDraftsForReview } from "../splitApply";
import type { LoreFileChange } from "../stateGroups";
import { splitLore } from "../splitter";
import { splitFacetTool } from "../../agent/splitTools";
import type { AgentRuntimeOptions } from "../../agent/runtime";

const runModel = vi.hoisted(() => vi.fn<(opts: AgentRuntimeOptions) => Promise<void>>());
vi.mock("../../agent/runtime", () => ({ runAgent: runModel }));

const dir = "/project/entry";
const files = new Map<string, string>();
const entityFiles = () => new Map([...files].filter(([path]) => path.startsWith(dir + "/")));
const backup = vi.fn(async (path: string, raw: string) => { files.set(path, raw); });
const publish = vi.fn(async (cmd: string, args: {dir: string; files: LoreFileChange[]; roster: string[]}) => {
  expect(cmd).toBe("fs_publish_lore_batch");
  expect(args.dir).toBe(dir);
  const roster = [...entityFiles().keys()].map((p) => p.slice(dir.length + 1))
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
  readDir: async () => [...entityFiles().keys()].map((path) => ({ name: path.slice(dir.length + 1), isDirectory: false })),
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
