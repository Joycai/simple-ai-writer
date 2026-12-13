import { platformModelCalibration, thinkingCategoryOf } from "../../../lib/ai/capabilities";
import type { ModelType, Provider } from "../../../lib/ai/configDb";
import { findModelPreset, type ModelPreset } from "../../../lib/ai/modelPresets";
import { providerWire } from "../../../lib/ai/platforms";
import { effortForCategory, type ReasoningEffort, type ThinkingCategoryId } from "../../../lib/ai/reasoning";
import { routeProvider, type RouteProfile } from "../../../lib/ai/routes";
import { familyOf, type ProtocolFamily } from "../../../lib/ai/types";
import { formatTokenLimit } from "./tokenLimit";
import { effortForNewId } from "./valueNotes";

type RelayLookup = Parameters<typeof findModelPreset>[1];
type ParkedRoutes = Partial<Record<ProtocolFamily, RouteProfile>>;
export type RouteEdits = Partial<Record<ProtocolFamily, { maxOutput?: boolean; thinkingCategory?: boolean }>>;

export interface CalibrationFields {
  type: ModelType;
  contextSize: string;
  maxOutput: string;
  thinkingCategory: ThinkingCategoryId | "auto";
  reasoningEffort: ReasoningEffort;
  thinkingBudget: string;
}

export interface ModelCalibration {
  id?: string;
  family?: ProtocolFamily;
  type?: ModelType;
  pdf?: boolean;
  contextSize?: string;
  maxOutput?: string;
  thinkingCategory?: ThinkingCategoryId;
}

/** Family-specific measured media defaults override platform-wide defaults. */
export function modelMediaCalibration(...[platform, modelId, family]: Parameters<typeof platformModelCalibration>) {
  const cal = { ...platformModelCalibration(platform, modelId), ...platformModelCalibration(platform, modelId, family) };
  return { type: cal.type, pdfInput: cal.pdfInput };
}

function resolvedThinking(modelId: string, provider: Provider, canonicalModelId?: string) {
  return thinkingCategoryOf({ modelId: modelId.trim() }, {
    standard: provider.apiStandard, platform: providerWire(provider).platform, canonicalModelId,
  }).value;
}

// A first-party preset declares thinking only on that vendor's own protocols.
// Qwen is the exception: its native categories can resolve on compatible wires.
const PRESET_THINKING_FAMILIES: Record<Exclude<ModelPreset["vendor"], "Alibaba Cloud">, readonly ProtocolFamily[]> = {
  OpenAI: ["openai", "responses"],
  Anthropic: ["anthropic"],
  Google: ["gemini", "gemini_interactions"],
};

function presetCategory(preset: ModelPreset | undefined, provider: Provider): ThinkingCategoryId | undefined {
  if (!preset || (preset.vendor === "OpenAI" && preset.type === "image")) return undefined;
  if (preset.vendor === "Alibaba Cloud") {
    const { id } = resolvedThinking(preset.id, provider);
    return id.startsWith("qwen") ? id : undefined;
  }
  if (!PRESET_THINKING_FAMILIES[preset.vendor].includes(familyOf(provider.apiStandard))) return undefined;
  return preset.vendor === "Anthropic" ? "claude-adaptive" : resolvedThinking(preset.id, provider).id;
}

export function selectDrawerPreset(selection: string, currentId: string, relay?: RelayLookup) {
  const preset = findModelPreset(selection, relay);
  if (!preset) return undefined;
  const previous = findModelPreset(currentId, relay);
  return {
    modelId: previous === preset ? currentId : preset.id,
    nameFor: (name: string) => !name || name === previous?.name ? preset.name ?? "" : name,
  };
}

export function planModelCalibration({ modelId, provider, previous, relay, existing, comfySeed, manual = false }: {
  modelId: string;
  provider: Provider;
  previous: ModelCalibration;
  relay?: RelayLookup;
  existing?: boolean;
  comfySeed?: boolean;
  manual?: boolean;
}) {
  const id = modelId.trim().toLowerCase();
  const family = familyOf(provider.apiStandard);
  const idChanged = id !== previous.id;
  if (!manual && !idChanged && (existing || family === previous.family)) return undefined;
  const routeChanged = previous.family !== undefined && family !== previous.family;
  const prefill = !existing && !comfySeed;
  const preset = prefill ? findModelPreset(modelId, relay) : undefined;
  const previousPreset = prefill ? findModelPreset(previous.id ?? "", relay) : undefined;
  const resolvedCategory = resolvedThinking(modelId, provider, preset?.id);
  const media = prefill ? modelMediaCalibration(providerWire(provider).platform, modelId, family) : undefined;
  const next: ModelCalibration = prefill ? {
    id, family,
    type: media?.type ?? preset?.type,
    pdf: media?.pdfInput,
    contextSize: preset?.contextSize ? formatTokenLimit(preset.contextSize) : undefined,
    maxOutput: preset?.maxOutput ? formatTokenLimit(preset.maxOutput) : undefined,
    thinkingCategory: presetCategory(preset, provider),
  } : { id };
  return { family, idChanged, routeChanged, prefill, preset, previousPreset, previous, next, resolvedCategory, manual };
}

