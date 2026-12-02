import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseFacetMeta, saveEditedFacetWithImages, saveEntityMetaAndBody, saveFacetFile, scanEntity } from "../entity";
import { addLoreImage, parseImagesMd, removeLoreImage, resolveFacetImages, retireLoreImage, serializeImagesMd, setEntityAvatar, updateLoreImageEntry, withCurrentGalleryImage, withGalleryWrite } from "../gallery";
import type { FacetMeta } from "../model";
import type { LoreFileChange } from "../stateGroups";

const files = new Map<string, string | Uint8Array>();
const dirs = new Set<string>();
const locks = new Map<string, { token: string; released: Promise<void>; release: () => void }>();
const { publish, waiting, beforeRename } = vi.hoisted(() => ({
  publish: vi.fn<(changes: LoreFileChange[]) => void>(),
  waiting: vi.fn<(path: string) => void>(),
  beforeRename: vi.fn<(path: string) => void>(),
}));
vi.mock("@tauri-apps/api/core", async (load) => ({
  ...await load<typeof import("@tauri-apps/api/core")>(),
  invoke: (cmd: string, { dir, files: changes }: { dir: string; files: LoreFileChange[] }) => {
    expect(cmd).toBe("fs_publish_lore_batch");
    publish(changes);
    if (changes.some(change => (files.get(dir + "/" + change.file) ?? null) !== change.expected)) return false;
    for (const change of changes) {
      if (change.content !== null) files.set(dir + "/" + change.file, change.content);
    }
    return true;
  },
}));
vi.mock("../../fs/fileio", () => ({
  fileExists: async (name: string) => dirs.has(name) || files.has(name) || [...files.keys()].some(path => path.startsWith(name + "/")),
  statPath: async (name: string) => files.has(name) ? { isDir: false } : null,
  projectFileLock: async (path: string, _root: string, op: { action: "acquire" | "release"; token: string }) => {
    if (op.action === "release") {
      const previous = locks.get(path);
      if (previous?.token === op.token) {
        locks.delete(path);
        previous.release();
      }
      return true;
    }
    while (locks.has(path)) {
      waiting(path);
      await locks.get(path)?.released;
    }
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    locks.set(path, { token: op.token, released, release });
    return true;
  },
  readDir: async (dir: string) => [...files.keys()].filter(name => name.startsWith(dir + "/"))
    .map(name => ({ name: name.slice(dir.length + 1), isDirectory: false })),
  readFile: async (name: string) => {
    const raw = files.get(name);
    if (typeof raw !== "string") throw Error("Missing text: " + name);
    return raw;
  },
  readBinaryFile: async (name: string) => {
    const raw = files.get(name);
    if (!(raw instanceof Uint8Array)) throw Error("Missing image: " + name);
    return raw;
  },
  writeBinaryFile: async (name: string, bytes: Uint8Array) => { files.set(name, bytes); },
  writeFile: async (name: string, text: string) => { files.set(name, text); },
  removeFile: async (name: string) => { files.delete(name); },
  makeDir: async () => {},
  renamePath: async (from: string, to: string) => {
    beforeRename(to);
    if (dirs.delete(from)) dirs.add(to);
    for (const [name, data] of [...files]) {
      if (name === from || name.startsWith(from + "/")) {
        files.set(to + name.slice(from.length), data);
        files.delete(name);
      }
    }
  },
}));

const dir = "/project/.ai-writer/lore/characters/ava";
const path = (file: string) => dir + "/" + file;
const facetFile = "dress.md";
const manifest = "## front.png\nslot: outfit\nFront view\n";
const body = "A winter dress.";
const meta: FacetMeta = { title: "Dress", keys: ["dress"], group: null, priority: 0, mode: "auto" };
const png = new Uint8Array([137, 80, 78, 71]);
function text(file: string) { return files.get(path(file)) as string; }
function entity() { return scanEntity("characters", "ava", dir); }

beforeEach(() => {
  publish.mockReset();
  waiting.mockReset();
  beforeRename.mockReset();
  locks.clear();
  files.clear();
  dirs.clear();
  dirs.add(dir);
  files.set(path("images.md"), manifest);
  files.set(path("front.png"), png);
});

