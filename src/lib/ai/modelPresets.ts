import type { ReasoningEffort } from "./reasoning";
import type { canonicalModelId } from "./capability/modelId";
import { currentModelRegistry, type CompiledModelPreset } from "./modelCatalog";

export type ModelPreset = CompiledModelPreset;

/** Built-in first-party model specifications (kept 1:1 with `FEE_GROUP_PRESETS`). */
export const MODEL_PRESETS: readonly ModelPreset[] = currentModelRegistry().builtinPresets;

/** Merged model presets (built-in + user overrides + user additions). */
export function getModelPresets(): readonly ModelPreset[] {
  return currentModelRegistry().presets;
}

export function findModelPreset(modelId: string, relay?: Parameters<typeof canonicalModelId>[1]): ModelPreset | undefined {
  return currentModelRegistry().findPreset(modelId, relay);
}

/** The native Gemini image endpoint accepts a subset of the conversational effort enum. */
export function geminiImageThinkingLevel(modelId: string, effort: ReasoningEffort | undefined): string | undefined {
  const preset = findModelPreset(modelId);
  return preset?.vendor === "Google" ? preset.imageThinking?.find((level) => level === effort)?.toUpperCase() : undefined;
}

export function gptImageComplexity(modelId: string, effort: ReasoningEffort | undefined): string | undefined {
  const preset = findModelPreset(modelId);
  return preset?.vendor === "OpenAI" ? preset.imageThinking?.find((level) => level === effort) : undefined;
}