type CalibrationPlan = NonNullable<ReturnType<typeof planModelCalibration>>;

function calibrationOwns<T>(manual: boolean, value: T, empty: T, previous: T | undefined, edited?: boolean): boolean {
  return manual || (!edited && (value === empty || value === previous));
}

export function calibrateForm<T extends CalibrationFields>(
  form: T, plan: CalibrationPlan, edits: Partial<Record<keyof CalibrationFields, boolean>>,
): T {
  const { idChanged, prefill, routeChanged, previous, next, resolvedCategory, manual } = plan;
  const effort = idChanged ? effortForNewId(form.thinkingCategory, form.reasoningEffort, resolvedCategory) : form.reasoningEffort;
  if (!prefill) return idChanged ? { ...form, reasoningEffort: effort } : form;
  const useCategory = !routeChanged && calibrationOwns(manual, form.thinkingCategory, "auto", previous.thinkingCategory, edits.thinkingCategory);
  const thinkingCategory = useCategory ? next.thinkingCategory ?? "auto" : form.thinkingCategory;
  return {
    ...form,
    type: calibrationOwns(manual, form.type, "text", previous.type, edits.type) ? next.type ?? "text" : form.type,
    contextSize: calibrationOwns(manual, form.contextSize, "", previous.contextSize, edits.contextSize) ? next.contextSize ?? "" : form.contextSize,
    maxOutput: !routeChanged && calibrationOwns(manual, form.maxOutput, "", previous.maxOutput, edits.maxOutput) ? next.maxOutput ?? "" : form.maxOutput,
    thinkingCategory,
    reasoningEffort: manual ? "default" : useCategory && thinkingCategory !== form.thinkingCategory
      ? effortForCategory(resolvedCategory, effort)
      : effort,
    thinkingBudget: manual ? "" : form.thinkingBudget,
  };
}

export function calibratePdfInput(pdfInput: boolean, { previous, next, prefill, manual }: CalibrationPlan, edited?: boolean): boolean {
  return prefill && calibrationOwns(manual, pdfInput, false, previous.pdf, edited) ? !!next.pdf : pdfInput;
}

export function calibrateParkedRoutes(
  parked: ParkedRoutes, channel: Provider, modelId: string, plan: CalibrationPlan, edits: RouteEdits,
): ParkedRoutes {
  const { preset, previousPreset, prefill } = plan;
  const next = { ...parked };
  for (const [family, profile] of Object.entries(parked) as [ProtocolFamily, RouteProfile][]) {
    const provider = routeProvider(channel, family);
    if (!provider) continue;
    const patch: RouteProfile = {};
    if (profile.reasoningEffort) {
      patch.reasoningEffort = effortForNewId(profile.thinkingCategory, profile.reasoningEffort, resolvedThinking(modelId, provider, preset?.id));
    }
    if (prefill) {
      if (!edits[family]?.maxOutput && profile.maxOutput === previousPreset?.maxOutput) patch.maxOutput = preset?.maxOutput;
      if (!edits[family]?.thinkingCategory && profile.thinkingCategory === presetCategory(previousPreset, provider)) {
        patch.thinkingCategory = presetCategory(preset, provider);
      }
    }
    next[family] = { ...profile, ...patch };
  }
  return next;
}

export function profileForDrawerRoute(parked: ParkedRoutes, provider: Provider, preset?: ModelPreset): RouteProfile {
  return parked[familyOf(provider.apiStandard)] ?? {
    maxOutput: preset?.maxOutput,
    thinkingCategory: presetCategory(preset, provider),
  };
}

export function parkDrawerRoute(parked: ParkedRoutes, current: ProtocolFamily, next: ProtocolFamily, profile: RouteProfile): ParkedRoutes {
  const result = { ...parked, [current]: profile };
  delete result[next];
  return result;
}

export function routeFormFields(profile: RouteProfile) {
  return {
    maxOutput: profile.maxOutput ? formatTokenLimit(profile.maxOutput) : "",
    temperature: profile.temperature !== undefined ? String(profile.temperature) : "",
    reasoningEffort: profile.reasoningEffort ?? "default" as const,
    thinkingCategory: profile.thinkingCategory ?? "auto" as const,
    thinkingBudget: profile.thinkingBudget != null ? String(profile.thinkingBudget) : "",
    structuredOutput: profile.structuredOutput ?? "auto" as const,
    textVerbosity: profile.textVerbosity ?? "auto" as const,
  };
}

/** Only profiles still offered by the channel are saved alongside the active columns. */
export function routesForDrawerSave(offered: readonly ProtocolFamily[], current: ProtocolFamily | undefined, parked: ParkedRoutes): ParkedRoutes | undefined {
  const out: ParkedRoutes = {};
  for (const family of offered) if (family !== current && parked[family]) out[family] = parked[family];
  return Object.keys(out).length ? out : undefined;
}
