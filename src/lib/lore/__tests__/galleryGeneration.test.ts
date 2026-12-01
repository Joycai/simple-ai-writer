import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Model, Provider } from "../../ai/configDb";
import { generateImage, ImageHttpError, type ImageResult } from "../../ai/image";
import { generateImagePrompt, settleImageResult } from "../../image";
import { imageForModel } from "../../image/normalize";
import { readGenerationRecords } from "../../image/session";
import { readLoreAvatarDraft, updateLoreAvatarDraft } from "../avatarGeneration";
import { withLoreImageDestination } from "../avatarDraft";
import { fillGeneratedLoreDescription, parseImagesMd, updateLoreImageEntry } from "../gallery";
import {
  applyLoreGalleryCandidate, draftLoreGalleryPrompt, generateLoreGalleryBatch, listLoreGalleryModels,
  previewLoreGallerySources, readLoreGalleryDraft, updateLoreGalleryDraft,
} from "../galleryGeneration";

const mocks = vi.hoisted(() => ({
  failAvatarWrite: false,
  waitForLock: vi.fn(),
  pauseIndexRename: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../../fs/fileio", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const locks = new Map<string, { token: string; released: Promise<void>; release: () => void }>();
  const statPath = async (name: string) => {
    const info = await fs.stat(name).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return info && { size: info.size, isDir: info.isDirectory() };
  };
  const write = async (name: string, contents: string | Uint8Array) => {
    if (mocks.failAvatarWrite && path.basename(name).startsWith(".avatar-")) throw new Error("Avatar is not writable");
    await fs.mkdir(path.dirname(name), { recursive: true });
    await fs.writeFile(name, contents);
  };
  return {
    projectFileLock: async (name: string, _root: string, command: { action: string; token?: string; wait?: boolean }) => {
      if (command.action === "probe") return locks.has(name);
      if (command.action === "release") {
        const lock = locks.get(name);
        if (lock?.token === command.token) {
          locks.delete(name);
          lock?.release();
        }
        return true;
      }
      while (locks.has(name)) {
        if (!command.wait) return false;
        mocks.waitForLock(name);
        await locks.get(name)?.released;
      }
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      locks.set(name, { token: command.token!, released, release });
      return true;
    },
    statPath,
    fileExists: async (name: string) => Boolean(await statPath(name)),
    readDir: async (name: string) => (await fs.readdir(name, { withFileTypes: true })).map(file => ({
      name: file.name, path: path.join(name, file.name), isDirectory: file.isDirectory(),
    })),
    readFile: (name: string) => fs.readFile(name, "utf8"),
    readBinaryFile: async (name: string) => new Uint8Array(await fs.readFile(name)),
    writeFile: write,
    writeBinaryFile: write,
    renamePath: async (from: string, to: string) => {
      if (path.basename(to) === "images.md") await mocks.pauseIndexRename?.();
      return fs.rename(from, to);
    },
    removeFile: fs.unlink,
    removeDir: (name: string) => fs.rm(name, { recursive: true }),
  };
});
vi.mock("../../ai/image", async (original) => ({ ...await original<typeof import("../../ai/image")>(), generateImage: vi.fn() }));
vi.mock("../../image", async (original) => ({
  ...await original<typeof import("../../image")>(), settleImageResult: vi.fn(async () => {}), generateImagePrompt: vi.fn(),
}));
vi.mock("../../image/normalize", () => ({ imageForModel: vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), dataUrl: PNG.dataUrl })) }));
vi.mock("../../keyStore", () => ({ loadApiKey: vi.fn(async () => "fixture") }));

const PNG = { mime: "image/png", dataUrl: "data:image/png;base64,AQID" };
const provider: Provider = { id: "p", name: "Fixture", baseUrl: "https://fixture.invalid", apiStandard: "openai_compat", createdAt: 0 };
const imageModel: Model = { id: "img", providerId: provider.id, modelId: "custom-image", name: "Fixture image", type: "image",
  enabled: true, priceIn: 0, priceOut: 0, priceCachedIn: 0, caps: { edit: true, maxRefs: 2 } };
const textModel: Model = { ...imageModel, id: "writer", type: "text", caps: undefined };
const settings = { models: [imageModel, textModel], providers: [provider] };
let projectPath: string;
let entryDir: string;

