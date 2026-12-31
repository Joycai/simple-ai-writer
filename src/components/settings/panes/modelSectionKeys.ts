import { type Model } from "../../../lib/ai/configDb";
import { type ModelForm } from "./modelDrawerSave";

export type SectionKey = "price" | "limits" | "think" | "upstream" | "caps" | "samp" | "image" | "asr";
export const SECTION_KEYS: SectionKey[] = ["price", "limits", "think", "upstream", "caps", "samp", "image", "asr"];

/** Every field with a 「为什么」, for the 全部说明 toggle. */
export const WHY_KEYS = [
  "mid", "type", "price", "ctx", "maxOut", "cat", "effort", "budget", "tools", "extract", "imgText", "imgImage", "code", "pdf", "vlHiRes", "video", "videoFps", "so", "temp", "verb",
  "dialect", "route", "edit", "async", "comfy",
] as const;
export type WhyKey = (typeof WHY_KEYS)[number];

/**
 * Which sections a stored row opens with. Computed from the *row*, once, and
 * never from the live form — see rule 1 in the file header.
 */
export function initialOpen(existing: Model | undefined, add: boolean, hasUpstream: boolean): Record<SectionKey, boolean> {
  const m = existing;
  const caps = m?.caps;
  return {
    price: add || !!m?.feeGroupId,
    limits: !!(m?.contextSize || m?.maxOutput),
    think: !!(m?.thinkingCategory || (m?.reasoningEffort && m.reasoningEffort !== "default") || m?.thinkingBudget),
    // Open when the model has an upstream — its own choice, the channel's
    // table or a product name in the id — since it decides the caps below.
    upstream: hasUpstream,
    caps: !!(m?.serverTools?.length || m?.pdfInput || m?.vlHighResolution || m?.videoInput || m?.translateFormat || m?.asrFormat || m?.structuredOutput),
    samp: !!(m && (m.temperature !== undefined || m.prefix?.trim() || m.textVerbosity)),
    image: !!(caps && (caps.route || caps.dialect || caps.edit || caps.sizes?.length || caps.asyncTask || caps.comfy)),
    asr: m?.type === "asr",
  };
}
export interface ModelSectionControls {
  form: ModelForm;
  setForm: React.Dispatch<React.SetStateAction<ModelForm>>;
  open: Record<SectionKey, boolean>;
  toggleSection: (k: SectionKey) => void;
  whyProps: (k: WhyKey, text: string) => { why: string; whyOpen: boolean; onWhy: () => void };
  inputCls: (unset: boolean, extra?: string) => string;
  routeScope: string | undefined;
}
