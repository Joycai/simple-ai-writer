import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseFrontmatter } from "../../fs/markdown";
import { readEntityFile, scanEntity } from "../entity";
import { resolveLorePins } from "../resolvePins";
import { applyLoreSplit, readSplitSource, splitDraftsForReview } from "../splitApply";
import type { LoreFileChange } from "../stateGroups";

// Exercise the production filename plan on the volume running Vitest. Native
// CAS and rollback have their own Rust tests; this bridge applies its file list.
vi.mock("@tauri-apps/api/core", async (load) => ({
  ...await load<typeof import("@tauri-apps/api/core")>(),
  invoke: async (cmd: string, args: { path: string; content: string; dir: string; files: LoreFileChange[] }) => {
    switch (cmd) {
      case "fs_exists": return existsSync(args.path);
      case "fs_create_dir": return mkdir(args.path, { recursive: true });
      case "fs_read_text_file": return readFile(args.path, "utf8");
      case "fs_write_text_file": return writeFile(args.path, args.content);
      case "fs_read_dir": return (await readdir(args.path, { withFileTypes: true })).map((entry) => ({
        name: entry.name, path: join(args.path, entry.name), is_dir: entry.isDirectory(),
      }));
      case "fs_publish_lore_batch":
        for (const change of args.files) {
          const path = join(args.dir, change.file);
          if (change.remove) await unlink(path);
          else if (change.content !== null) await writeFile(path, change.content);
        }
        return true;
      default: throw new Error(`Unexpected filesystem command: ${cmd}`);
    }
  },
}));

it("reads the original text through each saved pin after splitting on the host filesystem", async () => {
  const project = await mkdtemp(join(tmpdir(), "split-pins-"));
  try {
    const dir = join(project, "Hero");
    await mkdir(dir);
    await writeFile(join(dir, "Red.md"), "---\nfacet: Red\n---\nRed silk");
    // A case-insensitive volume can still hold two differently named source
    // files whose facet titles map to the same lowercase slug.
    const second = existsSync(join(dir, "red.md")) ? "Alternate.md" : "red.md";
    await writeFile(join(dir, second), "---\nfacet: red\n---\nRed velvet");
    const originals = new Map([["Red.md", "Red silk"], [second, "Red velvet"]]);
    const pins = [...originals.keys()].map((file) => `${dir}#${file}`);
    const source = await readSplitSource(dir);
    const reviewed = splitDraftsForReview(source, source.existingFacets.map((facet) => ({
      sourceFile: facet.file, inheritGroup: true, content: facet.body,
      meta: { title: facet.title, keys: [], mode: "auto", group: null, priority: 0 },
    })));
    await applyLoreSplit(project, source, "Hero", reviewed);
    const entity = await scanEntity("characters", "Hero", dir);
    expect(entity.facets.map((facet) => facet.file).sort()).toEqual([...originals.keys()].sort());
    const resolved = resolveLorePins(pins, [entity]);
    for (const [file, body] of originals) {
      const pin = resolved.get(`${dir}#${file}`);
      expect(pin?.facetFile).toBe(file);
      const raw = await readEntityFile(pin!.entity.dirPath, pin!.facetFile!);
      expect(parseFrontmatter(raw).content.trim()).toBe(body);
    }
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
