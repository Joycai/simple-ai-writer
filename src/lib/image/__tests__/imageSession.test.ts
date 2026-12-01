/**
 * The conversational edit chain: how one turn builds on another, and what
 * happens when the endpoint cannot edit at all.
 *
 * The fallback is the delicate part. An author who asked to change the hair
 * and silently received an unrelated new picture would blame the model, so a
 * regeneration standing in for an edit has to be both *correct* (the original
 * brief plus every instruction since, not just the last one) and *marked*.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model, Provider } from "../../ai/configDb";

const generateImage = vi.fn();
vi.mock("../../ai/image", async () => {
  const actual = await vi.importActual<typeof import("../../ai/image")>("../../ai/image");
  return { ...actual, generateImage: (...args: unknown[]) => generateImage(...args) };
});

// Scratch files and usage rows are I/O; the chain logic is what's under test.
const writeCandidates = vi.fn(async (_p: string, _s: string, turnId: string, imgs: unknown[]) =>
  imgs.map((_, i) => `/proj/.ai-writer/tmp/imagegen/sess/${turnId}-${i}.png`));
vi.mock("../session", () => ({
  writeCandidates: (...a: [string, string, string, unknown[]]) => writeCandidates(...a),
  discardSession: vi.fn(async () => {}),
  sweepScratch: vi.fn(async () => {}),
  recordGeneration: vi.fn(async () => {}),
}));
// Partial mock: the store now also pulls imageRequestParams (pure) from this
// module — only the I/O (usage rows) is stubbed out.
vi.mock("../index", async () => {
  const actual = await vi.importActual<typeof import("../index")>("../index");
  return { ...actual, recordImageUsage: vi.fn(async () => {}) };
});
// The source image is read through the model-bound reader, which decodes and
// re-encodes on a canvas there is none of here. What this test is about is
// which requests the edit chain issues, so the reader is stubbed whole.
vi.mock("../normalize", () => ({
  imageForModel: vi.fn(async () => ({ dataUrl: "data:image/png;base64,SRC", ext: "png", bytes: new Uint8Array() })),
}));
vi.mock("../../keyStore", () => ({ loadApiKey: vi.fn(async () => "test-key") }));

const { useImageStore } = await import("../../../stores/imageStore");
const { ImageHttpError } = await import("../../ai/image");

const PROVIDER = { id: "p1", baseUrl: "https://x/v1", apiStandard: "openai" } as unknown as Provider;
function model(caps?: Model["caps"]): Model {
  return { id: "m1", providerId: "p1", modelId: "img-1", type: "image", caps } as unknown as Model;
}
function ctx(m: Model) {
  return { projectPath: "/proj", model: m, provider: PROVIDER, apiKey: "k" };
}

/** One image back, so every call resolves to a usable turn. */
function oneImage() {
  return { images: [{ dataUrl: "data:image/png;base64,OUT", mime: "image/png" }] };
}

beforeEach(async () => {
  generateImage.mockReset();
  generateImage.mockResolvedValue(oneImage());
  writeCandidates.mockClear();
  await useImageStore.getState().begin("/proj");
});