function target() { return { projectPath, entryDir }; }
const applyInput = { ...settings, activeModelId: null, language: "en", subAgents: {} as Parameters<typeof applyLoreGalleryCandidate>[2]["subAgents"] };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function mockOutput(images: ImageResult["images"] = [PNG]) {
  vi.mocked(generateImage).mockImplementation(async (_conn, request) => {
    const result = { images, requestId: crypto.randomUUID() };
    await request.onSettled?.(result);
    return result;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.failAvatarWrite = false;
  mocks.pauseIndexRename = undefined;
  mockOutput();
  projectPath = await mkdtemp(join(tmpdir(), "lore-gallery-"));
  entryDir = join(projectPath, ".ai-writer/lore/people/keeper");
  await mkdir(entryDir, { recursive: true });
  await Promise.all([
    writeFile(join(entryDir, "index.md"), "---\nname: Keeper\nsummary: Likes fog\n---\nWatches the tide."),
    writeFile(join(entryDir, "outfit.md"), "---\nfacet: Coat\n---\nA blue coat."),
    writeFile(join(entryDir, "tools.md"), "---\nfacet: Tools\n---\nA brass lantern."),
    writeFile(join(entryDir, "images.md"), "## front.png\nFull figure\n## side.png\nSide view"),
    writeFile(join(entryDir, "front.png"), "front"),
    writeFile(join(entryDir, "side.png"), "side"),
  ]);
});
afterEach(async () => rm(projectPath, { recursive: true, force: true }));

describe("persistent lore gallery generation", () => {
  it("uses a backup member that accepts the authored prompt length", async () => {
    const first: Model = { ...imageModel, id: "mini", modelId: "image-01", caps: { route: "minimax" } };
    const groupSettings = {
      ...settings, models: [first, imageModel],
      modelGroups: [{ id: "draw", name: "Draw", memberIds: [first.id, imageModel.id] }],
    };
    const prompt = "A keeper at sea. ".repeat(170).trim();
    const batch = await generateLoreGalleryBatch(target(), groupSettings, {
      modelId: "group:draw", prompt, referenceFiles: [],
    });

    expect(batch).toMatchObject({ status: "complete", modelId: imageModel.id });
    expect(vi.mocked(generateImage)).toHaveBeenCalledWith(expect.objectContaining({ modelId: imageModel.modelId }),
      expect.objectContaining({ prompt: expect.stringContaining(prompt) }));
  });

  it("keeps the two entry drafts apart and sends only the chosen facets and references", async () => {
    await updateLoreAvatarDraft(target(), { instruction: "Square avatar" });
    const selection = { facetFiles: ["tools.md"], referenceFiles: ["side.png"] };
    const preview = await previewLoreGallerySources(target(), imageModel.id, settings, selection);
    expect(preview.sources.texts.map(source => source.file)).toEqual(["index.md", "tools.md"]);
    expect(preview.references.map(reference => reference.file)).toEqual(["side.png"]);
    const batch = await generateLoreGalleryBatch(target(), settings, { ...selection, instruction: "Walk in the fog" });
    expect(batch).toMatchObject({ status: "complete", referenceFiles: ["side.png"] });
    const request = vi.mocked(generateImage).mock.lastCall?.[1];
    expect(request?.prompt).toContain("A brass lantern.");
    expect(request?.prompt).toContain("Walk in the fog");
    expect(request?.prompt).not.toContain("A blue coat.");
    expect(request).toMatchObject({ n: 1, images: [PNG.dataUrl], referenceOnly: true });
    expect(imageForModel).toHaveBeenCalledWith(join(entryDir, "side.png"), projectPath);
    expect(settleImageResult).toHaveBeenCalledWith(projectPath, expect.objectContaining({ id: imageModel.id }), "image-gen", 1, expect.anything());
    await updateLoreGalleryDraft(target(), { selectedId: batch.candidates[0].id, edits: { [batch.candidates[0].id]: "Add a bird" } });
    expect(await readLoreGalleryDraft(target())).toMatchObject({
      settings: { ...selection, selectedId: batch.candidates[0].id, edits: { [batch.candidates[0].id]: "Add a bird" } },
      batches: [{ id: batch.id }],
    });
    expect(await readLoreAvatarDraft(target())).toMatchObject({ settings: { instruction: "Square avatar", selectedId: null }, batches: [] });
  });

  it("drafts a prompt from selected local text without altering gallery form state", async () => {
    vi.mocked(generateImagePrompt).mockResolvedValueOnce({ prompt: "A foggy coast", aspect: "3:4", style: "", negative: "", note: "" });
    expect(await draftLoreGalleryPrompt(target(), settings, {
      promptModelId: textModel.id, facetFiles: ["outfit.md"], instruction: "Dawn", language: "en",
    })).toMatchObject({ prompt: "A foggy coast" });
    expect(generateImagePrompt).toHaveBeenCalledWith(expect.objectContaining({ material: expect.stringContaining("A blue coat."), instruction: "Dawn" }));
    expect(vi.mocked(generateImagePrompt).mock.lastCall?.[0].material).not.toContain("A brass lantern.");
    expect((await readLoreGalleryDraft(target())).settings.prompt).toBe("");
  });

  it("branches from the selected candidate and degrades unsupported edits to the accumulated text", async () => {
    const original = await generateLoreGalleryBatch(target(), settings, { prompt: "A keeper near the sea", referenceFiles: [] });
    const firstId = original.candidates[0].id;
    vi.mocked(generateImage).mockRejectedValueOnce(new ImageHttpError("Edit unavailable", 405, "method not allowed"));
    const edit = await generateLoreGalleryBatch(target(), settings, {}, { candidateId: firstId, instruction: "Add a red scarf" });
    expect(vi.mocked(generateImage).mock.calls[1][1]).toMatchObject({ prompt: "Add a red scarf", images: [PNG.dataUrl] });
    expect(vi.mocked(generateImage).mock.lastCall?.[1].prompt).toContain("A keeper near the sea");
    expect(vi.mocked(generateImage).mock.lastCall?.[1].prompt).toContain("Add a red scarf");
    expect(vi.mocked(generateImage).mock.lastCall?.[1].images).toBeUndefined();
    expect(edit).toMatchObject({ origin: { candidateId: firstId, instruction: "Add a red scarf", degraded: true }, editChain: ["Add a red scarf"] });
    expect((await readLoreGalleryDraft(target())).batches.map(batch => batch.id)).toEqual([edit.id, original.id]);
  });

  it("never duplicates a gallery entry when the avatar replacement has to be retried", async () => {
    const batch = await generateLoreGalleryBatch(target(), settings, { prompt: "At the watchtower", referenceFiles: [], output: { aspect: "3:4" } });
    const id = batch.candidates[0].id;
    mocks.failAvatarWrite = true;
    await expect(applyLoreGalleryCandidate(target(), id, { ...applyInput, asAvatar: true, description: "Manual caption" })).rejects.toThrow("not writable");
    const saved = (await readLoreGalleryDraft(target())).batches[0].candidates[0].savedFile;
    expect(saved).toMatch(/^ai-.*\.png$/);
    mocks.failAvatarWrite = false;
    expect(await applyLoreGalleryCandidate(target(), id, { ...applyInput, asAvatar: true })).toEqual({ file: saved, avatarChanged: true });
    const index = await readFile(join(entryDir, "images.md"), "utf8");
    expect(index.match(/## ai-/g)).toHaveLength(1);
    expect(index).toContain("Manual caption");
    expect(parseImagesMd(index).find(image => image.file === saved)?.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await readFile(join(entryDir, "avatar.png"))).toEqual(Buffer.from([1, 2, 3]));
    const records = await readGenerationRecords(projectPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ path: join(entryDir, saved!), prompt: expect.stringContaining("At the watchtower"), aspect: "3:4" });
  });

  it("preserves a manual caption written while an automatic caption is saving", async () => {
    const { promise: saving, resolve: started } = deferred();
    const { promise: gate, resolve: resume } = deferred();
    mocks.pauseIndexRename = () => {
      mocks.pauseIndexRename = undefined;
      started();
      return gate;
    };
    const automatic = withLoreImageDestination(target(),
      () => fillGeneratedLoreDescription(entryDir, projectPath, "front.png", "Full figure", "Automatic"));
    await saving;
    const manual = updateLoreImageEntry(entryDir, "front.png", { desc: "Manual", slot: "portrait" });
    const waitedForCaption = mocks.waitForLock.mock.calls.some(([name]) => name.endsWith("/destination.lock"));
    resume();
    await Promise.all([automatic, manual]);
    expect(waitedForCaption).toBe(true);
    expect(parseImagesMd(await readFile(join(entryDir, "images.md"), "utf8"))).toContainEqual({
      file: "front.png", desc: "Manual", slot: "portrait",
    });
  });

  it("retains Midjourney as one grid and every returned Seedream layer as a candidate", async () => {
    const midjourney = { ...settings, models: [{ ...imageModel, caps: { route: "midjourney" as const } }] };
    expect(listLoreGalleryModels(midjourney)).toMatchObject([{ maxCount: 1, canEdit: false }]);
    expect(await generateLoreGalleryBatch(target(), midjourney, { count: 4 })).toMatchObject({ requested: 1, status: "complete" });
    const layers = { ...settings, models: [{ ...imageModel, caps: {
      route: "ark" as const, dialect: "seedream-5-pro" as const, edit: true, options: { seedreamMode: "layers" as const },
    } }] };
    mockOutput(Array.from({ length: 5 }, (_, index) => ({ ...PNG, layer: { name: `Layer ${index + 1}` } })));
    const batch = await generateLoreGalleryBatch(target(), layers, { referenceFiles: ["front.png"] });
    expect(batch).toMatchObject({ requested: 1, status: "complete" });
    expect(batch.candidates.map(candidate => candidate.layer)).toEqual(["Layer 1", "Layer 2", "Layer 3", "Layer 4", "Layer 5"]);
    expect(vi.mocked(generateImage).mock.lastCall?.[1]).toMatchObject({ n: 1, images: [PNG.dataUrl], referenceOnly: true });
  });

  it("lets a gallery author fill only one of a ComfyUI workflow's reference slots", async () => {
    const workflow = JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "first.png" } },
      "2": { class_type: "LoadImage", inputs: { image: "second.png" } },
    });
    const comfy = { ...settings, models: [{ ...imageModel, caps: { route: "comfyui" as const, comfy: { workflow } } }] };
    const batch = await generateLoreGalleryBatch(target(), comfy, { referenceFiles: ["front.png"] });
    expect(batch).toMatchObject({ status: "complete", referenceFiles: ["front.png"] });
    expect(vi.mocked(generateImage).mock.lastCall?.[1]).toMatchObject({ n: 1, images: [PNG.dataUrl], referenceOnly: true });
  });
});
