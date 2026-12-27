import { describe, expect, it } from "vitest";
import { findModelPreset, MODEL_PRESETS } from "../modelPresets";
import { FEE_GROUP_PRESETS } from "../feeGroupPresets";
import { resolveThinkingCategory } from "../capability/values";
import { effortMenuForDisplay, reasoningBody } from "../reasoning";

describe("built-in model presets", () => {
  it("matches explicit IDs and aliases without guessing related models", () => {
    const preset = findModelPreset("  [relay] OpenAI/GPT-6.2-SOL  ", {});
    expect(preset).toMatchObject({ id: "gpt-6.2-sol", contextSize: 1_050_000, maxOutput: 128_000, type: "multimodal" });
    expect(findModelPreset("anthropic/claude-opus-5.5")?.id).toBe("claude-opus-5-5");
    expect(findModelPreset("models/gemini-3-pro-image-preview")?.type).toBe("image");
    expect(findModelPreset("qwen3.8-max-0902")?.id).toBe("qwen3.8-max");
    expect(findModelPreset("gpt-5.6")?.id).toBe("gpt-5.6-sol");
    expect(findModelPreset("gpt-6.2-sol-extra")).toBeUndefined();
    expect(findModelPreset("gemini-3.8-flash-tts")).toBeUndefined();
  });

  it.each([
    ["gpt-5.6-sol", 5, 0.5, 30],
    ["gpt-5.6-terra", 2, 0.2, 12],
    ["gpt-5.6-luna", 0.2, 0.02, 1.2],
    ["gpt-6-astra", 10, 1, 50],
    ["gpt-6-sol", 2, 0.2, 10],
    ["gpt-6-luna", 0.1, 0.01, 0.5],
    ["gpt-6.1-sol", 2, 0.1, 10],
    ["gpt-6.1-terra", 1, 0.05, 5],
    ["gpt-6.2-astra", 8, 0.4, 40],
    ["gpt-6.2-sol", 2, 0.1, 10],
  ] as const)("prefills documented limits and standard price bands for %s", (id, input, cache, output) => {
    expect(findModelPreset(id)).toMatchObject({
      id, vendor: "OpenAI", type: "multimodal", contextSize: 1_050_000, maxOutput: 128_000,
    });
    expect(FEE_GROUP_PRESETS.find((preset) => preset.id === `${id}:≤272k`)?.draft).toMatchObject({
      inputPrice: input, cacheInputPrice: cache, outputPrice: output,
    });
    expect(FEE_GROUP_PRESETS.find((preset) => preset.id === `${id}:>272k`)?.draft).toMatchObject({
      inputPrice: input * 2, cacheInputPrice: cache * 2, outputPrice: output * 1.5,
    });
  });

  it("resolves documented Gemini effort levels and their wire spellings", () => {
    const neon = resolveThinkingCategory({ modelId: "gemini-4-neon" }, "gemini", "google");
    expect(effortMenuForDisplay(neon, neon.menu)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(reasoningBody(neon, "xhigh")).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } } });
    const helium = resolveThinkingCategory({ modelId: "gemini-helium" }, "gemini", "google");
    expect(effortMenuForDisplay(helium, helium.menu)).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect(reasoningBody(helium, "minimal")).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: true } } });
    expect(reasoningBody(helium, "xhigh")).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH", includeThoughts: true } } });
    const heliumInteractions = resolveThinkingCategory({ modelId: "gemini-4-helium" }, "gemini_interactions", "google");
    expect(effortMenuForDisplay(heliumInteractions, heliumInteractions.menu)).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect(reasoningBody(heliumInteractions, "minimal")).toMatchObject({ generation_config: { thinking_level: "minimal", thinking_summaries: "auto" } });
    expect(reasoningBody(heliumInteractions, "xhigh")).toMatchObject({ generation_config: { thinking_level: "xhigh", thinking_summaries: "auto" } });
    const argon = resolveThinkingCategory({ modelId: "gemini-4-argon" }, "gemini", "google");
    expect(effortMenuForDisplay(argon, argon.menu)).toEqual(["low", "medium", "high"]);
  });

  it("includes a price draft for every model and keeps published rate variants distinct", () => {
    const byId = new Map(FEE_GROUP_PRESETS.map((p) => [p.id, p.draft]));
    expect(byId.size).toBe(FEE_GROUP_PRESETS.length);
    for (const model of MODEL_PRESETS) {
      expect(FEE_GROUP_PRESETS.some((p) => p.id === model.id || p.id.startsWith(model.id + ":")), model.id).toBe(true);
    }
    expect(byId.get("gpt-5.6-sol:≤272k · ≤2026-11-30")).toMatchObject({ inputPrice: 4, cacheInputPrice: 0.4, outputPrice: 20 });
    expect(byId.get("claude-opus-5-5")?.cacheInputPrice).toBe(0.2);
    expect(byId.get("qwen4-max")?.cacheInputPrice).toBe(0.075);
    expect(byId.get("gemini-4-carbon:≥2026-12-01")?.inputPrice).toBe(4);
    expect(byId.get("gemini-nano-banana-2.1")).toMatchObject({ outputPrice: 7.5, imageTokenPrices: { output: 30 } });
    expect(byId.get("gemini-nano-banana-3")).toMatchObject({ inputPrice: 1.5, outputPrice: 7.5, imageTokenPrices: { output: 30 } });
  });
});