describe("edit chain", () => {
  it("sends the source image on a model that can edit", async () => {
    const m = model({ edit: true });
    await useImageStore.getState().generate(ctx(m), "a knight");
    await useImageStore.getState().edit(ctx(m), "silver hair");

    const [, req] = generateImage.mock.calls[1];
    expect(req.images).toEqual(["data:image/png;base64,SRC"]);
    // The edit call carries the instruction alone — the picture supplies the
    // rest of the context.
    expect(req.prompt).toBe("silver hair");

    const turns = useImageStore.getState().turns;
    expect(turns).toHaveLength(2);
    expect(turns[1].parentId).toBe(turns[0].id);
    expect(turns[1].degraded).toBe(false);
  });

  it("regenerates from the accumulated brief when the model declares no edit support", async () => {
    const m = model({ edit: false });
    await useImageStore.getState().generate(ctx(m), "a knight");
    await useImageStore.getState().edit(ctx(m), "silver hair");

    expect(generateImage).toHaveBeenCalledTimes(2); // no wasted attempt
    const [, req] = generateImage.mock.calls[1];
    expect(req.images).toBeUndefined();
    expect(req.prompt).toBe("a knight\nsilver hair");
    expect(useImageStore.getState().turns[1].degraded).toBe(true);
  });

  it("falls back after the endpoint rejects the edit at runtime", async () => {
    const m = model({ edit: true });
    await useImageStore.getState().generate(ctx(m), "a knight");
    generateImage.mockRejectedValueOnce(new ImageHttpError("Image edit error", 404, "Not Found"));
    await useImageStore.getState().edit(ctx(m), "silver hair");

    expect(generateImage).toHaveBeenCalledTimes(3); // generate, failed edit, retry
    expect(generateImage.mock.calls[2][1].prompt).toBe("a knight\nsilver hair");
    expect(useImageStore.getState().turns[1].degraded).toBe(true);
  });

  it("surfaces a genuine refusal instead of quietly regenerating", async () => {
    const m = model({ edit: true });
    await useImageStore.getState().generate(ctx(m), "a knight");
    generateImage.mockRejectedValueOnce(
      new ImageHttpError("Image edit error", 400, "prompt rejected by safety system"));
    await useImageStore.getState().edit(ctx(m), "silver hair");

    expect(generateImage).toHaveBeenCalledTimes(2); // no retry
    expect(useImageStore.getState().turns).toHaveLength(1);
    expect(useImageStore.getState().error).toMatch(/safety system/);
  });

  it("accumulates every instruction down the chain, not just the last", async () => {
    const m = model({ edit: false });
    await useImageStore.getState().generate(ctx(m), "a knight");
    await useImageStore.getState().edit(ctx(m), "silver hair");
    await useImageStore.getState().edit(ctx(m), "in the rain");

    expect(generateImage.mock.calls[2][1].prompt).toBe("a knight\nsilver hair\nin the rain");
  });

  it("branches from whichever turn is on screen", async () => {
    const m = model({ edit: true });
    await useImageStore.getState().generate(ctx(m), "a knight");
    await useImageStore.getState().edit(ctx(m), "silver hair");
    const [root] = useImageStore.getState().turns;

    // Go back to the opening picture and take a different direction.
    useImageStore.getState().goTo(root.id);
    await useImageStore.getState().edit(ctx(m), "golden hair");

    const turns = useImageStore.getState().turns;
    expect(turns).toHaveLength(3);
    expect(turns[2].parentId).toBe(root.id);
    // The abandoned branch is still there to return to.
    expect(turns[1].parentId).toBe(root.id);
  });

  it("reports the chain for a saved image", async () => {
    const m = model({ edit: true });
    await useImageStore.getState().generate(ctx(m), "a knight");
    await useImageStore.getState().edit(ctx(m), "silver hair");
    const current = useImageStore.getState().currentId;

    expect(useImageStore.getState().instructionChain(current)).toEqual({
      prompt: "a knight",
      edits: ["silver hair"],
    });
  });

  it("drops a result that lands after the session ended", async () => {
    // Closing the modal is `abort(); void end(...)`, neither awaited. A
    // request that resolves in that window used to recreate the scratch
    // directory `end` had just deleted and revive a turn belonging to a
    // session nobody is looking at.
    const m = model({ edit: true });
    let release: (v: unknown) => void = () => {};
    generateImage.mockReturnValueOnce(new Promise((r) => { release = r; }));

    const inFlight = useImageStore.getState().generate(ctx(m), "a knight");
    await useImageStore.getState().end("/proj");
    release(oneImage());
    await inFlight;

    expect(useImageStore.getState().turns).toHaveLength(0);
    expect(useImageStore.getState().sessionId).toBeNull();
    expect(writeCandidates).not.toHaveBeenCalled();
    // The money was still spent, so it is still on the books.
    const { recordImageUsage } = await import("../index");
    expect(recordImageUsage).toHaveBeenCalled();
  });

  it("edits the candidate the author picked, not always the first", async () => {
    generateImage.mockResolvedValue({
      images: [
        { dataUrl: "data:image/png;base64,A", mime: "image/png" },
        { dataUrl: "data:image/png;base64,B", mime: "image/png" },
      ],
    });
    const m = model({ edit: true });
    await useImageStore.getState().generate(ctx(m), "a knight");
    const [root] = useImageStore.getState().turns;
    useImageStore.getState().choose(root.id, 1);

    expect(useImageStore.getState().currentImagePath()).toBe(root.candidates[1]);
  });
});