describe("facet gallery links", () => {
  it("publishes an ordered mix of legacy gallery photos and uploads with the facet", async () => {
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "upload", requestedName: "front.png", bytes: png, sendToModel: true },
      { kind: "existing", file: "front.png", expectedId: null },
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0].map(change => change.file)).toEqual(["images.md", facetFile]);
    const entry = await entity();
    const [facet] = entry.facets;
    const [back, front] = resolveFacetImages(entry, facet);
    expect([back.file, front.file]).toEqual(["front-2.png", "front.png"]);
    expect(facet.imageIds).toEqual([back.id, front.id]);
    expect(facet.modelImageIds).toEqual([back.id]);
    expect(entry.images).toHaveLength(2);
    expect(front).toMatchObject({ slot: "outfit", desc: "Front view" });
    expect(files.get(path(back.file))).toEqual(png);

    await saveEditedFacetWithImages(dir, facetFile, text(facetFile), meta, body, null, undefined, [
      { kind: "id", id: back.id! },
      { kind: "id", id: front.id!, sendToModel: true },
    ]);
    const updated = await entity();
    expect(updated.facets[0].modelImageIds).toEqual([front.id]);
    expect(resolveFacetImages(updated, updated.facets[0]).map(image => image.id)).toEqual([back.id, front.id]);
  });

  it("loads older links as display-only and ignores send IDs outside the linked images", () => {
    const legacy = '---\nfacet: Dress\nimageIds: ["front", "back"]\n---\n';
    expect(parseFacetMeta(legacy, facetFile)).toMatchObject({ imageIds: ["front", "back"] });
    expect(parseFacetMeta(legacy, facetFile)?.modelImageIds).toBeUndefined();
    const updated = legacy.replace('facet: Dress\n', 'facet: Dress\nmodelImageIds: ["other", "back", "back"]\n');
    expect(parseFacetMeta(updated, facetFile)?.modelImageIds).toEqual(["back"]);
  });

  it("keeps one identity through caption, gallery name and facet title edits, then unlinks without deleting", async () => {
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "existing", file: "front.png", expectedId: null },
    ]);
    const [saved] = (await entity()).facets;
    await updateLoreImageEntry(dir, "front.png", { slot: "portrait", desc: "Silk" });
    const [image] = parseImagesMd(text("images.md"));
    expect(image.id).toBe(saved.imageIds?.[0]);
    files.set(path("images.md"), serializeImagesMd([{ ...image, file: "winter.png" }]));
    files.delete(path("front.png"));
    files.set(path("winter.png"), png);
    await saveFacetFile(dir, facetFile, { ...meta, title: "Winter dress" }, body);
    const afterRename = await entity();
    expect(resolveFacetImages(afterRename, afterRename.facets[0])).toMatchObject([
      { file: "winter.png", slot: "portrait", desc: "Silk" },
    ]);
    await expect(withCurrentGalleryImage(dir, image.id!, async image => image.file)).resolves.toBe("winter.png");
    await saveEditedFacetWithImages(dir, facetFile, text(facetFile), meta, body, null, undefined, []);
    const afterUnlink = await entity();
    expect(afterUnlink.facets[0].imageIds).toBeUndefined();
    expect(afterUnlink.images[0]).toMatchObject({ file: "winter.png", id: image.id });
    expect(files.has(path("winter.png"))).toBe(true);
  });

  it("reports old links as missing when a deleted filename is reused", async () => {
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "existing", file: "front.png", expectedId: null },
    ]);
    const old = (await entity()).facets[0].imageIds;
    await removeLoreImage(dir, "front.png", old?.[0] ?? null);
    const reused = await addLoreImage(dir, "front.png", png);
    await saveEditedFacetWithImages(dir, "other.md", null, { ...meta, title: "Other" }, body, null, undefined, [
      { kind: "existing", file: reused, expectedId: parseImagesMd(text("images.md"))[0].id ?? null },
    ]);
    const reloaded = await entity();
    const original = reloaded.facets.find(facet => facet.file === facetFile)!;
    const other = reloaded.facets.find(facet => facet.file === "other.md")!;
    expect(original.imageIds).toEqual(old);
    expect(resolveFacetImages(reloaded, original)).toEqual([]);
    expect(resolveFacetImages(reloaded, other)[0].id).not.toBe(old?.[0]);
    expect(parseFacetMeta(text(facetFile), facetFile)?.charCount).toBe(body.length);
  });

  it("rolls back uploaded files when the source facet changed during edit", async () => {
    files.set(path(facetFile), "---\nfacet: Newer file\n---\n");
    await expect(saveEditedFacetWithImages(dir, facetFile, "outdated source", meta, body, null, undefined, [
      { kind: "upload", requestedName: "back.png", bytes: png },
      { kind: "existing", file: "front.png", expectedId: null },
    ])).rejects.toThrow();
    expect(text("images.md")).toBe(manifest);
    expect(text(facetFile)).toBe("---\nfacet: Newer file\n---\n");
    expect([...files.keys()]).toEqual([path("images.md"), path("front.png"), path(facetFile)]);
  });

  it("keeps a concurrent gallery edit and leaves the new facet unpublished", async () => {
    const updated = manifest.replace("Front view", "Edited caption");
    publish.mockImplementationOnce(() => { files.set(path("images.md"), updated); });
    await expect(saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "existing", file: "front.png", expectedId: null },
    ])).rejects.toThrow();
    expect(text("images.md")).toBe(updated);
    expect(files.has(path(facetFile))).toBe(false);
  });

  it("reserves the filename of a missing linked image while the manifest still lists it", async () => {
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "existing", file: "front.png", expectedId: null },
    ]);
    files.delete(path("front.png"));
    expect(await addLoreImage(dir, "front.png", png)).toBe("front-2.png");
    const reloaded = await entity();
    expect(resolveFacetImages(reloaded, reloaded.facets[0])).toEqual([]);
  });

  it("keeps gallery uploads named avatar.png separate from the entry avatar", async () => {
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "upload", requestedName: "avatar.png", bytes: png },
    ]);
    const before = await entity();
    expect(before.avatarPath).toBeNull();
    expect(resolveFacetImages(before, before.facets[0])[0].file).toBe("avatar-2.png");
    await setEntityAvatar(dir, new Uint8Array([7, 8, 9]), "png");
    const after = await entity();
    const [linked] = resolveFacetImages(after, after.facets[0]);
    expect(files.get(linked.absPath)).toEqual(png);
    expect(after.avatarPath).toBe(path("avatar.png"));
  });

  it("separates a legacy gallery row pointing to the avatar while retaining its ID", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    files.set(path("avatar.png"), png);
    files.set(path("images.md"), serializeImagesMd([{ file: "avatar.png", desc: "Dress", id }]));
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "existing", file: "avatar.png", expectedId: id },
    ]);
    expect(files.get(path("avatar.png"))).toEqual(png);
    await setEntityAvatar(dir, new Uint8Array([7, 8, 9]), "png");
    const after = await entity();
    const [linked] = resolveFacetImages(after, after.facets[0]);
    expect(linked).toMatchObject({ id, file: "avatar-2.png", desc: "Dress" });
    expect(files.get(linked.absPath)).toEqual(png);
  });

  it.each([null, "00000000-0000-0000-0000-000000000001"])("rejects a stale picked image after basename reuse (observed %s)", async (expectedId) => {
    if (expectedId) files.set(path("images.md"), serializeImagesMd([{ file: "front.png", desc: "Old", id: expectedId }]));
    await removeLoreImage(dir, "front.png", expectedId);
    expect(await addLoreImage(dir, "front.png", new Uint8Array([3, 2, 1]))).toBe("front.png");
    expect(parseImagesMd(text("images.md"))[0].id).toBeTruthy();
    await expect(removeLoreImage(dir, "front.png", expectedId)).rejects.toThrow();
    expect(files.get(path("front.png"))).toEqual(new Uint8Array([3, 2, 1]));
    await expect(saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "existing", file: "front.png", expectedId },
    ])).rejects.toThrow();
    expect(files.has(path(facetFile))).toBe(false);
    if (expectedId) {
      const read = vi.fn(async () => "wrong bytes");
      await expect(withCurrentGalleryImage(dir, expectedId, read)).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("finishes gallery publication before moving the entry and refuses later stale uploads", async () => {
    const original = await entity();
    let move!: ReturnType<typeof saveEntityMetaAndBody>;
    publish.mockImplementationOnce(() => {
      move = saveEntityMetaAndBody("/project", original, {
        name: "Rin", aliases: [], category: "characters", summary: "",
      }, "");
    });
    await saveEditedFacetWithImages(dir, facetFile, null, meta, body, null, undefined, [
      { kind: "upload", requestedName: "back.png", bytes: png },
    ]);
    const moved = await move;
    const entry = await scanEntity(moved.category, moved.id, moved.dirPath);
    expect(waiting).toHaveBeenCalledWith(expect.stringContaining("/characters/ava/destination.lock"));
    expect(resolveFacetImages(entry, entry.facets[0])[0].file).toBe("back.png");
    expect(files.get(moved.dirPath + "/back.png")).toEqual(png);
    await expect(saveEditedFacetWithImages(dir, "new.md", null, meta, body, null, undefined, [
      { kind: "upload", requestedName: "stale.png", bytes: png },
    ])).rejects.toThrow();
    expect([...files.keys()].some(name => name.startsWith(dir + "/"))).toBe(false);
  });

  it.each(["retained links", "unlink all", "independent facet writer"] as const)("waits for the entry lock when saving %s", async (edit) => {
    const id = "00000000-0000-0000-0000-000000000001";
    const original = `---\nfacet: Dress\nimageIds: ["${id}"]\n---\n${body}`;
    files.set(path(facetFile), original);
    let ready!: () => void;
    let resume!: () => void;
    let queued!: () => void;
    const acquired = new Promise<void>(resolve => { ready = resolve; });
    const released = new Promise<void>(resolve => { resume = resolve; });
    const waitingToSave = new Promise<void>(resolve => { queued = resolve; });
    waiting.mockImplementation(() => queued());
    const otherOperation = withGalleryWrite(dir, async () => {
      ready();
      await released;
    });
    await acquired;
    const save = edit === "independent facet writer"
      ? saveFacetFile(dir, facetFile, meta, "Changed text", original)
      : saveEditedFacetWithImages(dir, facetFile, original, meta, "Changed text", null, undefined,
        edit === "retained links" ? [{ kind: "id", id }] : []);
    await waitingToSave;
    try {
      expect(publish).not.toHaveBeenCalled();
      expect(text(facetFile)).toBe(original);
    } finally {
      resume();
    }
    await Promise.all([otherOperation, save]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(text(facetFile)).toContain("Changed text");
  });

  it("restores a gallery binary moved into backups when manifest retirement fails", async () => {
    const file = path("front.png");
    const binBackup = "/project/.ai-writer/backups/front.png";
    const before = manifest + "\n## side.png\nSide view\n";
    files.set(path("images.md"), before);
    files.set(path("side.png"), png);
    beforeRename.mockImplementationOnce(() => { throw Error("manifest write failed"); });
    await expect(retireLoreImage(dir, "front.png", null, async () => {
      files.set(binBackup, files.get(file)!);
      files.delete(file);
      return { mdBackup: null, binBackup };
    })).rejects.toThrow("manifest write failed");
    expect(files.get(file)).toEqual(png);
    expect(files.has(binBackup)).toBe(false);
    expect(text("images.md")).toBe(before);
  });

  it("keeps imported links unresolved in entries without the same gallery identity", () => {
    const id = "00000000-0000-0000-0000-000000000001";
    const facet = parseFacetMeta("---\nfacet: Dress\nimageIds: [\"" + id + "\"]\n---\n" + body, facetFile)!;
    const image = { file: "front.png", desc: "", slot: null, absPath: "/other/front.png" };
    expect(resolveFacetImages({ images: [image] }, facet)).toEqual([]);
    expect(resolveFacetImages({ images: [{ ...image, id, file: "../front.png" }] }, facet)).toEqual([]);
    expect(resolveFacetImages({ images: [{ ...image, id }, { ...image, id, file: "back.png" }] }, facet)).toEqual([]);
  });
});
