import type { Provider } from "../../../lib/ai/configDb";
import type { ThinkingCategory } from "../../../lib/ai/reasoning";
import { resolvedImageCaps } from "../../../lib/ai/imageFamily";
import { formatTokenLimit } from "./tokenLimit";
import { validRetrievalPath, type RetrievalConfig } from "../../../lib/ai/retrievalConfig";
import { type ProtocolFamily, type TextVerbosity } from "../../../lib/ai/types";
import { isOnOffCategory, type ReasoningEffort, type ThinkingCategoryId } from "../../../lib/ai/reasoning";
import { type ServerToolId } from "../../../lib/ai/serverTools";
import { type RelayUpstreamChoice } from "../../../lib/ai/relayUpstream";
import { activeFamily, routeProvider, type RouteProfile } from "../../../lib/ai/routes";
import { type StructuredOutputMode } from "../../../lib/ai/jsonMode";
import {
  canSeeImages,
  ASR_FORMATS,
  type Model,
  type ModelType,
  type TranslateFormat,
  type AsrFormat,
} from "../../../lib/ai/configDb";
import { clampVideoFps } from "../../../lib/ai/videoInput";
import { validateImageOutputConfig } from "../../../lib/ai/imageDialects";
import { draftFromCaps, imageCapsToSave, type ImageCapsDraft } from "./imageCapsDraft";
import { routesForDrawerSave } from "./modelDrawerCalibration";

/**
 * 抽屉打开时计费组下拉的初值；空串 ＝ 未绑定。
 *
 * 渠道默认组**只给新建的模型**预填。已有的模型读它自己的绑定，空就是空：
 * 它可能是作者故意不绑的，也可能是组被删了（删组把引用置空）。编辑时拿渠道
 * 默认去填，价格段对未绑定的行又是收起的，改个名字一保存就悄悄绑上、开始
 * 计费——「删组 = 从此不按这份价计」也跟着失效
 * （docs/feature/billing/01-fee-groups.md → 渠道默认组只预填新模型）。
 */
export function initialFeeGroupId(existing: Pick<Model, "feeGroupId"> | undefined, channelDefault: string | undefined): string {
  if (existing) return existing.feeGroupId ?? "";
  return channelDefault ?? "";
}

interface ModelSaveInput {
  identity: {
    form: ModelForm;
    providerId: string;
    provider: Provider | undefined;
    existing: Model | undefined;
    channel: Provider | undefined;
  };
  limits: {
    parsedCtx: number;
    parsedOut: number;
    temperature: number | undefined;
    probed: { at?: number; ctx?: number; out?: number; };
    formCategory: ThinkingCategory | undefined;
    thinkingBudget: number | undefined;
  };
  media: {
    imageDraft: ImageCapsDraft;
  };
  search: {
    retrieval: RetrievalConfig;
  };
  features: {
    declaredServerTools: ServerToolId[] | undefined;
    pdfInput: boolean;
    vlHiResWire: boolean;
    vlHighResolution: boolean;
    videoInput: boolean;
    videoFpsText: string;
    translateWire: boolean;
    structuredOutput: StructuredOutputMode | undefined;
    verbosityWire: boolean;
  };
  routing: {
    route: ProtocolFamily | undefined;
    channelRoutes: ProtocolFamily[];
    parked: Partial<Record<ProtocolFamily, RouteProfile>>;
    relayUpstream: RelayUpstreamChoice | undefined;
  };
}

