import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Model, Provider } from "../../ai/configDb";
import { generateImage, type ImageResult } from "../../ai/image";
import { projectFileLock } from "../../fs/fileio";
import { recordImageUsage } from "../../image";
import { imageForModel } from "../../image/normalize";
import {
  applyLoreAvatarCandidate, AvatarInstructionTooLong, generateLoreAvatarBatch, listLoreAvatarModels, previewLoreAvatarSources,
  readLoreAvatarDraft, subscribeLoreAvatarDraft, updateLoreAvatarDraft,
} from "../avatarGeneration";

const faults = vi.hoisted(() => ({ rejectAvatarWrite: false }));

vi.mock("../../fs/fileio", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  async function scoped(file: string, root?: string) {
    if (!root) return;
    const parts = path.relative(root, file).split(path.sep);
    if (parts[0] === "..") throw new Error("Out of scope");
    let cursor = root;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      const info = await fs.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (info?.isSymbolicLink()) throw new Error("Linked resource");
    }
  }
  const write = async (file: string, bytes: string | Uint8Array) => {
    if (faults.rejectAvatarWrite && path.basename(file).startsWith(".avatar-")) throw new Error("Disk write rejected");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  return {
    projectFileLock: vi.fn(async (file: string, root: string, operation: { action: string }) => {
      if (operation.action === "acquire") {
        await scoped(file, root);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "", { flag: "a" });
      }
      return operation.action !== "probe";
    }),
    readFile: async (file: string, root?: string) => { await scoped(file, root); return fs.readFile(file, "utf8"); },
    fileExists: async (file: string) => fs.access(file).then(() => true, () => false),
    readDir: async (dir: string) => (await fs.readdir(dir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(item => ({ name: item.name, path: path.join(dir, item.name), isDirectory: item.isDirectory() })),
    statPath: async (file: string, root?: string) => {
      await scoped(file, root);
      return fs.stat(file).then(info => ({ size: info.size, isDir: info.isDirectory() }), (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
    },
    writeFile: write,
    writeBinaryFile: write,
    renamePath: fs.rename,
    removeFile: fs.unlink,
    removeDir: (dir: string) => fs.rm(dir, { recursive: true }),
    readBinaryFile: async (file: string, root?: string) => {
      await scoped(file, root);
      return new Uint8Array(await fs.readFile(file));
    },
  };
});

vi.mock("../../keyStore", () => ({ loadApiKey: vi.fn(async () => "fixture-key") }));
vi.mock("../../image/normalize", () => ({ imageForModel: vi.fn(async () => ({
  bytes: new Uint8Array([9]), dataUrl: IMAGE.dataUrl, ext: "png",
})) }));
vi.mock("../../image", async importOriginal => ({
  ...await importOriginal<typeof import("../../image")>(),
  recordImageUsage: vi.fn(async () => {}),
}));
vi.mock("../../ai/image", async importOriginal => ({
  ...await importOriginal<typeof import("../../ai/image")>(),
  generateImage: vi.fn(),
}));

const PNG = { dataUrl: "data:image/png;base64,AQID", mime: "image/png" };
const IMAGE = { dataUrl: "data:image/jpeg;base64,BAUG", mime: "image/jpeg" };
const provider: Provider = { id: "p", name: "Fixture", baseUrl: "https://fixture.invalid", apiStandard: "openai_compat", createdAt: 0 };
const model: Model = { id: "img", providerId: provider.id, modelId: "custom-image", name: "Fixture image", type: "image",
  enabled: true, priceIn: 0, priceOut: 0, priceCachedIn: 0, caps: { edit: true, maxRefs: 2 } };
const settings = { models: [model], providers: [provider] };
let projectPath: string;
let entryDir: string;

const target = () => ({ projectPath, entryDir });
const output = (...images: ImageResult["images"]): ImageResult => ({ images, requestId: crypto.randomUUID() });

beforeEach(async () => {
  faults.rejectAvatarWrite = false;
  vi.clearAllMocks();
  vi.mocked(generateImage).mockReset();
  projectPath = await mkdtemp(join(tmpdir(), "lore-avatar-"));
  entryDir = join(projectPath, ".ai-writer/lore/people/keeper");
  await mkdir(join(entryDir, "assets"), { recursive: true });
  await writeFile(join(entryDir, "index.md"), "---\nname: Keeper\nsummary: Blue coat\n---\nCarries a lantern. ![local](assets/Sea%20Mist.png) ![outside](../outside.png) ![remote](https://example.invalid/sea.png)");
  await writeFile(join(entryDir, "outfit.md"), "---\nfacet: Coat\n---\nDark blue wool.");
  await writeFile(join(entryDir, "notes.md"), "Unclassified notes.");
  await writeFile(join(entryDir, "images.md"), "## gallery.png\nBrass button.\n## ../outside.png\nOTHER ENTRY DESCRIPTION");
  await writeFile(join(entryDir, "gallery.png"), "fake png");
  await writeFile(join(entryDir, "assets/Sea Mist.png"), "fake png");
  await writeFile(join(entryDir, "../outside.png"), "not belonging to entry");
});
afterEach(async () => rm(projectPath, { recursive: true, force: true }));

describe("knowledge-base avatar generation", () => {
  it("previews and sends only entry-local references, honoring model support and limits", async () => {
    if (process.platform !== "win32") {
      await symlink(join(entryDir, "../outside.png"), join(entryDir, "escaping.png"));
      await writeFile(join(entryDir, "images.md"), "## gallery.png\nBrass button.\n## escaping.png\nLINKED OUTSIDE");
    }
    const preview = await previewLoreAvatarSources(target(), model.id, settings);
    expect(preview.references.map(image => image.file)).toEqual(["gallery.png", "assets/Sea Mist.png"]);
    expect(preview.sources.texts.map(source => source.file)).toEqual(["index.md", "outfit.md"]);
    vi.mocked(generateImage).mockImplementation(async (_conn, req) => {
      const result = output(PNG, PNG);
      await req.onSettled?.(result);
      return result;
    });
    const batch = await generateLoreAvatarBatch(target(), settings, { count: 2, instruction: "Full body" });
    expect(batch).toMatchObject({ status: "complete", requested: 2, missing: 0, referenceFiles: ["gallery.png", "assets/Sea Mist.png"] });
    expect(imageForModel).toHaveBeenCalledWith(join(entryDir, "gallery.png"), projectPath);
    const request = vi.mocked(generateImage).mock.calls[0][1];
    expect(request).toMatchObject({ n: 2, referenceOnly: true, images: [IMAGE.dataUrl, IMAGE.dataUrl] });
    expect(request.prompt).toContain("Blue coat");
    expect(request.prompt).toContain("Dark blue wool.");
    expect(request.prompt).toContain("Brass button");
    expect(request.prompt).toContain("Full body");
    expect(request.prompt).not.toMatch(/example\.invalid|Unclassified notes|LINKED OUTSIDE|OTHER ENTRY DESCRIPTION/);
    expect(recordImageUsage).toHaveBeenCalledExactlyOnceWith(projectPath, expect.objectContaining({ id: model.id }), "image-gen", 2,
      undefined, undefined, 2, expect.any(String), undefined);

    const textOnly = { ...settings, models: [{ ...model, caps: { edit: false } }] };
    expect(await previewLoreAvatarSources(target(), model.id, textOnly)).toMatchObject({ referenceStatus: "text-only", references: [] });
    vi.mocked(imageForModel).mockClear();
    await generateLoreAvatarBatch(target(), textOnly, { count: 2 });
    expect(imageForModel).not.toHaveBeenCalled();
    expect(vi.mocked(generateImage).mock.lastCall?.[1]).not.toHaveProperty("images");
  });

  it("shows alternatives to the default reference and sends the saved replacement with a one-image model", async () => {
    const singleRef = { ...settings, models: [{ ...model, caps: { edit: true, maxRefs: 1 } }] };
    const preview = await previewLoreAvatarSources(target(), model.id, singleRef);
    expect(preview.referenceLimit).toBe(1);
    expect(preview.sources.images.map(image => image.file)).toEqual(["gallery.png", "assets/Sea Mist.png"]);
    expect(preview.references.map(image => image.file)).toEqual(["gallery.png"]);

    const referenceFiles = ["assets/Sea Mist.png"];
    await updateLoreAvatarDraft(target(), { referenceFiles });
    expect((await readLoreAvatarDraft(target())).settings.referenceFiles).toEqual(referenceFiles);
    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    expect((await generateLoreAvatarBatch(target(), singleRef)).referenceFiles).toEqual(referenceFiles);
    expect(imageForModel).toHaveBeenCalledExactlyOnceWith(join(entryDir, referenceFiles[0]), projectPath);
    expect(vi.mocked(generateImage).mock.lastCall?.[1].images).toEqual([IMAGE.dataUrl]);

    vi.mocked(imageForModel).mockClear();
    await updateLoreAvatarDraft(target(), { referenceFiles: [] });
    expect((await generateLoreAvatarBatch(target(), singleRef)).referenceFiles).toEqual([]);
    expect(imageForModel).not.toHaveBeenCalled();
    expect(vi.mocked(generateImage).mock.lastCall?.[1]).not.toHaveProperty("images");
  });

  it("includes all facets by default and restricts avatar sources when facetFiles are selected", async () => {
    await writeFile(join(entryDir, "history.md"), "---\nfacet: History\n---\nSilver compass. ![compass](assets/Compass.png)");
    await writeFile(join(entryDir, "assets/Compass.png"), "fake png");

    const defaultPreview = await previewLoreAvatarSources(target(), model.id, settings);
    expect(defaultPreview.sources.texts.map(source => source.file)).toEqual(["index.md", "history.md", "outfit.md"]);
    expect(defaultPreview.sources.images.map(image => image.file)).toContain("assets/Compass.png");

    await updateLoreAvatarDraft(target(), { facetFiles: ["outfit.md"] });
    expect((await readLoreAvatarDraft(target())).settings.facetFiles).toEqual(["outfit.md"]);
    const filteredPreview = await previewLoreAvatarSources(target(), model.id, settings, ["outfit.md"]);
    expect(filteredPreview.sources.texts.map(source => source.file)).toEqual(["index.md", "outfit.md"]);
    expect(filteredPreview.sources.images.map(image => image.file)).not.toContain("assets/Compass.png");

    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    await generateLoreAvatarBatch(target(), settings);
    const filteredPrompt = vi.mocked(generateImage).mock.lastCall?.[1].prompt;
    expect(filteredPrompt).toContain("Dark blue wool.");
    expect(filteredPrompt).not.toContain("Silver compass.");

    await updateLoreAvatarDraft(target(), { facetFiles: [] });
    expect((await readLoreAvatarDraft(target())).settings.facetFiles).toEqual([]);
    await generateLoreAvatarBatch(target(), settings);
    const emptyPrompt = vi.mocked(generateImage).mock.lastCall?.[1].prompt;
    expect(emptyPrompt).toContain("Blue coat");
    expect(emptyPrompt).not.toContain("Dark blue wool.");
    expect(emptyPrompt).not.toContain("Silver compass.");
  });

  it("uses the GPT Image 2.6 Images API limit for existing models without a saved limit", async () => {
    const gptImage = { ...model, modelId: "gpt-image-2.6-sunburst", caps: { edit: true } };
    const gptSettings = { ...settings, models: [gptImage] };
    const preview = await previewLoreAvatarSources(target(), model.id, gptSettings);
    const referenceFiles = ["gallery.png", "assets/Sea Mist.png"];
    expect(preview.referenceLimit).toBe(16);
    expect(preview.references.map(image => image.file)).toEqual(referenceFiles);
    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    expect((await generateLoreAvatarBatch(target(), gptSettings)).referenceFiles).toEqual(referenceFiles);
    expect(vi.mocked(generateImage).mock.lastCall?.[1].images).toHaveLength(2);
  });

  it.each([
    ["a two-slot ComfyUI workflow", {
      route: "comfyui", comfy: { workflow: JSON.stringify({
        "1": { class_type: "LoadImage", inputs: { image: "first.png" } },
        "2": { class_type: "LoadImage", inputs: { image: "second.png" } },
      }) },
    }, 2],
    ["a text-only model", { edit: false }, 0],
  ] as const)("uses a compatible model group member when the selection cannot run on %s", async (_label, caps, automaticCount) => {
    const first: Model = { ...model, id: "first", modelId: "first-image", caps };
    const groupSettings = {
      ...settings, models: [first, model],
      modelGroups: [{ id: "draw", name: "Draw", memberIds: [first.id, model.id] }],
    };
    const modelId = "group:draw";
    const preview = await previewLoreAvatarSources(target(), modelId, groupSettings);
    expect(preview).toMatchObject({ referenceStatus: "supported", referenceLimit: 2 });
    expect(preview.references).toHaveLength(automaticCount);

    const referenceFiles = ["assets/Sea Mist.png"];
    await updateLoreAvatarDraft(target(), { modelId, referenceFiles });
    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    expect(await generateLoreAvatarBatch(target(), groupSettings)).toMatchObject({ modelId: model.id, referenceFiles });
    expect(vi.mocked(generateImage)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ modelId: model.modelId }),
      expect.objectContaining({ images: [IMAGE.dataUrl] }),
    );
  });

  it("keeps previous batches, persists partial output and selection, and rejects duplicate submissions", async () => {
    const chat = { ...settings, models: [{ ...model, caps: { edit: false, route: "chat" as const } }] };
    vi.mocked(generateImage).mockResolvedValueOnce(output(PNG));
    const first = await generateLoreAvatarBatch(target(), chat, { count: 1 });
    const chosen = first.candidates[0].id;
    await updateLoreAvatarDraft(target(), { selectedId: chosen });
    let release!: (value: ImageResult) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>(ready => { requestStarted = ready; });
    vi.mocked(generateImage)
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; requestStarted(); }))
      .mockRejectedValueOnce(new Error("provider failed"))
      .mockResolvedValueOnce(output(IMAGE));
    const changes = vi.fn();
    const unsubscribe = subscribeLoreAvatarDraft(target(), changes);
    const second = generateLoreAvatarBatch(target(), chat, { count: 3, instruction: "Full body" });
    await started;
    expect(await readLoreAvatarDraft(target())).toMatchObject({ busy: true, batches: [{ status: "running" }, { status: "complete" }] });
    await expect(generateLoreAvatarBatch(target(), chat, { count: 4 })).rejects.toThrow("active operation");
    await updateLoreAvatarDraft(target(), { instruction: "Next batch" });
    release(output(PNG));
    expect(await second).toMatchObject({ status: "partial", missing: 1, issue: "request", candidates: [expect.anything(), expect.anything()] });
    unsubscribe();
    expect(changes).toHaveBeenCalled();
    expect(vi.mocked(generateImage).mock.calls.every(([, req]) => req.n === 1)).toBe(true);
    expect(await readLoreAvatarDraft(target())).toMatchObject({
      busy: false, settings: { selectedId: chosen, instruction: "Next batch", count: 3 },
      batches: [{ instruction: "Full body", status: "partial" }, { id: first.id }],
    });
    const otherEntry = join(dirname(entryDir), "other");
    expect(await readLoreAvatarDraft({ projectPath, entryDir: otherEntry })).toMatchObject({ batches: [], settings: { count: 1 } });

    const statusFile = join(dirname(first.candidates[0].path), "batch.json");
    const manifest = JSON.parse(await readFile(statusFile, "utf8"));
    await writeFile(statusFile, JSON.stringify({ ...manifest, status: "running" }));
    const reopened = await readLoreAvatarDraft(target());
    expect(reopened.batches[1]).toMatchObject({ id: first.id, status: "interrupted", candidates: first.candidates });
  });

  it("requests each Gemini candidate separately and settles each result", async () => {
    const gemini = { ...settings, models: [{ ...model, caps: { edit: false, route: "gemini" as const } }] };
    vi.mocked(generateImage).mockImplementation(async (_conn, req) => {
      const result = output(PNG);
      await req.onSettled?.(result);
      return result;
    });
    const batch = await generateLoreAvatarBatch(target(), gemini, { count: 4 });
    expect(batch).toMatchObject({ status: "complete", requested: 4, missing: 0 });
    expect(batch.candidates).toHaveLength(4);
    expect(vi.mocked(generateImage).mock.calls.map(([, req]) => req.n)).toEqual([1, 1, 1, 1]);
    expect(recordImageUsage).toHaveBeenCalledTimes(4);
  });

  it("keeps grid-only models out of the standalone avatar model list", () => {
    const grid = { ...model, id: "grid-only", caps: { route: "midjourney" as const } };
    expect(listLoreAvatarModels({ ...settings, models: [grid, model] }).map(option => option.id)).toEqual([model.id]);
  });

  it("fits long entry text to MiniMax's prompt budget while keeping the visual instructions", async () => {
    const minimax = { ...settings, models: [{ ...model, caps: { edit: false, route: "minimax" as const } }] };
    await writeFile(join(entryDir, "index.md"), "---\nname: Keeper\n---\nBlue coat. " + "🧥".repeat(900));
    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    await generateLoreAvatarBatch(target(), minimax, { instruction: "Full body portrait" });
    const prompt = vi.mocked(generateImage).mock.calls[0][1].prompt;
    expect(prompt.length).toBeLessThanOrEqual(1500);
    expect(prompt).toContain("Blue coat.");
    expect(prompt).toMatch(/Full body portrait$/);
    await expect(generateLoreAvatarBatch(target(), minimax, { instruction: "x".repeat(1500) }))
      .rejects.toBeInstanceOf(AvatarInstructionTooLong);
    expect(generateImage).toHaveBeenCalledTimes(1);
  });

  it("prevents applying or generating while another window owns the operation lock", async () => {
    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    const first = await generateLoreAvatarBatch(target(), settings);
    const selectedId = first.candidates[0].id;
    await updateLoreAvatarDraft(target(), { selectedId });
    const manifestPath = join(dirname(first.candidates[0].path), "batch.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, status: "running" }));

    await vi.mocked(projectFileLock).withImplementation(async (file, _root, operation) =>
      file.endsWith("/operation.lock") ? operation.action === "probe" : operation.action !== "probe", async () => {
      expect(await readLoreAvatarDraft(target())).toMatchObject({ busy: true, batches: [{ status: "running" }] });
      await expect(applyLoreAvatarCandidate(target())).rejects.toThrow("active operation");
      await expect(generateLoreAvatarBatch(target(), settings)).rejects.toThrow("active operation");
      expect(generateImage).toHaveBeenCalledTimes(1);
      expect((await readLoreAvatarDraft(target())).settings.selectedId).toBe(selectedId);
    });
    expect(await readLoreAvatarDraft(target())).toMatchObject({ busy: false, batches: [{ status: "interrupted" }] });
  });

  it("keeps lock files distinct from draft folders even for entry IDs ending in .lock", async () => {
    await updateLoreAvatarDraft(target(), { instruction: "Existing entry" });
    const other = { projectPath, entryDir: `${entryDir}.draft.lock` };
    await updateLoreAvatarDraft(other, { instruction: "Another entry" });
    expect((await readLoreAvatarDraft(target())).settings.instruction).toBe("Existing entry");
    expect((await readLoreAvatarDraft(other)).settings.instruction).toBe("Another entry");
  });

  it("ignores a stale selection after another window clears the draft and saves other edits", async () => {
    vi.mocked(generateImage).mockResolvedValue(output(PNG));
    const first = await generateLoreAvatarBatch(target(), settings);
    const selectedId = first.candidates[0].id;
    await applyLoreAvatarCandidate(target(), selectedId);
    const saved = await updateLoreAvatarDraft(target(), { selectedId, instruction: "New draft" });
    expect(saved).toMatchObject({ selectedId: null, instruction: "New draft" });
    expect(await readLoreAvatarDraft(target())).toMatchObject({ settings: saved, batches: [] });
    expect(await generateLoreAvatarBatch(target(), settings)).toMatchObject({ status: "complete", instruction: "New draft" });
  });

  it("preserves the current avatar if the selected candidate fails to save, then publishes only on explicit confirmation", async () => {
    await writeFile(join(entryDir, "avatar.PNG"), "existing");
    vi.mocked(generateImage).mockResolvedValue(output(IMAGE));
    const batch = await generateLoreAvatarBatch(target(), settings);
    const selectedId = batch.candidates[0].id;
    await updateLoreAvatarDraft(target(), { selectedId });
    expect(await readFile(join(entryDir, "avatar.PNG"), "utf8")).toBe("existing");
    const gallery = await readFile(join(entryDir, "images.md"), "utf8");
    faults.rejectAvatarWrite = true;
    await expect(applyLoreAvatarCandidate(target())).rejects.toThrow("Disk write rejected");
    expect(await readFile(join(entryDir, "avatar.PNG"), "utf8")).toBe("existing");
    expect((await readLoreAvatarDraft(target())).settings.selectedId).toBe(selectedId);
    faults.rejectAvatarWrite = false;
    await expect(applyLoreAvatarCandidate(target(), "../../outside.png")).rejects.toThrow("no longer exists");
    await applyLoreAvatarCandidate(target());
    expect(new Uint8Array(await readFile(join(entryDir, "avatar.jpg")))).toEqual(new Uint8Array([4, 5, 6]));
    await expect(readFile(join(entryDir, "avatar.PNG"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(entryDir, "images.md"), "utf8")).toBe(gallery);
    expect(await readLoreAvatarDraft(target())).toMatchObject({ batches: [], settings: { selectedId: null, count: 1 } });
  });
});
