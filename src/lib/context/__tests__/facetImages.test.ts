import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_REQUEST_IMAGE_CHARS } from "../../ai/imagePart";
import { IMAGE_TOKENS } from "../../ai/tokenEstimate";
import { imageForModel } from "../../image/normalize";
import { withCurrentGalleryImage } from "../../lore/gallery";
import { prepareFacetImages, projectedFacetImageReport, type FacetImageCandidate } from "../facetImages";
import type { LoreActivationReport } from "../loreSelect";
import { prepareTurnFacetImages } from "../prepareTurnFacetImages";
import { projectTurnContextParts, withTurnContextParts } from "../turnContextParts";
import type { StreamMessage } from "../../ai/types";

vi.mock("../../image/normalize", () => ({ imageForModel: vi.fn() }));
vi.mock("../../lore/gallery", async (original) => ({
  ...await original<typeof import("../../lore/gallery")>(),
  withCurrentGalleryImage: vi.fn(),
}));

function candidate(facetFile: string, imageId: string): FacetImageCandidate {
  return {
    entityDir: "/project/lore/aria",
    entityLabel: "Aria",
    facetFile,
    facetTitle: facetFile,
    imageId,
    image: {
      id: imageId,
      file: `${imageId}.png`,
      absPath: `/project/lore/aria/${imageId}.png`,
      slot: null,
      desc: `Caption for ${imageId}`,
    },
  };
}

const newReport = (): LoreActivationReport => ({ entities: [], budgetChars: 0, usedChars: 0 });
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

function useLiveCandidates(...current: FacetImageCandidate[]) {
  vi.mocked(withCurrentGalleryImage).mockImplementation(async (_dir, id, use) => {
    const available = current.find(item => item.imageId === id) ?? candidate("facet", id);
    return available.image ? use(available.image) : undefined;
  });
}

beforeEach(() => {
  vi.mocked(withCurrentGalleryImage).mockReset();
  useLiveCandidates();
  vi.mocked(imageForModel).mockReset().mockResolvedValue({
    dataUrl: `data:image/png;base64,${PNG}`, bytes: Uint8Array.from(atob(PNG), c => c.charCodeAt(0)), ext: "png",
  });
});