export function toModelSave({
  identity: { form, providerId, provider, existing, channel },
  limits: { parsedCtx, parsedOut, temperature, probed, formCategory, thinkingBudget },
  media: { imageDraft },
  search: { retrieval },
  features: { declaredServerTools, pdfInput, vlHiResWire, vlHighResolution, videoInput,
    videoFpsText, translateWire, structuredOutput, verbosityWire },
  routing: { route, channelRoutes, parked, relayUpstream },
}: ModelSaveInput) {
  const isImageModel = form.type === "image";
  const isAsrModel = form.type === "asr";
  const isRetrievalModel = form.type === "embedding" || form.type === "rerank";
  const isComfy = isImageModel && form.capsRoute === "comfyui";
  const { comfyWorkflow } = imageDraft;
  if (isRetrievalModel && !validRetrievalPath(retrieval.path)) return { error: "semantic.invalidPath" as const };
  const contextSize = parsedCtx > 0 ? parsedCtx : undefined;
  const maxOutput = parsedOut > 0 ? parsedOut : undefined;
  // A comfyui model without its workflow cannot generate anything — refuse
  // here with the fix named, rather than at the first run with less context.
  if (isComfy && !comfyWorkflow) {
    return { error: "aiConfig.models.comfyMissing" as const };
  }
  const parsedPerImage = parseFloat(form.pricePerImage);
  const parsedPerSecond = Number(form.pricePerSecond) || 0;
  const pricePerImage = isImageModel && parsedPerImage > 0 ? parsedPerImage : undefined;
  // Image-only settings. Cleared for other types so a model that used to be
  // an image model doesn't keep billing per image after being switched.
  // `standard` is the route this drawer saves as `activeRoute` — the one
  // the client will draw on; the stored row's own is for `maxRefs`.
  const caps = isImageModel
    ? imageCapsToSave(imageDraft, provider?.apiStandard, existing && {
        caps: existing.caps,
        standard: channel ? routeProvider(channel, activeFamily(existing, channel))?.apiStandard : undefined,
      })
    : undefined;
  const outputError = caps && validateImageOutputConfig(resolvedImageCaps(form.modelId, caps)!);
  if (outputError) return { error: `imageOutput.errors.${outputError}` as const };
  const shared = {
    retrieval: isRetrievalModel ? retrieval : undefined,
    providerId,
    modelId: form.modelId.trim(),
    name: form.name.trim() || form.modelId.trim(),
    type: form.type,
    feeGroupId: form.feeGroupId || undefined,
    // 旧的价格列不再被任何算钱的路径读（`lib/ai/configDb.feeOf`），
    // 只作为「这行搬过了」之前的原始值留在库里；保存时原样带过去。
    priceIn: parseFloat(form.priceIn) || 0,
    priceCachedIn: parseFloat(form.priceCachedIn) || 0,
    priceOut: parseFloat(form.priceOut) || 0,
    prefix: form.prefix.trim() || undefined,
    contextSize,
    maxOutput,
    temperature,
    probedAt: probed.at,
    probedContextSize: probed.ctx,
    probedMaxOutput: probed.out,
    // "default" is stored as absent — one representation for "send
    // nothing", so a row never distinguishes never-set from set-to-default.
    // A non-on/off budget category (Claude extended) has no effort dial and
    // ignores the value on the wire, so a stale effort left behind by a
    // migrated model is cleared rather than persisted.
    reasoningEffort:
      form.reasoningEffort === "default"
      || (formCategory?.shape === "budget" && !isOnOffCategory(formCategory))
        ? undefined
        : form.reasoningEffort,
    thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
    // Only meaningful for a budget-shape category; parsed, positive, else absent.
    thinkingBudget,
    // The grant, whole — not cut to the wire (see declaredServerTools):
    // what this wire can't say is shown as 不发送 rather than dropped, and
    // the adapters cut it per request. Empty stores as absent.
    serverTools: declaredServerTools,
    // A declaration of the model's, kept whatever route it is on now —
    // a switch to ④ and back must not make the author declare it again
    // (plan §3). Whether it is usable is asked per route (`readsPdf`).
    // Only on a model type that converses; false stores as absent.
    pdfInput: !isImageModel && !isAsrModel && !isRetrievalModel && pdfInput ? true : undefined,
    // Same clearing rule: only where the switch is shown.
    vlHighResolution: vlHiResWire && vlHighResolution ? true : undefined,
    // A model declaration like the PDF one: kept across routes, and
    // honoured only where `canReadVideo` says (a seeing model on a Chat
    // Completions wire whose platform takes the part). The fps goes with
    // the switch (off = nothing kept).
    videoInput: canSeeImages(form) && videoInput ? true : undefined,
    videoFps: canSeeImages(form) && videoInput ? clampVideoFps(videoFpsText) : undefined,
    // Cleared on the same rule, and the stakes are higher here than for the
    // two above: this one *removes* the model from every other picker, so a
    // declaration left behind on a model the author moved to another
    // protocol would hide it from the app with nothing on screen to say why.
    // And only on a Text row (设计稿 05c 屏 2d ④): Sakura is a text model,
    // and a multimodal / vision row declared translate-only would silently
    // leave the vision subagent's candidates too.
    translateFormat:
      translateWire && form.translateFormat
        ? form.translateFormat
        : undefined,
    // "auto" stores as absent, like the category. An image model has no
    // structured tasks, so nothing is kept there either.
    structuredOutput: isImageModel ? undefined : structuredOutput,
    // Cleared off the Responses family, where no wire has the field.
    textVerbosity: verbosityWire && !isImageModel && form.textVerbosity !== "auto"
      ? form.textVerbosity
      : undefined,
    // Travels with the type and only with it: the type already says, on the
    // row's badge, that this model left the chat pickers, so unlike the
    // translate declaration there is nothing hidden to guard against.
    asrFormat: isAsrModel ? form.asrFormat || ASR_FORMATS[0] : undefined,
    pricePerSecond: isAsrModel && parsedPerSecond > 0 ? parsedPerSecond : undefined,
    pricePerImage,
    caps,
    // The route (plan §2.2). A model that never picked one keeps following
    // the channel's primary route while it still takes it.
    activeRoute: !existing?.activeRoute && route === channelRoutes[0] ? undefined : route,
    routes: routesForDrawerSave(channelRoutes, route, parked),
    // Kept off a relay too: the choice is the author's, and a platform
    // moved back to a relay should find it (it is only read there).
    relayUpstream,
  };
  return { shared };
}

