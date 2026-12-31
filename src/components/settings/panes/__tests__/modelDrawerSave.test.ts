import { describe, expect, it } from "vitest";
import { draftFromCaps } from "../imageCapsDraft";
import { initialModelForm, toModelSave } from "../modelDrawerSave";

function fixture(): Parameters<typeof toModelSave>[0] {
  const existing = {
    id: "existing", providerId: "p", modelId: " m ", name: "  ", type: "text" as const,
    priceIn: 12, priceCachedIn: 0, priceOut: 4, temperature: 0, enabled: true,
  };
  const form = initialModelForm({
    existing, comfySeed: false, comfyName: "", stored: draftFromCaps(undefined), defaultFeeGroupId: "group",
  });
  return {
    identity: { form, providerId: "p", provider: undefined, channel: undefined, existing },
    limits: {
      parsedCtx: 0, parsedOut: 256, temperature: Number(form.temperature), probed: { ctx: 8192 },
      formCategory: undefined, thinkingBudget: undefined,
    },
    media: { imageDraft: draftFromCaps(undefined) },
    search: { retrieval: { format: "openai-embedding", path: "/embeddings" } },
    features: {
      declaredServerTools: undefined, pdfInput: true, vlHiResWire: false, vlHighResolution: true,
      videoInput: true, videoFpsText: "", translateWire: false, structuredOutput: undefined, verbosityWire: false,
    },
    routing: {
      route: "openai", channelRoutes: ["openai", "responses"], parked: { responses: { maxOutput: 4000 } },
      relayUpstream: undefined,
    },
  };
}

describe("model drawer save projection", () => {
  it("preserves zero, unbound fees and parked routes without mutating the draft", () => {
    const input = fixture();
    expect(input.identity.form.temperature).toBe("0");
    const original = structuredClone(input);
    expect(toModelSave(input).shared).toMatchObject({
      modelId: "m", name: "m", priceIn: 12, priceCachedIn: 0, priceOut: 4, feeGroupId: undefined,
      temperature: 0, contextSize: undefined, maxOutput: 256, probedContextSize: 8192,
      pdfInput: true, vlHighResolution: undefined, reasoningEffort: undefined,
      activeRoute: undefined, routes: { responses: { maxOutput: 4000 } },
    });
    expect(input).toEqual(original);
  });

  it("clears image pricing on switch to ASR and clears ASR when switching back to text", () => {
    const input = fixture();
    const { form } = input.identity;
    form.type = "asr";
    form.pricePerImage = "0.1";
    form.pricePerSecond = "0.002";
    expect(toModelSave(input).shared).toMatchObject({
      pricePerSecond: 0.002, pricePerImage: undefined, caps: undefined, pdfInput: undefined,
      asrFormat: expect.any(String),
    });
    form.type = "text";
    expect(toModelSave(input).shared).toMatchObject({ pricePerSecond: undefined, asrFormat: undefined });
  });

  it("rejects a missing workflow and invalid image defaults", () => {
    const input = fixture();
    const { form } = input.identity;
    form.type = "image";
    form.capsRoute = "comfyui";
    expect(toModelSave(input)).toEqual({ error: "aiConfig.models.comfyMissing" });
    form.capsRoute = "images-api";
    input.media.imageDraft.route = "images-api";
    input.media.imageDraft.defaults = { aspect: "invalid" };
    expect(toModelSave(input)).toEqual({ error: "imageOutput.errors.aspect" });
  });

  it("rejects absolute URLs only where retrieval paths are saved", () => {
    const input = fixture();
    input.search.retrieval.path = "https://example.invalid/embeddings";
    input.identity.form.type = "embedding";
    expect(toModelSave(input)).toEqual({ error: "semantic.invalidPath" });
    input.identity.form.type = "text";
    expect(toModelSave(input).shared).toMatchObject({ retrieval: undefined });
  });
});