describe("image model groups", () => {
  const first = { ...model({ edit: true }), name: "First" };
  const backup = { ...model({ edit: true }), id: "m2", name: "Backup", modelId: "img-2" };
  const groupContext = {
    ...ctx(first),
    modelGroup: { id: "drawing", name: "Drawing", candidates: [first, backup].map((model) => ({ model, provider: PROVIDER })) },
  };

  it("attributes the output and usage to the successful backup", async () => {
    const { recordImageUsage } = await import("../index");
    vi.mocked(recordImageUsage).mockClear();
    generateImage.mockRejectedValueOnce(new ImageHttpError("Image", 429, '{"error":{"code":"rate_limit"}}'));

    await useImageStore.getState().generate(groupContext, "early morning platform");

    expect(generateImage.mock.calls.map(([connection]) => connection.modelId)).toEqual(["img-1", "img-2"]);
    const state = useImageStore.getState();
    expect(state.turns[0]?.groupResponse).toMatchObject({ modelId: "img-2", modelName: "Backup" });
    expect(state.modelAttempts.map((attempt) => attempt.state)).toEqual(["failed", "completed"]);
    expect(vi.mocked(recordImageUsage).mock.calls[0]?.[1].id).toBe("m2");
  });

  it("stops after a preview has been delivered", async () => {
    generateImage.mockImplementationOnce(async (_connection, request) => {
      request.onPreview(oneImage().images[0]);
      throw new ImageHttpError("Image", 500, "server error");
    });

    await useImageStore.getState().generate(groupContext, "early morning platform");

    expect(generateImage).toHaveBeenCalledOnce();
    expect(useImageStore.getState().modelAttempts.map((attempt) => attempt.state)).toEqual(["failed"]);
    expect(useImageStore.getState().error).toContain("server error");
  });

  it("keeps the source image when the first endpoint cannot edit", async () => {
    await useImageStore.getState().generate(groupContext, "a knight");
    generateImage.mockRejectedValueOnce(new ImageHttpError("Image edit error", 404, "Not Found"));

    await useImageStore.getState().edit(groupContext, "silver hair");

    expect(generateImage.mock.calls.slice(1).map(([connection, req]) => [connection.modelId, req.images]))
      .toEqual([["img-1", ["data:image/png;base64,SRC"]], ["img-2", ["data:image/png;base64,SRC"]]]);
    expect(useImageStore.getState().turns[1].degraded).toBe(false);
  });

  it("does not launch a backup after the image session has ended", async () => {
    let rejectRequest!: (error: Error) => void;
    generateImage.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject; }));
    const inFlight = useImageStore.getState().generate(groupContext, "a knight");
    await vi.waitFor(() => expect(generateImage).toHaveBeenCalledOnce());

    await useImageStore.getState().end("/proj");
    rejectRequest(new ImageHttpError("Image", 500, "server error"));
    await inFlight;

    expect(generateImage).toHaveBeenCalledOnce();
    expect(useImageStore.getState().preview).toBeNull();
  });
});