interface InitialModelFormProps {
  existing: Model | undefined;
  comfySeed: boolean;
  comfyName: string;
  stored: ReturnType<typeof draftFromCaps>;
  defaultFeeGroupId: string | undefined;
}

export function initialModelForm({
  existing, comfySeed, comfyName, stored, defaultFeeGroupId,
}: InitialModelFormProps) {
  return {
    // ComfyUI takes no model id on the wire (it takes a whole node graph), but
    // the column is required and the save button gates on it — so seed it
    // rather than making the author invent a value that is never sent.
    modelId: existing?.modelId ?? (comfySeed ? "comfyui" : ""),
    name: existing?.name ?? (comfySeed ? comfyName : ""),
    type: existing?.type ?? ((comfySeed ? "image" : "text") as ModelType),
    priceIn: existing?.priceIn ? String(existing.priceIn) : "",
    priceCachedIn: existing?.priceCachedIn ? String(existing.priceCachedIn) : "",
    priceOut: existing?.priceOut ? String(existing.priceOut) : "",
    prefix: existing?.prefix ?? "",
    contextSize: existing?.contextSize ? formatTokenLimit(existing.contextSize) : "",
    maxOutput: existing?.maxOutput ? formatTokenLimit(existing.maxOutput) : "",
    // Not `existing.temperature ? …` — a stored 0 is a real setting and must
    // not render as the empty field that means "send nothing".
    temperature: existing?.temperature !== undefined ? String(existing.temperature) : "",
    pricePerImage: existing?.pricePerImage ? String(existing.pricePerImage) : "",
    capsSizes: stored.sizes.join(", "),
    capsRoute: stored.route || (comfySeed ? "comfyui" : ""),
    // "" = generic (the free-form sizes list); otherwise a declared dialect.
    capsDialect: stored.dialect,
    imageOutput: { overrides: stored.overrides, defaults: stored.defaults },
    reasoningEffort: existing?.reasoningEffort ?? ("default" as ReasoningEffort),
    // "auto" ↔ stored undefined.
    thinkingCategory: (existing?.thinkingCategory ?? "auto") as ThinkingCategoryId | "auto",
    thinkingBudget: existing?.thinkingBudget != null ? String(existing.thinkingBudget) : "",
    // 同样的 "" ↔ undefined 对应关系：空 = 一个普通模型。
    translateFormat: (existing?.translateFormat ?? "") as TranslateFormat | "",
    // Same "" ↔ undefined rule. A transcription model is billed per second of
    // audio, so it carries its own price cell and the token prices mean nothing.
    asrFormat: (existing?.asrFormat ?? "") as AsrFormat | "",
    pricePerSecond: existing?.pricePerSecond !== undefined ? String(existing.pricePerSecond) : "",
    /** 绑定的计费组 id；空串 ＝ 未绑定（一分不收，量照记）。 */
    feeGroupId: initialFeeGroupId(existing, defaultFeeGroupId),
    // "auto" ↔ stored undefined, like the category (lib/ai/jsonMode.ts).
    structuredOutput: (existing?.structuredOutput ?? "auto") as StructuredOutputMode | "auto",
    // "auto" ↔ stored undefined: nothing sent (Responses family only).
    textVerbosity: (existing?.textVerbosity ?? "auto") as TextVerbosity | "auto",
  };
}

export type ModelForm = ReturnType<typeof initialModelForm>;