describe("prepareFacetImages", () => {
  it("selects at most two ordered images per facet and four per request", async () => {
    const picks = [
      candidate("armor", "front"), candidate("armor", "back"), candidate("armor", "detail"),
      candidate("dress", "dress-front"), candidate("dress", "dress-back"),
      candidate("coat", "coat-front"),
    ];
    const report = newReport();
    const parts = await prepareFacetImages(picks, { allowImages: true, report });
    expect(parts.filter((part) => part.type === "image_url")).toHaveLength(4);
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["sent", "sent", "budget", "sent", "sent", "budget"]);
    expect(report.facetImages?.[2].descriptionIncluded).toBe(true);
    expect(imageForModel).toHaveBeenCalledWith("/project/lore/aria/front.png", "/project/lore/aria");
    expect(imageForModel).toHaveBeenCalledTimes(4);
  });

  it("sends a shared image once with both visible facet labels before it", async () => {
    const first = candidate("armor", "shared");
    const second = { ...candidate("dress", "shared"), entityLabel: null, facetTitle: "observed outfit" };
    const report = newReport();
    const parts = await prepareFacetImages([first, second], { allowImages: true, report });
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("observed outfit") });
    expect(parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("Aria / armor") });
    expect(parts[1].type).toBe("image_url");
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["sent", "duplicate"]);
    expect(imageForModel).toHaveBeenCalledTimes(1);
  });

  it("reuses a picture already attached for another facet without consuming a new image slot", async () => {
    const report = newReport();
    const parts = await prepareFacetImages([
      candidate("armor", "shared"),
      candidate("dress", "front"), candidate("dress", "back"), candidate("dress", "shared"),
    ], { allowImages: true, report });
    expect(parts.filter(part => part.type === "image_url")).toHaveLength(3);
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["sent", "sent", "sent", "duplicate"]);
  });

  it("reports a shared description as text on both facets", async () => {
    const report = newReport();
    const parts = await prepareFacetImages([
      candidate("armor", "shared"), candidate("dress", "shared"),
    ], { allowImages: false, report });
    expect(parts).toHaveLength(1);
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["description-only", "description-only"]);
  });

  it("uses descriptions for text models and reports unavailable captions without reading files", async () => {
    const withDescription = candidate("armor", "front");
    const noDescription = candidate("armor", "back");
    noDescription.image!.desc = "";
    const missing = { ...candidate("armor", "missing"), image: undefined };
    useLiveCandidates(noDescription, missing);
    const report = newReport();
    const parts = await prepareFacetImages([withDescription, noDescription, missing], { allowImages: false, report });
    expect(parts).toMatchObject([{ type: "text", text: expect.stringContaining("Caption for front") }]);
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["description-only", "unavailable", "unavailable"]);
    expect(imageForModel).not.toHaveBeenCalled();
  });

  it("includes the next readable image when an earlier link only supplies a description", async () => {
    vi.mocked(imageForModel).mockResolvedValueOnce({ dataUrl: "data:image/png;base64,AAAA", bytes: new Uint8Array(3), ext: "png" });
    const report = newReport();
    const parts = await prepareFacetImages([
      candidate("armor", "broken"), candidate("armor", "front"), candidate("armor", "back"),
    ], { allowImages: true, report });
    expect(parts.filter((p) => p.type === "image_url")).toHaveLength(2);
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["unavailable", "sent", "sent"]);
    expect(report.facetImages?.[0].descriptionIncluded).toBe(true);
  });

  it("sends a restored stable ID even if it was absent in the index snapshot", async () => {
    const report = newReport();
    const restored = { ...candidate("armor", "front"), image: undefined };
    const parts = await prepareFacetImages([restored], { allowImages: true, report });
    expect(parts.map(part => part.type)).toEqual(["text", "image_url"]);
    expect(report.facetImages?.[0]).toMatchObject({ status: "sent", imageFile: "front.png" });
  });

  it("corrects the normalized MIME from the bytes and falls back on a decode failure", async () => {
    const bytes = Uint8Array.from(atob(PNG), c => c.charCodeAt(0));
    const truncated = bytes.slice(0, 26);
    const truncatedUrl = `data:image/png;base64,${btoa(String.fromCharCode(...truncated))}`;
    const decode = vi.fn().mockRejectedValueOnce(new Error("Truncated PNG")).mockResolvedValueOnce(undefined);
    vi.stubGlobal("Image", class FakeImage {
      naturalWidth = 1;
      naturalHeight = 1;
      decode = decode;
    });
    try {
      vi.mocked(imageForModel)
        .mockResolvedValueOnce({ dataUrl: truncatedUrl, bytes: truncated, ext: "png" })
        .mockResolvedValueOnce({ dataUrl: `data:image/jpeg;base64,${PNG}`, bytes, ext: "jpeg" });
      const report = newReport();
      const parts = await prepareFacetImages([
        candidate("armor", "broken"), candidate("armor", "front"),
      ], { allowImages: true, report });
      expect(decode).toHaveBeenCalledTimes(2);
      expect(parts[2]).toMatchObject({ image_url: { url: `data:image/png;base64,${PNG}` } });
      expect(report.facetImages?.[0]).toMatchObject({ status: "unavailable", descriptionIncluded: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not normalize a filename that no longer belongs to the matched image ID", async () => {
    const report = newReport();
    vi.mocked(withCurrentGalleryImage).mockResolvedValueOnce(undefined);
    const old = candidate("armor", "front");
    const parts = await prepareFacetImages([old], { allowImages: true, report });
    expect(withCurrentGalleryImage).toHaveBeenCalledWith(old.entityDir, old.imageId, expect.any(Function));
    expect(imageForModel).not.toHaveBeenCalled();
    expect(parts).toEqual([]);
    expect(report.facetImages?.[0].status).toBe("unavailable");
  });

  it("re-resolves text before using descriptions and reports description budget accurately", async () => {
    const gone = candidate("armor", "deleted");
    const old = candidate("armor", "edited");
    const edited = candidate("armor", "edited");
    edited.image!.desc = "New description";
    useLiveCandidates({ ...gone, image: undefined }, edited);
    const report = newReport();
    const parts = await prepareFacetImages([
      gone, old, candidate("coat", "c"), candidate("coat", "d"), candidate("coat", "e"), candidate("coat", "f"),
    ], { allowImages: false, report });
    expect(parts[0]).toMatchObject({ text: expect.stringContaining("New description") });
    expect(report.facetImages?.map(({ status }) => status)).toEqual([
      "unavailable", "description-only", "description-only", "description-only", "description-only", "description-budget",
    ]);
    expect(imageForModel).not.toHaveBeenCalled();
  });

  it("keeps descriptions and reports omitted images when the final request shrinks", async () => {
    const report = newReport();
    const bare = candidate("armor", "bare");
    bare.image!.desc = "";
    useLiveCandidates(bare);
    const parts = await prepareFacetImages([
      candidate("armor", "front"), candidate("dress", "front"), bare,
    ], { allowImages: true, report });
    const turn: StreamMessage = { role: "user", content: "Describe the outfit." };
    const included = projectTurnContextParts([turn], parts, turn, (messages) => messages, 160);
    expect(included.parts).toMatchObject([{ type: "text", text: expect.stringContaining("Caption for front") }]);
    expect(projectedFacetImageReport(report.facetImages, parts, included.parts)).toMatchObject([
      { status: "budget", descriptionIncluded: true },
      { status: "budget", descriptionIncluded: true },
      { status: "budget" },
    ]);
  });

  it("reserves capacity for existing attachments and falls back when text or image bytes are tight", async () => {
    const picks = [candidate("armor", "front"), candidate("armor", "back")];
    const report = newReport();
    const parts = await prepareFacetImages(picks, { allowImages: true, spentImageCount: 3, report });
    expect(parts.filter((p) => p.type === "image_url")).toHaveLength(1);
    expect(report.facetImages?.map(({ status }) => status)).toEqual(["sent", "budget"]);
    expect(report.facetImages?.[1].descriptionIncluded).toBe(true);

    for (const opts of [{ availableImageTokens: IMAGE_TOKENS }, { spentImageChars: MAX_REQUEST_IMAGE_CHARS - 1 }]) {
      const limited = await prepareFacetImages(picks, { allowImages: true, ...opts, report });
      expect(limited.every((p) => p.type === "text")).toBe(true);
      expect(report.facetImages?.map(({ status }) => status)).toEqual(["budget", "budget"]);
    }
  });
});

it("uses the request model's admission and keeps description-only tasks as plain text", async () => {
  const history: StreamMessage[] = [{ role: "user", content: "Describe the outfit." }];
  const report = newReport();
  const parts = await prepareTurnFacetImages([candidate("coat", "side")], {
    history, report, messageCeiling: 10_000, signal: new AbortController().signal,
    conn: { baseUrl: "http://localhost", standard: "openai", modelId: "text-fixture", apiKey: "fixture", modelType: "text" },
  });
  expect(report.facetImages?.[0].status).toBe("description-only");
  expect(imageForModel).not.toHaveBeenCalled();
  expect(withTurnContextParts(history, parts)[0].content).toEqual(expect.stringContaining("Caption for side"));
  expect(history[0].content).toBe("Describe the outfit.");
});

it("reserves the model prefix before preparing any image bytes", async () => {
  const history: StreamMessage[] = [{ role: "user", content: "Describe the outfit." }];
  const report = newReport();
  const parts = await prepareTurnFacetImages([candidate("coat", "side")], {
    history, report, messageCeiling: 900, signal: new AbortController().signal,
    conn: {
      baseUrl: "http://localhost", standard: "openai", modelId: "vision-fixture", apiKey: "fixture",
      modelType: "multimodal", prefix: "Instructions for the writer. ".repeat(30),
    },
  });
  expect(parts).toMatchObject([{ type: "text", text: expect.stringContaining("Caption for side") }]);
  expect(report.facetImages?.[0].status).toBe("budget");
  expect(imageForModel).not.toHaveBeenCalled();
});
