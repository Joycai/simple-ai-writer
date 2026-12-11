import { ImageTaskRecovery } from "./ImageTaskRecovery";
import { Combobox } from "../../common/Combobox";
import { inferImageFamily, resolvedImageCaps } from "../../../lib/ai/imageFamily";
/**
 * The model editor — 设计稿 05c · 模型编辑.
 *
 * One drawer serves three authors: the one on an official endpoint who fills an
 * id and a name and leaves; the one on a relay or a local server, for whom this
 * drawer exists (the endpoint tells the app nothing — capabilities, limits and
 * thinking parameters are what *they* know they bought); and the one configuring
 * an image model, whose form is a different one. Three rules reconcile them:
 *
 *   1. **Sections fold by "has a value"**, decided once when the drawer opens
 *      (a section the author is typing in must not snap shut when they clear a
 *      field). Identity never folds; 计费 also opens for a new model.
 *   2. **Dashed = nothing sent.** The invariant every relay depends on is that
 *      an unset field sends nothing, so "unset" has to look different from
 *      "set to 0": an empty input, a selected 自动 / 跟随默认 chip, an off
 *      toggle and a folded empty section all wear a dashed edge.
 *   3. **The hint stays one line; 「为什么」 unfolds the full text.** The full
 *      texts are the only documentation the relay author has, so none of them
 *      went away — they just stopped being the default height of the drawer.
 *
 * The 「将发送」 line above the buttons is built by `lib/ai/modelSummary` from
 * the adapters' own body functions, so it cannot drift from the request.
 */
import { TokenLimitControl } from "./TokenLimitControl";
import { parseTokenLimit, formatTokenLimit } from "./tokenLimit";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { semanticPrefs } from "../../../lib/context/semanticPrefs";
import { retrievalModelWarning } from "./retrievalModelWarning";
import { retrievalUrl } from "../../../lib/ai/retrieval";
import { RETRIEVAL_PATHS, isRerankFormat, validRetrievalPath, type RetrievalConfig } from "../../../lib/ai/retrievalConfig";
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { learnedVersion, subscribeLearned } from "../../../lib/ai/capability/learned";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useAiStore } from "../../../stores/aiStore";
import { findModelPreset, MODEL_PRESETS, type ModelPreset } from "../../../lib/ai/modelPresets";
import { feeSummary } from "../../../lib/ai/feeGroupLabel";
import { feeGroupOptions } from "../../../lib/ai/feeGroupList";
import { costReportingPlatform, reportsCostFor } from "../../../lib/ai/reportedCost";
import { useFeeLabelWords } from "./feeWords";
import { familyOf, TEXT_VERBOSITIES, type ImageRoute, type ProtocolFamily, type TextVerbosity } from "../../../lib/ai/types";
import { distributionAllows } from "../../../lib/distribution";
import { isComfyUiEnabled } from "../../../lib/comfy/flag";
import {
  analyzeComfyWorkflow, parseComfyWorkflow, type ComfyParseError,
} from "../../../lib/comfy/workflow";
import { readFile } from "../../../lib/fs/fileio";
import {
  categoriesForFamily, effortForCategory, effortForDisplay, effortMenuForDisplay, isOnOffCategory, onEffort,
  thinkingIsOn, THINKING_CATEGORIES,
  type ReasoningEffort, type ThinkingCategoryId,
} from "../../../lib/ai/reasoning";
import {
  effectiveServerTools, normalizeServerTools, SERVER_TOOL_IDS, type ServerToolId,
} from "../../../lib/ai/serverTools";
import { providerWire, usesVertexExpress, usesVertexServiceAccount } from "../../../lib/ai/platforms";
import { isNanoBanana3 } from "../../../lib/ai/vertexExpress";
import { vertexDeployment } from "../../../lib/ai/vertexServiceAccount";
import {
  canonicalModelId, capabilityVerdict, effortMenuOnWire, hasAnyServerTool, hasCapability, platformModelCalibration,
  temperatureReaches as temperatureReachesWire, thinkingCategoryOf, type CapabilityId, type Source,
} from "../../../lib/ai/capabilities";
import {
  capabilityModelOf, isRelayPlatform, resolveRelayUpstream, type RelayUpstreamChoice,
} from "../../../lib/ai/relayUpstream";
import {
  activeFamily, channelEndpoints, ROUTE_LONG, ROUTE_SHORT, routeProfileOf, routeProvider,
  type RouteProfile,
} from "../../../lib/ai/routes";
import {
  jsonModeCeiling, knownJsonSchemaModel, STRUCTURED_OUTPUT_MODES, structuredOutputModesFor, type StructuredOutputMode,
} from "../../../lib/ai/jsonMode";
import { isMeasured, valueFacts, wireSummary, type WireItem } from "../../../lib/ai/modelSummary";
import { categoryNote, contextNote, effortForNewId, maxOutputNote, sourceName } from "./valueNotes";
import { declNotSentNote } from "./declNotes";
import {
  canSeeImages, defaultImageCaps, MAX_CONTEXT_SIZE, MAX_OUTPUT_SIZE, MAX_TEMPERATURE, MODEL_TYPES,
  TRANSLATE_FORMATS, ASR_FORMATS,
  type Model, type ModelType, type TranslateFormat, type AsrFormat,
} from "../../../lib/ai/configDb";
import { clampVideoFps, MAX_VIDEO_FPS, MIN_VIDEO_FPS } from "../../../lib/ai/videoInput";
import { ASR_DEFAULT_MODEL_ID, asrIdMismatch } from "../../../lib/asr/formats";
import { validateImageOutputConfig, type ImageDialect } from "../../../lib/ai/imageDialects";
import { ModelProbePanel } from "../ModelProbePanel";
import { ChipDivider, DashChip, Field, Fold, Hint, Note, Section, Subhead, ToggleField } from "./ModelDrawerBits";
import { Select } from "../../common/Select";
import { ImageOutputFields } from "./ImageOutputFields";
import styles from "../settingsCommon.module.css";
import hub from "./ProvidersModels.module.css";
import s from "./ModelDrawer.module.css";
import r from "./Routes.module.css";
import { CapabilityMatrix } from "./CapabilityMatrix";
import { ValueFactMatrix } from "./ValueFactMatrix";
import { UpstreamSection } from "./UpstreamFields";
import {
  draftFromCaps, draftRoute, imageCapsToSave, routeSeed, showsAsyncToggle, type ImageCapsDraft,
} from "./imageCapsDraft";

/** i18n key per workflow-import parse failure (lib/comfy/workflow.ts). */
const COMFY_ERR_KEYS: Record<ComfyParseError, string> = {
  "not-json": "aiConfig.models.comfyErrNotJson",
  "ui-format": "aiConfig.models.comfyErrUiFormat",
  "empty": "aiConfig.models.comfyErrEmpty",
  "not-api-format": "aiConfig.models.comfyErrNotApi",
};

type SectionKey = "price" | "limits" | "think" | "upstream" | "caps" | "samp" | "image" | "asr";
const SECTION_KEYS: SectionKey[] = ["price", "limits", "think", "upstream", "caps", "samp", "image", "asr"];

/** Every field with a 「为什么」, for the 全部说明 toggle. */
const WHY_KEYS = [
  "mid", "type", "price", "ctx", "maxOut", "cat", "effort", "budget", "tools", "extract", "imgText", "imgImage", "code", "pdf", "vlHiRes", "video", "videoFps", "so", "temp", "verb",
  "dialect", "route", "edit", "async", "comfy",
] as const;
type WhyKey = (typeof WHY_KEYS)[number];

/** A matrix row's name — the same words as the control it stands for. */
const MATRIX_ROW_KEY: Partial<Record<CapabilityId, string>> = {
  pdfInput: "aiConfig.models.pdfInputLabel",
  vlHighResolution: "aiConfig.models.vlHiResLabel",
  videoInput: "aiConfig.models.videoInputLabel",
  videoFps: "aiConfig.models.videoFpsLabel",
  structuredOutput: "aiConfig.models.soLabel",
  jsonSchema: "aiConfig.models.soJsonSchema",
  textVerbosity: "aiConfig.models.verbosityLabel",
};

/**
 * A server tool's hint where the wire changes what it says — the spelling, the
 * conditions, the billing. Per family, looked up rather than branched on: the
 * tool is the same permission on every route, only its sentence differs.
 */
const SEARCH_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.serverToolsHintOpenai",
  responses: "aiConfig.models.serverToolsHintResponses",
  gemini: "aiConfig.models.serverToolsHintGemini",
  gemini_interactions: "aiConfig.models.serverToolsHintGeminiInteractions",
  anthropic: "aiConfig.models.serverToolsHint",
  // The same `enable_search`, inside the native `parameters`.
  dashscope: "aiConfig.models.serverToolsHintDashscope",
};
const EXTRACT_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.serverToolsHintExtractor",
  responses: "aiConfig.models.serverToolsHintExtractor",
  gemini: "aiConfig.models.serverToolsHintExtractorGemini",
  gemini_interactions: "aiConfig.models.serverToolsHintExtractorGeminiInteractions",
  anthropic: "aiConfig.models.serverToolsHintExtractor",
  dashscope: "aiConfig.models.serverToolsHintExtractor",
};
const CODE_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.serverToolsHintCodeInterpreter",
  responses: "aiConfig.models.serverToolsHintCodeInterpreterResponses",
  gemini: "aiConfig.models.serverToolsHintCodeInterpreterGemini",
  gemini_interactions: "aiConfig.models.serverToolsHintCodeInterpreterGeminiInteractions",
  anthropic: "aiConfig.models.serverToolsHintCodeInterpreter",
  dashscope: "aiConfig.models.serverToolsHintCodeInterpreter",
};
const SO_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.briefSoOpenai",
  responses: "aiConfig.models.briefSoOpenai",
  dashscope: "aiConfig.models.briefSoOpenai",
  anthropic: "aiConfig.models.briefSoAnthropic",
  gemini: "aiConfig.models.briefSoGemini",
  gemini_interactions: "aiConfig.models.briefSoGeminiInteractions",
};

const SO_LABEL_KEY: Record<StructuredOutputMode, string> = {
  off: "aiConfig.models.soOff",
  json_object: "aiConfig.models.soJsonObject",
  json_schema: "aiConfig.models.soJsonSchema",
};

const DIALECT_LABEL_KEY: Record<string, string> = {
  "": "aiConfig.models.capsDialectGeneric",
  "generic": "aiConfig.models.capsDialectGeneric",
  "nanobanana-3": "aiConfig.models.capsDialectNanobanana3",
  "nanobanana-2": "aiConfig.models.capsDialectNanobanana2",
  "nanobanana": "aiConfig.models.capsDialectNanobanana",
  "gpt-image-2": "aiConfig.models.capsDialectGptImage2",
  "gpt-image-2.5": "imageOutput.gpt25",
  "grok-imagine": "imageOutput.grok",
  "wan2.7": "aiConfig.models.capsDialectWan27",
  "qwen-image": "aiConfig.models.capsDialectQwenImage",
  "seedream-5-pro": "aiConfig.models.capsDialectSeedream5Pro",
  "seedream-5-lite": "aiConfig.models.capsDialectSeedream5Lite",
  "seedream-4": "aiConfig.models.capsDialectSeedream4",
};
const ROUTE_LABEL_KEY: Record<ImageRoute | "", string> = {
  "": "aiConfig.models.capsRouteAuto",
  "images-api": "aiConfig.models.capsRouteImages",
  "chat": "aiConfig.models.capsRouteChat",
  "gemini": "aiConfig.models.capsRouteGemini",
  "dashscope": "aiConfig.models.capsRouteDashscope",
  "comfyui": "aiConfig.models.capsRouteComfyui",
  "ark": "aiConfig.models.capsRouteArk",
  responses: "aiConfig.models.capsRouteResponses",
  minimax: "aiConfig.models.capsRouteMinimax",
  midjourney: "aiConfig.models.capsRouteMidjourney",
};

const shortDate = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * Which sections a stored row opens with. Computed from the *row*, once, and
 * never from the live form — see rule 1 in the file header.
 */
function initialOpen(existing: Model | undefined, add: boolean, hasUpstream: boolean): Record<SectionKey, boolean> {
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

/** Family-specific measured media defaults override platform-wide defaults. */
export function modelMediaCalibration(...[platform, modelId, family]: Parameters<typeof platformModelCalibration>) {
  const cal = { ...platformModelCalibration(platform, modelId), ...platformModelCalibration(platform, modelId, family) };
  return { type: cal.type, pdfInput: cal.pdfInput };
}

interface Props {
  /** The group this drawer was opened from — a model cannot change hands. */
  providerId: string;
  /** null = add a new model under `providerId`. */
  modelId: string | null;
  /**
   * Seed a NEW row as a ComfyUI one — image type, comfyui route, straight to
   * the workflow import. Set by the provider drawer's hand-off; ignored when
   * editing, where the stored caps are the truth.
   */
  comfy?: boolean;
  onClose: () => void;
  projectPath: string | null;
  onConfirmationChange?: (open: boolean) => void;
}

export function ModelDrawer({ providerId, modelId, comfy, onClose, projectPath, onConfirmationChange }: Props) {
  const { t } = useTranslation();
  const { providers, models, modelGroups, feeGroups, addModel, updateModel, fetchAndImportModels } = useAiStore();
  const feeWords = useFeeLabelWords();
  // Re-render when the learned store changes — a probe run from this drawer
  // forgets what the endpoint refused, and the note and the matrix read it.
  useSyncExternalStore(subscribeLearned, learnedVersion);
  const existing = modelId ? models.find((m) => m.id === modelId) : undefined;
  /**
   * 新建时预填渠道的默认计费组（`initialFeeGroupId`；编辑时不填）。只是预填：
   * 一旦写上，它就是这个模型自己的，改渠道默认不会追着改（`Provider.defaultFeeGroupId`）。
   */
  const defaultFeeGroupId = providers.find((p) => p.id === providerId)?.defaultFeeGroupId;
  /**
   * A second, cheaper source of the same seed: the provider already has a
   * ComfyUI model. An author adding their second workflow to the same instance
   * shouldn't have to re-find the route dropdown — and this needs no new state
   * anywhere (docs/feature/comfyui-plan.md §7.4).
   */
  const comfySeed = !existing
    && (comfy || models.some((m) => m.providerId === providerId && m.caps?.route === "comfyui"));
  // The channel, and the route this drawer is editing on (设计稿 05k 屏 04).
  // Everything below that asks a protocol question reads `provider` — the
  // channel as that route sees it (lib/ai/routes) — so the thinking chips,
  // the server tools, the structured-output modes and 「将发送」 all follow a
  // route switch without knowing routes exist.
  const channel = providers.find((p) => p.id === providerId);
  const vertexExpress = usesVertexExpress(channel?.platform);
  const vertexServiceAccount = usesVertexServiceAccount(channel?.platform);
  const vertexNanoUnavailable = vertexExpress || (!!channel && vertexServiceAccount && (
    vertexDeployment(channel.baseUrl)?.location !== "global" || !routeProvider(channel, "gemini")
  ));
  const channelRoutes: ProtocolFamily[] = channel ? channelEndpoints(channel).map((e) => e.family) : [];
  const [route, setRoute] = useState<ProtocolFamily | undefined>(() =>
    channel ? (existing ? activeFamily(existing, channel) : channelRoutes[0]) : undefined);
  const provider = channel ? routeProvider(channel, route) : undefined;
  const family = provider ? familyOf(provider.apiStandard) : undefined;
  // The other routes' fields, parked while this one is being edited
  // (Model.routes). Only the routes the channel still has are offered.
  const [parked, setParked] = useState<Partial<Record<ProtocolFamily, RouteProfile>>>(() => existing?.routes ?? {});
  // The route the author clicked, shown as a diff before the switch (屏 06).
  const [pendingRoute, setPendingRoute] = useState<ProtocolFamily | null>(null);
  const multiRoute = channelRoutes.length > 1;
  // The current route's wire. Whether a control exists is asked of the
  // capability table about this wire (lib/ai/capabilities.ts) — never of the
  // family here: a family check is how DashScope's private field once reached
  // 智谱. `family` below only picks spellings and wording.
  const curWire = provider ? providerWire(provider) : undefined;
  const can = (id: CapabilityId, m?: Parameters<typeof hasCapability>[2]) => !!curWire && hasCapability(id, curWire, m);
  // The thinking-parameter categories offered for this family (each a
  // per-vendor preset with its own legal effort menu); the drawer prepends the
  // fixed 自动 · 关闭 pair itself. Null when there is no provider yet.
  const categoryChoices: ThinkingCategoryId[] | null = family
    ? categoriesForFamily(family).filter((c) => c !== "off")
    : null;

  // The stored image section, as the draft the drawer edits.
  const stored = draftFromCaps(existing?.caps);
  const [retrieval, setRetrieval] = useState<RetrievalConfig>(existing?.retrieval ?? { format: "openai-embedding", path: RETRIEVAL_PATHS["openai-embedding"] });
  const [form, setForm] = useState({
    // ComfyUI takes no model id on the wire (it takes a whole node graph), but
    // the column is required and the save button gates on it — so seed it
    // rather than making the author invent a value that is never sent.
    modelId: existing?.modelId ?? (comfySeed ? "comfyui" : ""),
    name: existing?.name ?? (comfySeed ? t("aiConfig.models.comfyDefaultName") : ""),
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
  });
  // What the probe wrote, and when — kept out of `form` because it is
  // provenance, not something the author edits. The values stay when the
  // author overwrites the field, so the badge can say what was measured.
  const [probed, setProbed] = useState<{ at?: number; ctx?: number; out?: number }>({
    at: existing?.probedAt, ctx: existing?.probedContextSize, out: existing?.probedMaxOutput,
  });
  // Out of `form` for a different reason: the price row below casts `form` to
  // Record<string, string> to index its fields, which a boolean would break.
  const [imageOptions, setImageOptions] = useState(existing?.caps?.options ?? {});
  const [capsEditOverride, setCapsEdit] = useState<boolean | undefined>(existing?.caps?.edit);
  const capsEdit = capsEditOverride ?? resolvedImageCaps(form.modelId, { dialect: form.capsDialect || undefined })?.edit ?? stored.edit;
  // dashscope route only: the async submit-and-poll flow (wan text-to-image).
  const [capsAsync, setCapsAsync] = useState(stored.asyncTask);
  // comfyui route only: the imported API-format workflow JSON, verbatim.
  const [comfyWorkflow, setComfyWorkflow] = useState(stored.comfyWorkflow);
  // Import feedback — errors only; a healthy import renders its summary from
  // the workflow itself, so the two can never disagree.
  const [comfyError, setComfyError] = useState<string | null>(null);
  // Same reason — a list is not a string. Endpoint-run tools the author grants
  // this model (lib/ai/serverTools).
  const [serverTools, setServerTools] = useState<ServerToolId[]>(existing?.serverTools ?? []);
  // The relay upstream (lib/ai/relayUpstream): the model's own choice, absent
  // = follow the channel's prefix table. Only offered on a relay platform.
  const [relayUpstream, setRelayUpstream] = useState<RelayUpstreamChoice | undefined>(existing?.relayUpstream);
  const onRelay = isRelayPlatform(curWire?.platform);
  const followedUpstream = resolveRelayUpstream(curWire?.platform, form.modelId, undefined, channel?.upstreamPrefixes);
  const resolvedUpstream = resolveRelayUpstream(curWire?.platform, form.modelId, relayUpstream, channel?.upstreamPrefixes);
  // What every capability question below carries, and 「将发送」 with it.
  const upstreamChoice: RelayUpstreamChoice = resolvedUpstream.upstream ?? "none";
  const capModel = capabilityModelOf({ modelId: form.modelId.trim(), relayUpstream: upstreamChoice });
  // What the model catalog is asked about — the id less this relay's own prefix (connOptions does the same).
  const catalogId = canonicalModelId(form.modelId, onRelay ? { prefixes: channel?.upstreamPrefixes } : undefined);
  const parsedCtx = parseTokenLimit(form.contextSize, MAX_CONTEXT_SIZE) ?? 0;
  const parsedOut = parseTokenLimit(form.maxOutput, MAX_OUTPUT_SIZE) ?? 0;
  // The three value facts on this route (lib/ai/modelSummary.ts): the
  // author's, the tables' answer when a field is left empty, and what each
  // consumer does with the one in force — the notes under the fields, the
  // placeholders and the section summaries all read this one answer.
  const facts = provider
    ? valueFacts({
        modelId: form.modelId.trim(),
        thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
        contextSize: parsedCtx || undefined,
        maxOutput: parsedOut || undefined,
      }, provider.apiStandard, curWire?.platform, catalogId)
    : undefined;
  // The category the current selection resolves to (auto → the platform's
  // category for the id, else the family default — what the wire will send).
  // The source of truth for the effort dial, the budget field and temperature,
  // read off the form so flipping the picker updates all three before saving.
  const formCategory = facts?.thinkingCategory.inForce.value;
  const valueSource = (src: Source) => sourceName(t, src, curWire?.platform);
  const modelOwn = (v: { value: number; source: Source } | undefined) => (v && v.source !== "default" ? v.value : undefined);
  // With the upstream, as the adapters ask: behind some relay upstreams a
  // temperature is rewritten or refused, and the field would edit nothing.
  // With the effort too: a category whose off heeds it (`temperatureWhenOff`)
  // shows the field only while off is picked.
  const temperatureReaches = !curWire || (formCategory
    ? temperatureReachesWire(curWire, capModel, formCategory, form.reasoningEffort)
    : hasCapability("temperature", curWire, capModel));
  // The wires with a whole-file content part the adapters map
  // (openai.ts `file`, responses.ts `input_file`), plus an Anthropic
  // `document` block where a platform or the relay's upstream measured it
  // reaching the model. Asked with the upstream: a relay upstream that drops
  // the part gets no switch, one that reads it gets one on Anthropic too.
  const pdfWire = can("pdfInput", capModel);
  // A declaration not sent because the relay's upstream drops it: says so,
  // rather than blaming the route or the model id. Undefined otherwise.
  const upstreamRefuses = (w: typeof curWire, id: CapabilityId): string | undefined =>
    w && resolvedUpstream.upstream && capabilityVerdict(id, w, capModel).reason === "upstream"
      ? t("aiConfig.upstream.notSent", { upstream: t(`aiConfig.upstream.name.${resolvedUpstream.upstream}`) })
      : undefined;
  // The hint under a declaration this route won't send, by the verdict's
  // reason (panes/declNotes): no spelling on the route, the relay's upstream,
  // a platform measured refusing it, one nobody measured… each in its words.
  const notSentHint = (id: CapabilityId, m: Parameters<typeof hasCapability>[2]) => {
    const routeName = route ? ROUTE_LONG[route] : "";
    return curWire
      ? declNotSentNote(t, capabilityVerdict(id, curWire, m).reason, {
        route: routeName, platform: curWire.platform, modelId: form.modelId.trim(), upstream: resolvedUpstream.upstream,
      })
      : t("aiConfig.models.declNotOnRoute", { route: routeName });
  };
  // Whether this model takes whole PDFs as message content (lib/ai/configDb).
  const [pdfInput, setPdfInput] = useState(existing?.pdfInput ?? false);
  // DashScope high-resolution image reading (Model.vlHighResolution).
  const [vlHighResolution, setVlHighResolution] = useState(existing?.vlHighResolution ?? false);
  // Video clips as chat attachments (Model.videoInput / videoFps). The fps is
  // a string for the same reason temperature is: empty means "send nothing".
  const [videoInput, setVideoInput] = useState(existing?.videoInput ?? false);
  const [videoFpsText, setVideoFpsText] = useState(existing?.videoFps !== undefined ? String(existing.videoFps) : "");
  const [fetching, setFetching] = useState(false);
  const [fetchedList, setFetchedList] = useState<{ id: string; name: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ── Fold state (rule 1) and the 「为什么」 blocks (rule 3) ──────────────────
  const [open, setOpen] = useState<Record<SectionKey, boolean>>(() => initialOpen(existing, !existing, !!resolvedUpstream.upstream));
  const toggleSection = (k: SectionKey) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const expandAll = () => setOpen(Object.fromEntries(SECTION_KEYS.map((k) => [k, true])) as Record<SectionKey, boolean>);
  const [why, setWhy] = useState<Partial<Record<WhyKey, boolean>>>({});
  const [whyAll, setWhyAll] = useState(false);
  const whyOpen = (k: WhyKey): boolean => (whyAll ? why[k] !== false : why[k] === true);
  const toggleWhy = (k: WhyKey) => () => {
    if (whyAll) {
      // Leaving "all open" by closing one: the rest stay open explicitly.
      setWhyAll(false);
      setWhy(Object.fromEntries(WHY_KEYS.map((x) => [x, x !== k])) as Record<WhyKey, boolean>);
    } else {
      setWhy((w) => ({ ...w, [k]: !w[k] }));
    }
  };
  const toggleWhyAll = () => { setWhyAll((v) => !v); setWhy({}); };
  const whyProps = (k: WhyKey, text: string) => ({ why: text, whyOpen: whyOpen(k), onWhy: toggleWhy(k) });

  // An automatic match owns only untouched fields. It can replace its own
  // values when the id changes, including clearing them for an unknown id.
  const lastCalibration = useRef<{
    id?: string; family?: ProtocolFamily; type?: ModelType; pdf?: boolean;
    contextSize?: string; maxOutput?: string; thinkingCategory?: ThinkingCategoryId;
  }>({ id: existing?.modelId.trim().toLowerCase() });
  const mediaEdited = useRef({ type: false, pdf: false });
  const contextEdited = useRef(false);
  const routeEdits = useRef<Partial<Record<ProtocolFamily, { maxOutput?: boolean; thinkingCategory?: boolean }>>>({});
  const markRouteEdit = (field: "maxOutput" | "thinkingCategory") => {
    if (family) routeEdits.current[family] = { ...routeEdits.current[family], [field]: true };
  };
  const presetFor = (id: string) =>
    findModelPreset(id, onRelay ? { prefixes: channel?.upstreamPrefixes } : undefined);
  const presetCategory = (preset: ModelPreset | undefined, target: NonNullable<typeof provider>) => {
    if (!preset) return undefined;
    const targetFamily = familyOf(target.apiStandard);
    const resolved = thinkingCategoryOf({ modelId: preset.id }, {
      standard: target.apiStandard, platform: providerWire(target).platform,
    });
    switch (preset.vendor) {
      case "OpenAI": return preset.type !== "image" && (targetFamily === "openai" || targetFamily === "responses") ? resolved.value.id : undefined;
      case "Anthropic": return targetFamily === "anthropic" ? "claude-adaptive" : undefined;
      case "Google": return targetFamily === "gemini" || targetFamily === "gemini_interactions" ? resolved.value.id : undefined;
      case "Alibaba Cloud": return resolved.value.id.startsWith("qwen") ? resolved.value.id : undefined;
    }
  };
  const applyCalibration = (modelId: string, targetProvider = provider, manual = false) => {
    if (!targetProvider || !channel) return;
    const id = modelId.trim().toLowerCase();
    const family = familyOf(targetProvider.apiStandard);
    const prev = lastCalibration.current;
    if (!manual && id === prev.id && (existing || family === prev.family)) return;
    const idChanged = id !== prev.id;
    const routeChanged = prev.family !== undefined && family !== prev.family;
    const preset = existing || comfySeed ? undefined : presetFor(modelId);
    const previousPreset = existing || comfySeed ? undefined : presetFor(prev.id ?? "");
    const resolvedOn = (p: typeof targetProvider) =>
      thinkingCategoryOf({ modelId: modelId.trim() }, {
        standard: p.apiStandard, platform: providerWire(p).platform, canonicalModelId: preset?.id,
      }).value;
    if (idChanged) {
      setForm((f) => ({ ...f, reasoningEffort: effortForNewId(f.thinkingCategory, f.reasoningEffort, resolvedOn(targetProvider)) }));
      const edits = { ...routeEdits.current };
      setParked((all) => {
        const next = { ...all };
        for (const [f, prof] of Object.entries(all) as [ProtocolFamily, RouteProfile][]) {
          const p = routeProvider(channel, f);
          if (!p) continue;
          const patch: RouteProfile = {};
          if (prof.reasoningEffort) {
            patch.reasoningEffort = effortForNewId(prof.thinkingCategory, prof.reasoningEffort, resolvedOn(p));
          }
          if (!existing && !comfySeed) {
            if (!edits[f]?.maxOutput && prof.maxOutput === previousPreset?.maxOutput) patch.maxOutput = preset?.maxOutput;
            if (!edits[f]?.thinkingCategory && prof.thinkingCategory === presetCategory(previousPreset, p)) {
              patch.thinkingCategory = presetCategory(preset, p);
            }
          }
          next[f] = { ...prof, ...patch };
        }
        return next;
      });
    }
    if (existing || comfySeed) { lastCalibration.current = { id }; return; }

    const platform = providerWire(targetProvider).platform;
    const cal = modelMediaCalibration(platform, modelId, family);
    const next = {
      id, family,
      type: (cal.type ?? preset?.type) as ModelType | undefined,
      pdf: cal.pdfInput,
      contextSize: preset?.contextSize ? formatTokenLimit(preset.contextSize) : undefined,
      maxOutput: preset?.maxOutput ? formatTokenLimit(preset.maxOutput) : undefined,
      thinkingCategory: presetCategory(preset, targetProvider),
    };
    const owns = <T,>(value: T, empty: T, previous: T | undefined, edited?: boolean) =>
      manual || (!edited && (value === empty || value === previous));
    const media = { ...mediaEdited.current };
    const routeEdit = routeEdits.current[family];
    const contextWasEdited = contextEdited.current;
    setForm((f) => {
      const useCategory = !routeChanged && owns(f.thinkingCategory, "auto", prev.thinkingCategory, routeEdit?.thinkingCategory);
      const thinkingCategory = useCategory ? next.thinkingCategory ?? "auto" : f.thinkingCategory;
      return {
        ...f,
        type: owns<ModelType>(f.type, "text", prev.type, media.type) ? next.type ?? "text" : f.type,
        contextSize: owns(f.contextSize, "", prev.contextSize, contextWasEdited) ? next.contextSize ?? "" : f.contextSize,
        maxOutput: !routeChanged && owns(f.maxOutput, "", prev.maxOutput, routeEdit?.maxOutput) ? next.maxOutput ?? "" : f.maxOutput,
        thinkingCategory,
        reasoningEffort: manual ? "default" : useCategory && thinkingCategory !== f.thinkingCategory
          ? effortForCategory(resolvedOn(targetProvider), f.reasoningEffort)
          : f.reasoningEffort,
        thinkingBudget: manual ? "" : f.thinkingBudget,
      };
    });
    setPdfInput((cur) => owns(cur, false, prev.pdf, media.pdf) ? !!next.pdf : cur);
    if (manual) {
      mediaEdited.current = { type: false, pdf: false };
      contextEdited.current = false;
      delete routeEdits.current[family];
    }
    if (preset && !routeChanged) {
      setOpen((prev) => ({
        ...prev, limits: !!next.contextSize || prev.limits, think: !!next.thinkingCategory || prev.think,
        image: preset.type === "image" || prev.image,
      }));
    }
    lastCalibration.current = next;
  };

  const applyModelPreset = (id: string) => {
    const preset = presetFor(id);
    if (!preset) return;
    const previous = presetFor(form.modelId);
    const modelId = previous === preset ? form.modelId : preset.id;
    setForm((f) => ({
      ...f, modelId,
      name: !f.name || f.name === previous?.name ? preset.name ?? "" : f.name,
    }));
    applyCalibration(modelId, provider, true);
  };

  const handleFetch = async () => {
    setFetching(true);
    setError(null);
    try {
      setFetchedList(await fetchAndImportModels(providerId, route));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setFetching(false);
    }
  };

  const handleImportWorkflow = async () => {
    setComfyError(null);
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!picked || typeof picked !== "string") return;
      const text = await readFile(picked);
      const parsed = parseComfyWorkflow(text);
      if ("error" in parsed) {
        setComfyError(t(COMFY_ERR_KEYS[parsed.error]));
        return;
      }
      // Refused at import rather than at run time: a workflow the app cannot
      // put a prompt into would only fail later with a wordier error.
      if (!analyzeComfyWorkflow(parsed.graph).positive) {
        setComfyError(t("aiConfig.models.comfyNoPositive"));
        return;
      }
      setComfyWorkflow(text);
    } catch (e) {
      setComfyError(e instanceof Error ? e.message : String(e));
    }
  };

  /** What the stored workflow contains — recomputed from the JSON each render. */
  const comfySummary = (): string | null => {
    if (!comfyWorkflow) return null;
    const parsed = parseComfyWorkflow(comfyWorkflow);
    if ("error" in parsed) return t(COMFY_ERR_KEYS[parsed.error]);
    const a = analyzeComfyWorkflow(parsed.graph);
    return t("aiConfig.models.comfySummary", {
      nodes: a.nodeCount,
      via: a.positive
        ? t(a.positive.via === "title" ? "aiConfig.models.comfyViaTitle" : "aiConfig.models.comfyViaSampler")
        : "—",
      seeds: a.seedNodes.length,
      latent: a.latent ? "✓" : "—",
      negative: a.negative ? "✓" : "—",
      refs: a.loadImageNodes.length,
    });
  };

  // ── Derived facts the sections, the summaries and the wire line share ──────
  const isImageModel = form.type === "image";
  // A transcription-only row: 限额 / 思考 / 采样 fold to 「不适用」, 计费 becomes
  // one per-second cell, and 「将发送」 lists the file endpoint (设计稿 02f 屏 1b).
  // The type is the identity (configDb isAsrOnly); asrFormat only names the endpoint.
  const isAsrModel = form.type === "asr";
  const isRetrievalModel = form.type === "embedding" || form.type === "rerank";
  // The three vision capabilities, asked of the table with the model's type:
  // each exists only for a model that reads pictures. Hi-res and clip fps are
  // DashScope's private knobs — 智谱 takes both and ignores them — and fps also
  // requires the clip part itself (capabilities.ts `requires`). A `video_url`
  // part is Chat Completions only, on the platforms measured taking it
  // (lib/ai/videoInput, capability-gating-plan C4).
  // Visibility follows support on the model’s active route.
  const verbosityWire = can("textVerbosity", capModel);
  // The Sakura translation declaration: a text model on Chat Completions.
  const translateWire = can("translateFormat", { type: form.type });
  // Whether this wire has a JSON mode at all; with no channel yet every option is offered.
  const soWire = !curWire || hasCapability("structuredOutput", curWire, capModel);
  const vlHiResWire = can("vlHighResolution", { type: form.type });
  const videoWire = can("videoInput", { type: form.type });
  const videoFpsWire = can("videoFps", { type: form.type });
  const videoFps = videoFpsWire && videoInput ? clampVideoFps(videoFpsText) : undefined;
  const isComfy = isImageModel && form.capsRoute === "comfyui";
  // Empty stays empty (send nothing); anything parseable is clamped into
  // range. Written this way rather than `|| 0` because 0 is a value here.
  const parsedTemp = form.temperature.trim() === "" ? NaN : Number(form.temperature);
  const temperature = Number.isFinite(parsedTemp)
    ? Math.max(0, Math.min(MAX_TEMPERATURE, parsedTemp))
    : undefined;
  // Where the field shows at all, whether this endpoint reads 0 as unset.
  const zeroIsUnset = !!formCategory?.temperatureWhenOff?.zeroIsUnset;
  const thinkingBudget = (() => {
    if (formCategory?.shape !== "budget") return undefined;
    const n = Math.round(Number(form.thinkingBudget));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  })();
  // Server tools are asked of the provider's *platform* and family, not its
  // standard (lib/ai/platforms.ts): DeepSeek, a relay and DashScope all read
  // `openai_compat`, and only one of them has `enable_search`.
  const toolWire = curWire;
  const offersServerTool = (id: ServerToolId) =>
    !!toolWire && hasCapability(id, toolWire, capModel);
  // What is *stored*: the author's grant, whole — kept even where this wire
  // can't say an id (the switch stays on and says 不发送), because the grant is
  // the author's and a provider can move platform under it (plan §7 invariant
  // 4). A transcription row keeps none: its request is the file endpoint's.
  const declaredServerTools = form.type !== "asr" ? normalizeServerTools(serverTools) : undefined;
  // What is *sent*: the grant cut to this wire, in canonical form (extraction
  // only beside search). The summary line and 将发送 read this one.
  const grantedServerTools = toolWire ? effectiveServerTools(toolWire, declaredServerTools, form.modelId.trim(), upstreamChoice) : undefined;
  // Shown: every id the wire offers, plus any the author switched on that it
  // doesn't — so a grant that isn't sent is visible and can be turned off.
  const shownServerTools = SERVER_TOOL_IDS.filter((id) => offersServerTool(id) || serverTools.includes(id));
  const platformName = toolWire ? t(`aiConfig.platforms.${toolWire.platform}`) : "";
  // An offered switch the table is unsure of: the platform hasn't been
  // measured passing a protocol tool on, or it has the tool and this model id
  // was never tried with it (capability-gating-plan §8.7). Either way it is sent.
  const unmeasuredToolHint = (id: ServerToolId) => {
    const modelId = form.modelId.trim();
    const v = toolWire ? capabilityVerdict(id, toolWire, capModel) : undefined;
    if (v?.status !== "unknown") return "";
    return v.reason === "model-unlisted"
      ? t("aiConfig.models.serverToolModelUnmeasured", { platform: platformName, model: modelId })
      : t("aiConfig.models.serverToolUnmeasured", { platform: platformName });
  };
  const structuredOutput = form.structuredOutput === "auto" || form.type === "asr" ? undefined : form.structuredOutput;
  const showEffortDial = !!formCategory && (formCategory.shape === "levels" || isOnOffCategory(formCategory));
  const showBudget = formCategory?.shape === "budget" && !!formCategory.budget;

  // The structured-output options this wire can honour (lib/ai/jsonMode.ts).
  // 严格档看能力表的 `jsonSchema` 格：实测会静默无视它的平台（智谱）不给这个
  // 选项——发出去只会降一档，选了等于没选。已经存了的声明照样显示，免得选中项消失。
  const soStrictNo = !!curWire && !hasCapability("jsonSchema", curWire, capModel);
  const soChoices: StructuredOutputMode[] = !soWire
    ? ["off"]
    // Anthropic has no JSON-object tier (jsonMode.ts), so its row is 关闭 · Schema —
    // unless one is already stored (a provider moved families), which stays
    // visible like any other stored pick, and resolves to off.
    : STRUCTURED_OUTPUT_MODES.filter((m) => form.structuredOutput === m || (
      (!curWire || structuredOutputModesFor(curWire).includes(m)) && (m !== "json_schema" || !soStrictNo)
    ));
  // 与 jsonMode.ts 的自动档同一条规则：线路**实测**收严格档（格子是 yes，不是 unknown）
  // 且 id 在名单上才抬升。
  const soAutoLifted = !!curWire && capabilityVerdict("jsonSchema", curWire, capModel).status === "yes"
    && knownJsonSchemaModel(catalogId);

  const sizes = form.capsSizes.split(",").map((x) => x.trim()).filter(Boolean);
  // The image section as imageCapsDraft sees it. Every "which endpoint" question
  // below — the async switch, what a save keeps, what a change seeds — reads
  // the *effective* route through it, the answer the image client dispatches
  // on (docs/feature/image-route.md).
  const effectiveDialect = form.capsDialect || inferImageFamily(form.modelId);
  const vertexNanoBlocked = vertexNanoUnavailable && (isNanoBanana3(form.modelId) || (isImageModel && effectiveDialect === "nanobanana-3"));
  const vertexModelNote = vertexExpress ? t("aiConfig.providers.vertex.expressLimits") : t("aiConfig.providers.vertex.nanoGlobal");
  const imageDraft: ImageCapsDraft = {
    options: imageOptions,
    modelId: form.modelId,
    route: form.capsRoute as ImageRoute | "",
    dialect: form.capsDialect,
    edit: capsEdit,
    asyncTask: capsAsync,
    sizes,
    comfyWorkflow,
    ...form.imageOutput,
  };
  const asyncShown = showsAsyncToggle(provider?.apiStandard, imageDraft);
  const imageRoute = draftRoute(provider?.apiStandard, imageDraft);
  const imagePreset = isImageModel ? presetFor(form.modelId) : undefined;
  const imageThinking = (imageRoute === "gemini" && imagePreset?.vendor === "Google")
    || (imageRoute === "images-api" && imagePreset?.vendor === "OpenAI")
    ? imagePreset?.imageThinking : undefined;

  /**
   * The current route's fields as they would be saved — what `handleSave`
   * writes into the flat columns, and what a route switch parks. One function
   * so the two can't clear by different rules.
   */
  const routeFieldsNow = (): RouteProfile => routeProfileOf({
    maxOutput: parsedOut > 0 ? parsedOut : undefined,
    temperature,
    reasoningEffort:
      form.reasoningEffort === "default"
      || (formCategory?.shape === "budget" && !isOnOffCategory(formCategory))
        ? undefined
        : form.reasoningEffort,
    thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
    thinkingBudget,
    structuredOutput: isImageModel ? undefined : structuredOutput,
    textVerbosity: verbosityWire && !isImageModel && form.textVerbosity !== "auto"
      ? form.textVerbosity
      : undefined,
    vlHighResolution: vlHiResWire && vlHighResolution ? true : undefined,
    probedAt: probed.at,
    probedContextSize: probed.ctx,
    probedMaxOutput: probed.out,
  });

  /**
   * Move the drawer to another route of the channel: this route's fields are
   * parked, the other one's loaded — or nothing, for a route never configured
   * (plan §7 invariant 3: nothing is copied across; a category is per family).
   */
  const switchRoute = (next: ProtocolFamily) => {
    if (!channel || !route || next === route) return;
    const nextProvider = routeProvider(channel, next);
    if (!nextProvider) return;
    if (!existing) applyCalibration(form.modelId, nextProvider);
    const now = routeFieldsNow();
    const routePreset = !existing && !parked[next] && !comfySeed ? presetFor(form.modelId) : undefined;
    const prof = parked[next] ?? {
      maxOutput: routePreset?.maxOutput,
      thinkingCategory: presetCategory(routePreset, nextProvider),
    };
    setParked((p) => {
      const n = { ...p, [route]: now };
      delete n[next];
      return n;
    });
    setForm((f) => ({
      ...f,
      maxOutput: prof.maxOutput ? formatTokenLimit(prof.maxOutput) : "",
      temperature: prof.temperature !== undefined ? String(prof.temperature) : "",
      reasoningEffort: prof.reasoningEffort ?? "default",
      thinkingCategory: (prof.thinkingCategory ?? "auto") as ThinkingCategoryId | "auto",
      thinkingBudget: prof.thinkingBudget != null ? String(prof.thinkingBudget) : "",
      structuredOutput: prof.structuredOutput ?? "auto",
      textVerbosity: prof.textVerbosity ?? "auto",
    }));
    setProbed({ at: prof.probedAt, ctx: prof.probedContextSize, out: prof.probedMaxOutput });
    setVlHighResolution(prof.vlHighResolution ?? false);
    // An image model left on 自动 follows the route's family, so moving the
    // route can move its pictures (Chat → images-api, native → DashScope) —
    // the same seed the endpoint dropdown gives.
    if (isImageModel) {
      const seed = routeSeed(
        { standard: provider?.apiStandard, ...imageDraft },
        { standard: nextProvider.apiStandard, ...imageDraft },
        form.capsSizes,
      );
      const seedSizes = seed.sizes;
      if (seedSizes !== undefined) setForm((f) => ({ ...f, capsSizes: seedSizes }));
      if (seed.edit) setCapsEdit(true);
    }
    setRoute(next);
    setPendingRoute(null);
  };

  /** The parked routes that survive a save: ones the channel still has, minus the current one. */
  const routesToSave = (): Model["routes"] => {
    const out: Partial<Record<ProtocolFamily, RouteProfile>> = {};
    for (const f of channelRoutes) if (f !== route && parked[f]) out[f] = parked[f];
    return Object.keys(out).length ? out : undefined;
  };

  const [retrievalWarning, setRetrievalWarning] = useState<string | null>(null);
  useEffect(() => {
    onConfirmationChange?.(retrievalWarning !== null);
    return () => onConfirmationChange?.(false);
  }, [retrievalWarning, onConfirmationChange]);
  const handleSave = async (confirmed = false) => {
    if (!form.modelId.trim() || vertexNanoBlocked) return;
    if (isRetrievalModel && !validRetrievalPath(retrieval.path)) { setError(t("semantic.invalidPath")); return; }
    setSaving(true);
    setError(null);
    try {
      const contextSize = parsedCtx > 0 ? parsedCtx : undefined;
      const maxOutput = parsedOut > 0 ? parsedOut : undefined;
      // A comfyui model without its workflow cannot generate anything — refuse
      // here with the fix named, rather than at the first run with less context.
      if (isComfy && !comfyWorkflow) {
        setError(t("aiConfig.models.comfyMissing"));
        return;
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
      if (outputError) { setError(t(`imageOutput.errors.${outputError}`)); return; }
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
        routes: routesToSave(),
        // Kept off a relay too: the choice is the author's, and a platform
        // moved back to a relay should find it (it is only read there).
        relayUpstream,
      };
      if (existing) {
        const next = { ...existing, ...shared };
        const warning = retrievalModelWarning(existing, next, semanticPrefs(projectPath), modelGroups);
        if (warning && !confirmed) {
          setRetrievalWarning(t(`semantic.modelChange${warning === "current" ? "Current" : "Other"}`));
          return;
        }
        await updateModel(next);
      } else {
        await addModel({ ...shared, enabled: true });
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  // ── Section summaries (what a folded header says) ──────────────────────────
  const boundFeeGroup = feeGroups.find((g) => g.id === form.feeGroupId) ?? null;
  // 这一节「有值」＝ 绑了组。全 0 的组（本机 Ollama）也算绑了：作者做过
  // 一个决定，只是那个决定是「不收钱」。
  const priceHas = !!form.feeGroupId;
  // 上游报价（lib/ai/reportedCost）：平台报价时，账上以报价为准，组价只在某次没报时顶上；
  // 平台报价却不给这个模型报（OrcaRouter 上 5.6-luna / -sol 的 ②），不绑组就记 $0。
  // 设计稿：本分支 PR 的 1a–1e 五态（照稿实现）。
  const costPlatform = provider
    ? costReportingPlatform({ platform: provider.platform, baseUrl: provider.baseUrl, standard: provider.apiStandard })
    : undefined;
  const costReported = !!provider && !!costPlatform
    && reportsCostFor({ platform: provider.platform, baseUrl: provider.baseUrl, standard: provider.apiStandard }, form.modelId);
  const costPlatformName = costPlatform ? t(`aiConfig.platforms.${costPlatform}`) : "";
  const feeNote = !costPlatform
    ? undefined
    : costReported
      ? t(boundFeeGroup ? "aiConfig.models.feeReportedNoteBound" : "aiConfig.models.feeReportedNote", { platform: costPlatformName })
      : boundFeeGroup ? t("aiConfig.models.feeUnreportedNote") : undefined;
  const feeHint = boundFeeGroup
    ? t("aiConfig.models.feeGroupHint")
    : costReported ? t("aiConfig.models.feeGroupHintReported") : t("aiConfig.models.feeGroupHintUnbound");

  const limitsHas = parsedCtx > 0 || parsedOut > 0;
  const ctxLabel = formatTokenLimit;
  const limitsSum = [
    parsedCtx > 0 && ctxLabel(parsedCtx),
    parsedOut > 0 && parsedOut.toLocaleString(),
  ].filter(Boolean).join(" · ");
  // Left empty, what the section follows: the dashed square stays (nothing
  // typed), the numbers say what a request carries anyway.
  const ctxTable = facts?.contextSize.table?.value;
  const outTable = facts?.maxOutput.table?.value;
  const limitsFollow = [
    ctxTable && t("aiConfig.models.limitsSumCtx", { value: ctxLabel(ctxTable) }),
    outTable && t("aiConfig.models.limitsSumOut", { value: outTable.toLocaleString() }),
  ].filter(Boolean).join(" · ");

  const catLabel = form.thinkingCategory === "auto"
    ? t("aiConfig.models.thinkingCatAuto")
    : t(THINKING_CATEGORIES[form.thinkingCategory].labelKey);
  const effortLabel = (e: ReasoningEffort) =>
    t(`aiConfig.models.reasoningEffort${e[0].toUpperCase()}${e.slice(1)}`);
  const thinkHas = form.thinkingCategory !== "auto" || form.reasoningEffort !== "default" || thinkingBudget !== undefined;
  const thinkSum = [
    catLabel,
    showEffortDial && form.reasoningEffort !== "default" && effortLabel(form.reasoningEffort),
    showBudget && thinkingBudget !== undefined && thinkingBudget.toLocaleString(),
  ].filter(Boolean).join(" · ");

  const capsNames = [
    grantedServerTools?.includes("web_search") && t("aiConfig.models.mark_web"),
    grantedServerTools?.includes("web_extractor") && t("aiConfig.models.serverTool_web_extractor"),
    grantedServerTools?.includes("web_search_image") && t("aiConfig.models.serverTool_web_search_image"),
    grantedServerTools?.includes("image_search") && t("aiConfig.models.serverTool_image_search"),
    grantedServerTools?.includes("code_interpreter") && t("aiConfig.models.serverTool_code_interpreter"),
    pdfWire && pdfInput && "PDF",
    vlHiResWire && vlHighResolution && t("aiConfig.models.vlHiResShort"),
    videoWire && videoInput && (videoFps !== undefined
      ? t("aiConfig.models.videoInputShortFps", { fps: videoFps })
      : t("aiConfig.models.videoInputShort")),
    translateWire && form.translateFormat && t(`aiConfig.models.translateFormat_${form.translateFormat}`),
    structuredOutput && t(SO_LABEL_KEY[structuredOutput]),
  ].filter(Boolean) as string[];

  const verbositySet = verbosityWire && form.textVerbosity !== "auto";
  // Like verbosity: a temperature the wire does not take is kept, not summarised as if sent.
  const temperatureSet = temperatureReaches && form.temperature.trim() !== "";
  const sampHas = temperatureSet || form.prefix.trim() !== "" || verbositySet;
  const sampSum = [
    temperatureSet && `T ${form.temperature.trim()}`,
    verbositySet && t(`aiConfig.models.verbosity_${form.textVerbosity}`),
    form.prefix.trim() !== "" && t("aiConfig.models.prefixLabelShort"),
  ].filter(Boolean).join(" · ");

  const imageHas = !!effectiveDialect || !!form.capsRoute || capsEdit || sizes.length > 0
    || (asyncShown && capsAsync) || !!comfyWorkflow;
  const imageSum = [
    t(DIALECT_LABEL_KEY[isComfy ? "" : effectiveDialect ?? ""] ?? DIALECT_LABEL_KEY[""]),
    t(ROUTE_LABEL_KEY[draftRoute(provider?.apiStandard, imageDraft) ?? ""]),
    (isComfy ? !!comfyWorkflow : capsEdit) && t("aiConfig.models.sumEdit"),
  ].filter(Boolean).join(" · ");

  // ── The type is the drawer's shape (设计稿 05c 屏 2d ①②⑤) ─────────────────
  // A section that cannot apply to this type is absent, not folded to
  // 「不适用」: a transcription row is 身份 · 计费 · 转写, an image row
  // 身份 · 计费 · 出图, everything else the four text sections. The index and
  // the band's one-line description are both read off this list, so neither
  // can name a section the body doesn't show.
  const isTextLike = !isImageModel && !isAsrModel && !isRetrievalModel;
  const sectionIndex: { key: SectionKey; has: boolean }[] = [
    { key: "price", has: priceHas },
    ...(isTextLike
      ? [
          { key: "limits" as const, has: limitsHas },
          { key: "think" as const, has: thinkHas },
          { key: "caps" as const, has: capsNames.length > 0 },
          { key: "samp" as const, has: sampHas },
        ]
      : []),
    ...(isAsrModel ? [{ key: "asr" as const, has: true }] : []),
    ...(isImageModel ? [{ key: "image" as const, has: imageHas }] : []),
  ];
  const typeSections = [t("aiConfig.models.idx_identity"), ...sectionIndex.map((x) => t(`aiConfig.models.idx_${x.key}`)), ...(isRetrievalModel ? [t("semantic.protocol")] : [])]
    .join(" · ");
  const typeLine = [
    isTextLike ? typeSections : t("aiConfig.models.typeLineOnly", { sections: typeSections }),
    vlHiResWire && t("aiConfig.models.typeLineHiRes"),
    form.type === "vision" && t("aiConfig.models.typeLineVision"),
  ].filter(Boolean).join(" · ");

  // ── 「将发送」 ─────────────────────────────────────────────────────────────
  // A transcription row never reaches the chat wire; what it sends is the file
  // endpoint's four parameters (lib/asr/client.ts submitBody), or the
  // synchronous endpoint's (lib/asr/sync.ts syncBody) — spelled out here rather
  // than through wireSummary, whose vocabulary is the chat request's. The sync
  // one does post to /chat/completions, but with one audio part and nothing a
  // chat request would carry.
  const asrFormatNow: AsrFormat = form.asrFormat || ASR_FORMATS[0];
  const asrWire: WireItem[] = asrFormatNow === "dashscope-sync"
    ? [
        { key: "POST", value: "/chat/completions" },
        { key: "model", value: form.modelId || "…" },
        { key: "input_audio", value: "(data URL ≤10MB · ≤5min)" },
        { key: "asr_options", value: "language · per run" },
      ]
    : [
        { key: "POST", value: "/services/audio/asr/transcription" },
        { key: "model", value: form.modelId || "…" },
        { key: "file_urls[]", value: "(oss, 48h)" },
        { key: "diarization_enabled", value: "per run" },
      ];
  // What the transcription field warns about: an id the chosen endpoint refuses
  // (both measured), else what that endpoint cannot do.
  const asrMismatch = asrIdMismatch(asrFormatNow, form.modelId);
  const asrWarn = asrMismatch === "not-filetrans"
    ? t("aiConfig.models.asrIdNotFiletrans", { id: form.modelId })
    : asrMismatch === "not-sync"
    ? t("aiConfig.models.asrIdNotSync", { id: form.modelId })
    : asrFormatNow === "dashscope-sync"
    ? t("aiConfig.models.asrSyncHintOn")
    : t("aiConfig.models.asrFormatHintOn");
  const wire: WireItem[] = isRetrievalModel
    ? (() => {
        if (!provider) return [];
        try {
          return [{ key: "POST", value: retrievalUrl({ baseUrl: provider.baseUrl, modelId: form.modelId, apiKey: "", retrieval }) },
            { key: "model", value: form.modelId.trim() }];
        } catch { return []; }
      })()
    : isAsrModel
    ? asrWire
    : provider
    ? wireSummary({
        type: form.type,
        modelId: form.modelId,
        maxOutput: parsedOut > 0 ? parsedOut : undefined,
        temperature,
        reasoningEffort: form.reasoningEffort === "default" ? undefined : form.reasoningEffort,
        thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
        thinkingBudget,
        serverTools: grantedServerTools,
        structuredOutput,
        vlHighResolution: vlHiResWire && vlHighResolution ? true : undefined,
        videoInput: videoWire && videoInput ? true : undefined,
        videoFps,
        pdfInput: !isImageModel && !isAsrModel && !isRetrievalModel && pdfInput ? true : undefined,
        prefix: form.prefix,
        caps: isImageModel
          ? {
              edit: capsEdit,
              ...(form.capsRoute ? { route: form.capsRoute as ImageRoute } : {}),
              ...(!isComfy && form.capsDialect ? { dialect: form.capsDialect as ImageDialect } : {}),
              ...(sizes.length ? { sizes } : {}),
              ...form.imageOutput,
            }
          : undefined,
      }, provider.apiStandard, provider.baseUrl, provider.platform, upstreamChoice, catalogId)
    : [];

  // ── Measured badges (实测 vs 手填) ─────────────────────────────────────────
  const measuredNote = (value: number, probedValue: number | undefined) => {
    if (probedValue === undefined || !probed.at) return {};
    return isMeasured(value, probedValue)
      ? { note: t("aiConfig.models.measuredAt", { date: new Date(probed.at).toLocaleString() }), noteTone: "ok" as const }
      : {
          note: t("aiConfig.models.manualOverrides", { date: shortDate(probed.at), value: probedValue.toLocaleString() }),
          noteTone: "faint" as const,
        };
  };

  // Where a value comes from (valueNotes.ts). A measured badge on a filled
  // field says more — the probe's number is the author's, with a date.
  const sourceNote = (value: number, probedValue: number | undefined, note: string | undefined) => {
    const measured = value > 0 ? measuredNote(value, probedValue) : {};
    if ("note" in measured) return measured;
    // Cleared after a probe: the measurement is kept, and said, not dropped.
    const unused = value === 0 && probedValue !== undefined && probed.at
      ? t("aiConfig.models.noteProbedUnused", { value: probedValue.toLocaleString(), date: shortDate(probed.at) })
      : undefined;
    const text = [note, unused].filter(Boolean).join("；");
    return text ? { note: text, noteTone: "faint" as const } : {};
  };

  const soHint = family ? t(SO_HINT_KEY[family]) : t("aiConfig.models.briefSoOpenai");
  // What this endpoint has refused (the learned store, capability/learned.ts): a
  // measurement, so it outranks the resolved-config note — the author sees
  // what is actually being sent, and that their pick did not take.
  const soCeiling = provider
    ? jsonModeCeiling({ standard: provider.apiStandard, baseUrl: provider.baseUrl, modelId: form.modelId })
    : undefined;
  const soNote = soCeiling
    ? {
        note: t("aiConfig.models.noteSoCeiling", {
          refused: t(SO_LABEL_KEY[soCeiling === "off" ? "json_object" : "json_schema"]),
          // The tier actually sent: a json_object cap is the cue alone where
          // the family has no such tier.
          mode: t(SO_LABEL_KEY[structuredOutputModesFor(curWire!).includes(soCeiling) ? soCeiling : "off"]),
        }),
        noteTone: "faint" as const,
      }
    : form.structuredOutput !== "auto" || !soWire
      ? undefined
      : soAutoLifted
        ? { note: t("aiConfig.models.noteSoSchema"), noteTone: "ok" as const }
        : { note: t("aiConfig.models.noteSoJson"), noteTone: "muted" as const };

  const inputCls = (unset: boolean, extra = "") => `${s.input} ${unset ? s.unset : ""} ${extra}`;

  // ── Routes (设计稿 05k 屏 04–06) ───────────────────────────────────────────
  // The scope tag on every per-route field, only when there is more than one
  // route to be confused between.
  const routeScope = multiRoute && route ? t("aiConfig.models.scopeRoute", { route: ROUTE_SHORT[route] }) : undefined;
  const routeWire = (f: ProtocolFamily) => {
    const p = channel ? routeProvider(channel, f) : undefined;
    return p ? providerWire(p) : undefined;
  };
  // Every tool some route of this channel spells, or the model declares — the
  // matrix rows (屏 05). Columns are the channel's routes.
  const matrixTools = multiRoute
    ? SERVER_TOOL_IDS.filter((id) => serverTools.includes(id)
      || channelRoutes.some((f) => { const w = routeWire(f); return !!w && hasCapability(id, w); }))
    : [];
  // The other matrices (屏 05, generalised): a row per capability some route
  // of this channel has, or the model declares — so a declaration a route
  // can't say is visible there too. Single-route channels have nothing to
  // compare; the switches' own hints speak for the one route.
  const matrixRows = (ids: readonly CapabilityId[], declared: Partial<Record<CapabilityId, boolean>>) => multiRoute
    ? ids.filter((id) => declared[id]
      || channelRoutes.some((f) => { const w = routeWire(f); return !!w && hasCapability(id, w, { ...capModel, type: form.type }); }))
    : [];
  const matrixInput = matrixRows(["pdfInput", "vlHighResolution", "videoInput", "videoFps"], {
    pdfInput, vlHighResolution, videoInput, videoFps: videoInput && videoFpsText.trim() !== "",
  });
  const matrixOutput = matrixRows(["structuredOutput", "jsonSchema", "textVerbosity"], {
    structuredOutput: form.structuredOutput !== "auto", jsonSchema: form.structuredOutput === "json_schema",
    textVerbosity: form.textVerbosity !== "auto",
  });
  const matrixProps = (current: ProtocolFamily) => ({
    routes: channelRoutes, current, wireFor: routeWire, modelId: form.modelId, type: form.type, relayUpstream: upstreamChoice,
    baseUrlFor: (f: ProtocolFamily) => (channel ? routeProvider(channel, f)?.baseUrl : undefined),
  });
  /** One route's fields as the diff card lines them up (屏 06); null = unset, sends nothing. */
  const describeRoute = (p: RouteProfile | undefined, f: ProtocolFamily): { key: string; value: string | null }[] => {
    const cat = p?.thinkingCategory;
    const effort = p?.reasoningEffort && p.reasoningEffort !== "default" ? effortLabel(p.reasoningEffort) : null;
    const w = routeWire(f);
    const tools = w ? effectiveServerTools(w, declaredServerTools, form.modelId.trim(), upstreamChoice) : undefined;
    return [
      {
        key: t("aiConfig.models.secThinking"),
        value: cat ? [t(THINKING_CATEGORIES[cat].labelKey), effort].filter(Boolean).join(" · ") : effort,
      },
      { key: t("aiConfig.models.maxOutLabel"), value: p?.maxOutput ? p.maxOutput.toLocaleString() : null },
      { key: t("aiConfig.models.soLabel"), value: p?.structuredOutput ? t(SO_LABEL_KEY[p.structuredOutput]) : null },
      { key: t("aiConfig.models.tempLabel"), value: p?.temperature !== undefined ? `T ${p.temperature}` : null },
      {
        key: t("aiConfig.models.capsGroupTools"),
        value: tools?.length ? tools.map((id) => t(`aiConfig.models.serverTool_${id}`)).join(" · ") : null,
      },
    ];
  };

  return (
    <div className={hub.drawer} role="dialog" aria-label={t("aiConfig.models.addTitle")}>
      <div className={hub.drawerHead}>
        <div style={{ minWidth: 0 }}>
          <div className={hub.drawerTitle}>
            {existing ? t("aiConfig.models.editTitle") : t("aiConfig.models.addTitle")}
          </div>
          <div className={hub.drawerSub}>
            {t("aiConfig.hub.belongsTo", { provider: provider?.name ?? providerId })}
          </div>
        </div>
        <span className={hub.footSpacer} />
        <button className={hub.iconBtn} onClick={onClose} title={t("aiConfig.models.cancel")}>
          <X size={16} />
        </button>
      </div>

      {/* ── 线路条 (屏 04): the channel's routes; ink = this model's current
          one, a hairline = configured before, dashed + = offered and never
          configured. A click shows what changes (屏 06) before switching. Image
          and transcription rows pick a dedicated endpoint instead (plan §5.1.2),
          so the strip is for the conversational types only. ────────────── */}
      {channel && route && multiRoute && !isImageModel && !isAsrModel && !isRetrievalModel && (
        <div className={r.strip}>
          <div className={r.stripHead}>
            <span className={r.stripLabel}>{t("aiConfig.models.routeLabel")}</span>
            <span className={r.badges}>
              {channelRoutes.map((f) => {
                const on = f === route;
                const configured = !!parked[f];
                return (
                  <button
                    key={f}
                    type="button"
                    className={`${r.badge} ${on ? r.badgeOn : configured ? "" : r.badgeOffered}`}
                    aria-pressed={on}
                    title={on
                      ? t("aiConfig.models.routeCurrent")
                      : configured ? t("aiConfig.models.routeConfigured") : t("aiConfig.models.routeNew")}
                    onClick={() => setPendingRoute(on ? null : f)}
                  >
                    {on || configured ? ROUTE_LONG[f] : `+ ${ROUTE_LONG[f]}`}
                  </button>
                );
              })}
            </span>
          </div>
          {pendingRoute && (() => {
            const before = describeRoute(routeFieldsNow(), route);
            const after = describeRoute(parked[pendingRoute], pendingRoute);
            return (
              <div className={r.diff} role="group" aria-label={t("aiConfig.models.routeDiffTitle", { from: ROUTE_SHORT[route], to: ROUTE_SHORT[pendingRoute] })}>
                <div className={r.diffTitle}>
                  {t("aiConfig.models.routeDiffTitle", { from: ROUTE_SHORT[route], to: ROUTE_SHORT[pendingRoute] })}
                </div>
                {before.map((row, i) => (
                  <div key={row.key} className={r.diffRow}>
                    <span className={r.diffKey}>{row.key}</span>
                    <span className={row.value === null ? r.diffUnset : ""}>{row.value ?? t("aiConfig.models.routeUnset")}</span>
                    <span>→</span>
                    <span className={after[i].value === null ? r.diffUnset : ""}>{after[i].value ?? t("aiConfig.models.routeUnset")}</span>
                  </div>
                ))}
                {!parked[pendingRoute] && <div className={r.url}>{t("aiConfig.models.routeNoCopy")}</div>}
                <div className={r.diffActions}>
                  {parked[pendingRoute] && (
                    <button className={r.tinyBtn} onClick={() => {
                      setParked((p) => { const n = { ...p }; delete n[pendingRoute]; return n; });
                      setPendingRoute(null);
                    }}>
                      {t("aiConfig.models.routeForget")}
                    </button>
                  )}
                  <button className={r.tinyBtn} onClick={() => setPendingRoute(null)}>{t("aiConfig.models.cancel")}</button>
                  <button className={r.tinyBtn} onClick={() => switchRoute(pendingRoute)}>
                    {t("aiConfig.models.routeSwitch", { route: ROUTE_LONG[pendingRoute] })}
                  </button>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* ── 模型类型 — the band that decides which sections exist ─────────── */}
      <div className={s.typeBand}>
        <div className={s.typeBandHead}>
          <span className={s.typeBandLabel}>{t("aiConfig.models.typeLabel")}</span>
          <div className={s.typeBandHint}>
            <Hint hint={t("aiConfig.models.briefType")} {...whyProps("type", t("aiConfig.models.whyType"))} />
          </div>
        </div>
        <div className={s.chips}>
          {MODEL_TYPES.map((type) => (
            <DashChip
              key={type}
              label={t(`aiConfig.modelTypes.${type}`)}
              active={form.type === type}
              swatch={`var(--color-type-${type === "embedding" ? "vision" : type === "rerank" ? "multimodal" : type}-fg)`}
              onClick={() => {
                mediaEdited.current.type = true;
                // Seed from the provider's protocol the first time this
                // becomes an image model, so the common case needs no
                // thought and the odd one is still overridable. The Gemini
                // wire only serves Gemini image models, so the dialect is
                // known there; elsewhere (dall-e vs gpt-image vs a relay)
                // it stays the author's call.
                if (type === "embedding" || type === "rerank") {
                  const format = type === "rerank"
                    ? isRerankFormat(retrieval.format) ? retrieval.format : "cohere-rerank"
                    : isRerankFormat(retrieval.format) ? "openai-embedding" : retrieval.format;
                  setRetrieval((config) => config.format === format ? config : { format, path: RETRIEVAL_PATHS[format] });
                }

                // Becoming a transcription model picks its (only) endpoint
                // and, when the identity fields are still empty, the
                // recommended DashScope id and a name; leaving it drops the
                // endpoint, since the type is what the format hangs off.
                const asrSeed = type === "asr"
                  ? {
                      asrFormat: form.asrFormat || ASR_FORMATS[0],
                      modelId: form.modelId || ASR_DEFAULT_MODEL_ID[form.asrFormat || ASR_FORMATS[0]],
                      name: form.name || t("aiConfig.models.asrDefaultName"),
                      translateFormat: "" as const,
                    }
                  : { asrFormat: "" as const };
                setForm({ ...form, type, ...asrSeed });
                if (type === "image" && !existing && provider) {
                  // Both by the route the pictures would actually go to — 自动
                  // on DashScope's native route is DashScope, and edits.
                  const decl = imageDraft.route ? { route: imageDraft.route } : undefined;
                  setCapsEdit(resolvedImageCaps(form.modelId, { dialect: form.capsDialect || undefined })?.edit ?? defaultImageCaps(provider.apiStandard, decl).edit ?? false);
                  const seedSizes = routeSeed(
                    null, { standard: provider.apiStandard, ...imageDraft }, form.capsSizes,
                  ).sizes;
                  if (seedSizes !== undefined) setForm((f) => ({ ...f, capsSizes: seedSizes }));
                }
                // A section swap the author asked for: show the new one.
                setOpen((o) => ({
                  ...o,
                  image: type === "image" ? true : o.image,
                  asr: type === "asr" ? true : o.asr,
                }));
              }}
            />
          ))}
        </div>
        <div className={s.typeLine}>{typeLine}</div>
      </div>

      <div className={s.meta}>
        {/* 节目录 — replaces 「N 节有值」: which sections this type has, which
            hold a value, and a click folds or unfolds that one. */}
        <span className={s.index}>
          {sectionIndex.map(({ key, has }) => (
            <span
              key={key}
              role="button"
              tabIndex={0}
              className={`${s.indexItem} ${open[key] ? s.indexItemOpen : ""}`}
              onClick={() => toggleSection(key)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSection(key); } }}
              aria-expanded={open[key]}
            >
              <span className={`${s.indexMark} ${has ? s.indexMarkSet : ""}`} />
              {t(`aiConfig.models.idx_${key}`)}
            </span>
          ))}
        </span>
        <span className={s.metaSpacer} />
        <button type="button" className={s.metaLink} onClick={expandAll}>{t("aiConfig.models.expandAll")}</button>
        <button type="button" className={s.metaLink} onClick={toggleWhyAll}>
          {whyAll ? t("aiConfig.models.hideNotes") : t("aiConfig.models.allNotes")}
        </button>
      </div>

      <div className={s.body}>
        {((isComfy && !distributionAllows("comfyui")) || (form.translateFormat && !distributionAllows("sakura"))) &&
          <p role="status">{t("distribution.savedModelUnavailable")}</p>}
        {error && <div className={`${styles.errorNote} ${s.error}`}>{error}</div>}

        {/* ── 身份 — never folds ─────────────────────────────────────────────── */}
        <Section label={t("aiConfig.models.secIdentity")} open summary="" unset={false}>
          <Field label="Model ID" hint={t("aiConfig.models.briefModelId")} {...whyProps("mid", t("aiConfig.models.whyModelId"))}>
            {!existing && !isComfy && (
              <div className={s.fetchRow}>
                <button className={styles.fetchBtn} onClick={handleFetch} disabled={fetching || vertexExpress}>
                  {fetching ? t("aiConfig.models.fetching") : t("aiConfig.models.fetchBtn")}
                </button>
                <Select className={s.fetchSelect}
                  value=""
                  placeholder={t("aiConfig.models.prefill")}
                  ariaLabel={t("aiConfig.models.prefill")}
                  options={MODEL_PRESETS.filter((p) => (!vertexExpress || p.vendor === "Google")
                    && (!vertexNanoUnavailable || !isNanoBanana3(p.id)))
                    .map((p) => ({ value: p.id, label: p.name ?? p.id, group: p.vendor }))}
                  searchable
                  searchPlaceholder={t("ai.modelPicker.search")}
                  noResultsText={t("ai.modelPicker.noMatch")}
                  onChange={applyModelPreset} />
              </div>
            )}
            {vertexExpress && <Note text={t("aiConfig.providers.vertex.expressNoCatalog")} />}
            {vertexNanoUnavailable && (vertexNanoBlocked
              ? <div className={styles.errorNote} role="status">{vertexModelNote}</div>
              : <Note text={vertexModelNote} />)}
            {!existing && !isComfy && fetchedList.length > 0 && (
              <div className={s.fetchRow}>
                <Select className={s.fetchSelect}
                  value={form.modelId}
                  placeholder={t("aiConfig.models.selectOption")}
                  options={fetchedList.filter((m) => !vertexNanoUnavailable || !isNanoBanana3(m.id))
                    .map((m) => ({ value: m.id, label: m.name }))}
                  ariaLabel={t("aiConfig.models.selectOption")}
                  searchable
                  searchPlaceholder={t("ai.modelPicker.search", { defaultValue: "搜索模型…" })}
                  noResultsText={t("ai.modelPicker.noMatch", { defaultValue: "没有匹配的模型" })}
                  onChange={(v) => {
                    const m = fetchedList.find((x) => x.id === v);
                    if (!m) return;
                    setForm((f) => ({ ...f, modelId: m.id, name: m.name }));
                    applyCalibration(m.id);
                  }} />
              </div>
            )}
            <input className={inputCls(false, s.mono)} placeholder="deepseek-flash" value={form.modelId}
              onChange={(e) => setForm({ ...form, modelId: e.target.value })}
              onBlur={(e) => applyCalibration(e.target.value)} />
          </Field>
          <Field label={t("aiConfig.models.displayNameLabel")} hint={t("aiConfig.models.briefName")}>
            <input className={inputCls(false)} placeholder={t("aiConfig.models.phNameSame")} value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
        </Section>

        {/* ── 计费 ───────────────────────────────────────────────────────────── */}
        {/*
          价格不在这张表上，在组里（设计稿 05l 屏 1e）。这一节从「三格单价」
          变成「选一个组」：同一家十几个模型抄同一份价、改价要改十几处，那是
          这次改动要解决的问题本身。这个模型的历史用量一分不动——每一行都抄
          着当时的价（lib/ai/usageRow）。
        */}
        <Section
          label={t("aiConfig.models.secPricing")}
          open={open.price}
          onToggle={() => toggleSection("price")}
          summary={feeSummary(boundFeeGroup, feeWords)}
          unset={!boundFeeGroup}
        >
          <Field
            label={t("aiConfig.models.feeGroupLabel")}
            hint={feeHint}
            note={feeNote}
            noteTone={costReported ? "ok" : "faint"}
            warn={costPlatform && !costReported && !boundFeeGroup
              ? t("aiConfig.models.feeUnreportedWarn", { platform: costPlatformName })
              : undefined}
          >
            {/* 应用自己的下拉，不是原生 `<select>`：浏览器的弹出菜单没法主题化，
                而这个列表要按厂商分段、还要能搜。「未绑定」是一个 value 为空的
                **真选择**（不是 placeholder），所以它在列表里排第一。 */}
            <Select
              className={s.fieldSelect}
              value={form.feeGroupId}
              options={[
                { value: "", label: t("aiConfig.fees.unbound") },
                ...feeGroupOptions(
                  feeGroups,
                  (g) => `${g.name || t("aiConfig.fees.untitled")} — ${feeSummary(g, feeWords)}`,
                  t("aiConfig.fees.vendorNone"),
                ),
              ]}
              ariaLabel={t("aiConfig.models.feeGroupLabel")}
              searchable
              searchPlaceholder={t("aiConfig.fees.pickSearch")}
              noResultsText={t("aiConfig.fees.pickNoMatch")}
              onChange={(v) => setForm({ ...form, feeGroupId: v })}
            />
          </Field>
        </Section>

        {isRetrievalModel && <Section label={t("semantic.protocol")} open summary="" unset={false}>
          <Field label={t("semantic.protocol")} hint="">
            <Select className={s.fieldSelect} value={retrieval.format}
              options={Object.keys(RETRIEVAL_PATHS).filter((f) => isRerankFormat(f as RetrievalConfig["format"]) === (form.type === "rerank"))
                .map((value) => ({ value, label: t(`semantic.format.${value}`) }))}
              ariaLabel={t("semantic.protocol")} onChange={(value) => {
                const format = value as RetrievalConfig["format"];
                setRetrieval({ ...retrieval, format, path: RETRIEVAL_PATHS[format] });
              }} />
          </Field>
          <Field label={t("semantic.path")} hint={t("semantic.pathHint")}>
            <input aria-invalid={!validRetrievalPath(retrieval.path)} aria-describedby={!validRetrievalPath(retrieval.path) ? "retrieval-path-error" : undefined} aria-label={t("semantic.path")} className={inputCls(false)} value={retrieval.path} onChange={(e) => setRetrieval({ ...retrieval, path: e.target.value })} />
            {!validRetrievalPath(retrieval.path) && <p id="retrieval-path-error" className={styles.errorNote} role="status">{t("semantic.invalidPath")}</p>}
          </Field>
          {form.type === "embedding" && <>
            <Field label={t("semantic.queryPrefix")} hint="">
              <input aria-label={t("semantic.queryPrefix")} className={inputCls(false)} value={retrieval.queryPrefix ?? ""} onChange={(e) => setRetrieval({ ...retrieval, queryPrefix: e.target.value })} />
            </Field>
            <Field label={t("semantic.documentPrefix")} hint="">
              <input aria-label={t("semantic.documentPrefix")} className={inputCls(false)} value={retrieval.documentPrefix ?? ""} onChange={(e) => setRetrieval({ ...retrieval, documentPrefix: e.target.value })} />
            </Field>
          </>}
        </Section>}

        {/* ── Text-model sections: 限额 / 思考 / 能力 / 采样 ──────────────────── */}
        <Fold open={isTextLike}>
          <Section
            label={t("aiConfig.models.secLimits")}
            open={open.limits}
            onToggle={() => toggleSection("limits")}
            summary={limitsHas ? limitsSum
              : limitsFollow ? t("aiConfig.models.secLimitsFollow", { items: limitsFollow }) : t("aiConfig.models.secLimitsUnset")}
            unset={!limitsHas}
          >
            <Field label={t("aiConfig.models.ctxLabel")} sub={t("aiConfig.models.unitTokens")}
              hint={t("aiConfig.models.briefCtx")} {...whyProps("ctx", t("aiConfig.models.contextSizeHint"))}
              {...sourceNote(parsedCtx, probed.ctx, facts && contextNote(t, facts.contextSize, valueSource))}>
              <TokenLimitControl value={form.contextSize} max={MAX_CONTEXT_SIZE} fallback={ctxTable}
                label={t("aiConfig.models.ctxLabel")}
                onChange={(contextSize) => { contextEdited.current = true; setForm({ ...form, contextSize }); }} />
            </Field>
            <Field label={t("aiConfig.models.maxOutLabel")} scope={routeScope} sub={t("aiConfig.models.unitTokens")}
              hint={t("aiConfig.models.briefMaxOut")} {...whyProps("maxOut", t("aiConfig.models.maxOutputHint"))}
              {...sourceNote(parsedOut, probed.out, facts && maxOutputNote(t, facts.maxOutput, valueSource))}>
              <TokenLimitControl value={form.maxOutput} max={MAX_OUTPUT_SIZE} fallback={outTable}
                label={t("aiConfig.models.maxOutLabel")}
                onChange={(maxOutput) => { markRouteEdit("maxOutput"); setForm({ ...form, maxOutput }); }} />
            </Field>
            <Field label={t("aiConfig.models.probeLabel")} scope={routeScope} hint={t("aiConfig.models.briefProbe")}>
              {!vertexNanoBlocked && <ModelProbePanel
                providerId={providerId}
                route={route}
                modelId={form.modelId}
                // What is known about this model — typed, the platform's row,
                // the catalog — sizes the probe's search and its cost estimate.
                // Not the app-wide default: it says nothing about this model.
                contextSize={String(modelOwn(facts?.contextSize.inForce) ?? "")}
                maxOutput={String(modelOwn(facts?.maxOutput.inForce) ?? "")}
                priceIn={form.priceIn}
                priceOut={form.priceOut}
                onApply={(v) => {
                  // Only overwrite a field the probe actually resolved — a run that
                  // learned nothing about output length must leave that value alone.
                  setForm((f) => ({
                    ...f,
                    contextSize: v.contextSize !== undefined ? formatTokenLimit(v.contextSize) : f.contextSize,
                    maxOutput: v.maxOutput !== undefined ? formatTokenLimit(v.maxOutput) : f.maxOutput,
                  }));
                  setProbed({ at: v.probedAt, ctx: v.contextSize, out: v.maxOutput });
                }}
              />}
              {/* A row probed before the values were kept alongside: the date
                  is all that is known, so it is said here rather than on a field. */}
              {probed.at && probed.ctx === undefined && probed.out === undefined && (
                <Note text={t("aiConfig.probe.probedAt", { date: new Date(probed.at).toLocaleString() })} tone="ok" />
              )}
            </Field>
            {/* Each route's category, window and cap with its source — the
                current route's are the fields above; the others' come from
                their parked fields (设计稿 P6 界面 屏 3a). */}
            {route && multiRoute && (
              <ValueFactMatrix label={t("aiConfig.models.valueMatrixLabel")} routes={channelRoutes} current={route}
                wireFor={routeWire} modelId={form.modelId.trim()} contextSize={parsedCtx || undefined} upstreamPrefixes={channel?.upstreamPrefixes}
                valuesFor={(f) => (f === route
                  ? { thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory, maxOutput: parsedOut || undefined }
                  : { thinkingCategory: parked[f]?.thinkingCategory, maxOutput: parked[f]?.maxOutput })} />
            )}
          </Section>

          <Section
            label={t("aiConfig.models.secThinking")}
            scope={routeScope}
            open={open.think}
            onToggle={() => toggleSection("think")}
            summary={thinkHas ? thinkSum
              : t("aiConfig.models.secThinkingUnset", { cat: facts ? t(facts.thinkingCategory.table.value.labelKey) : "" })}
            unset={!thinkHas}
          >
            {/* Which thinking-parameter category this model uses — a per-vendor
                preset carrying its own legal effort menu. The parameter changed
                between generations and between compat vendors, and on a relay
                the model id is free text, so it can't be derived — the author
                declares it. 自动 · 关闭 are pinned first, then the family's
                presets wrap freely (设计稿 05c · 问题 7). */}
            {provider && categoryChoices && formCategory && (
              <Field label={t("aiConfig.models.catLabel")} hint={t("aiConfig.models.briefCat")}
                {...whyProps("cat", form.thinkingCategory === "auto"
                  ? t("aiConfig.models.thinkingCatAutoHint")
                  : t(THINKING_CATEGORIES[form.thinkingCategory].hintKey))}
                {...sourceNote(0, undefined, facts && categoryNote(t, facts.thinkingCategory, valueSource))}>
                <div className={s.chips}>
                  {(["auto", "off", ...categoryChoices] as (ThinkingCategoryId | "auto")[]).map((c, i) => (
                    <Fragment key={c}>
                      {i === 2 && <ChipDivider />}
                      <DashChip
                        label={c === "auto" ? t("aiConfig.models.thinkingCatAuto") : t(THINKING_CATEGORIES[c].labelKey)}
                        active={form.thinkingCategory === c}
                        auto={c === "auto"}
                        onClick={() => {
                          markRouteEdit("thinkingCategory");
                          setForm((f) => ({
                            ...f,
                            thinkingCategory: c,
                            // A stale `medium` can't survive onto e.g. a GLM model (low/high/max only).
                            reasoningEffort: effortForCategory(c === "auto" ? facts?.thinkingCategory.table.value : THINKING_CATEGORIES[c], f.reasoningEffort),
                          }));
                        }}
                      />
                    </Fragment>
                  ))}
                </div>
              </Field>
            )}

            {/* The depth dial, rendered from the selected category's own menu:
                level chips (its `menu`), or on/off for a switch-style category,
                each with 跟随默认 pinned first as the dashed "send nothing".
                Budget-only categories (Claude extended) carry their depth in the
                token field below, so they show no dial here. */}
            <Fold open={showEffortDial}>
              {formCategory && (
                <Field label={t("aiConfig.models.effortLabel")} hint={t("aiConfig.models.briefEffort")}
                  {...whyProps("effort", t("aiConfig.models.reasoningEffortHint"))}>
                  <div className={s.chips}>
                    <DashChip
                      label={t("aiConfig.models.reasoningEffortDefault")}
                      active={form.reasoningEffort === "default"}
                      auto
                      onClick={() => setForm({ ...form, reasoningEffort: "default" })}
                    />
                    {isOnOffCategory(formCategory) ? (
                      <>
                        <DashChip
                          label={t("aiConfig.models.reasoningEffortOn")}
                          active={thinkingIsOn(formCategory, form.reasoningEffort)}
                          onClick={() => setForm({
                            ...form,
                            reasoningEffort: onEffort(formCategory) ?? ("default" as ReasoningEffort),
                          })}
                        />
                        <DashChip
                          label={t("aiConfig.models.reasoningEffortOff")}
                          active={form.reasoningEffort === "off"}
                          onClick={() => setForm({ ...form, reasoningEffort: "off" })}
                        />
                      </>
                    ) : (
                      effortMenuForDisplay(formCategory, effortMenuOnWire(formCategory.menu, curWire, capModel, catalogId)).map((e) => (
                        <DashChip
                          key={e}
                          label={effortLabel(e)}
                          active={effortForDisplay(formCategory, form.reasoningEffort) === e}
                          onClick={() => setForm({ ...form, reasoningEffort: e })}
                        />
                      ))
                    )}
                  </div>
                </Field>
              )}
            </Fold>

            {/* Token budget, only for a budget-shape category (Claude extended,
                Qwen). Placeholder shows the default the adapter uses when blank. */}
            <Fold open={showBudget}>
              {formCategory?.budget && (
                <Field label={t("aiConfig.models.budgetLabel")} sub={t("aiConfig.models.unitTokens")}
                  hint={t("aiConfig.models.briefBudget")} {...whyProps("budget", t("aiConfig.models.thinkingBudgetHint"))}>
                  <div className={s.numRow}>
                    <input
                      className={inputCls(thinkingBudget === undefined, s.num)}
                      type="number"
                      min={formCategory.budget.min}
                      max={formCategory.budget.max}
                      step="256"
                      placeholder={t("aiConfig.models.phBudgetDefault")}
                      value={form.thinkingBudget}
                      onChange={(e) => setForm({ ...form, thinkingBudget: e.target.value })}
                    />
                  </div>
                </Field>
              )}
            </Fold>
          </Section>

          {onRelay && (
            <UpstreamSection
              open={open.upstream}
              onToggle={() => toggleSection("upstream")}
              choice={relayUpstream}
              onChoice={setRelayUpstream}
              resolved={resolvedUpstream}
              followed={followedUpstream}
              modelId={form.modelId}
            />
          )}

          <Section
            label={t("aiConfig.models.secCaps")}
            open={open.caps}
            onToggle={() => toggleSection("caps")}
            summary={capsNames.length ? capsNames.join(" · ") : t("aiConfig.models.secCapsUnset")}
            unset={capsNames.length === 0}
          >
            {/* Tools the endpoint runs itself — which ones is the provider's
                platform's call, per family (lib/ai/platforms.ts; DashScope's
                enable_search / Responses built-ins, the protocol-native
                web_search elsewhere), and off by default: it is
                a standing permission for the model to reach the open web on
                every request, which is the author's call to make rather than
                something a model quietly gains. Extraction is shown only where
                the wire can spell it, and is tied to search both ways — the
                endpoint refuses it alone (normalizeServerTools). */}
            {/* Four groups (设计稿 05c 屏 2d ③): what the endpoint runs · what
                goes in · what comes out · what narrows the model to one use.
                The standing-grant sentence is the tools group's head, said
                once instead of under every switch. */}
            <Fold open={(!!toolWire && hasAnyServerTool(toolWire)) || shownServerTools.length > 0 || matrixTools.length > 0}>
              <Subhead label={t("aiConfig.models.capsGroupTools")} hint={t("aiConfig.models.briefTools")} />
              {/* Offered ids, plus any switched on that this wire can't send
                  (shownServerTools). The code interpreter is per model id
                  (the code_interpreter cells in lib/ai/capabilities): an id
                  measured refusing it gets no switch, one never measured gets
                  the switch and says so. */}
              {shownServerTools.map((id) => (
                <ToggleField
                  key={id}
                  title={t("aiConfig.models.serverToolsToggle", { tool: t(`aiConfig.models.serverTool_${id}`) })}
                  hint={!offersServerTool(id)
                    // Three reasons, said apart: the relay's upstream drops
                    // it, the platform has no spelling, or it has one this
                    // model id doesn't run (the code interpreter's per-model gate).
                    ? upstreamRefuses(toolWire, id) ?? t(toolWire && hasCapability(id, toolWire)
                      ? "aiConfig.models.serverToolNotForModel"
                      : "aiConfig.models.serverToolNotSent", { platform: platformName, model: form.modelId.trim() })
                    : unmeasuredToolHint(id)}
                  on={serverTools.includes(id)}
                  onChange={(next) =>
                    setServerTools((cur) => {
                      const rest = cur.filter((x) => x !== id);
                      if (next) return id === "web_extractor" ? [...rest.filter((x) => x !== "web_search"), "web_search", id] : [...rest, id];
                      return id === "web_search" ? rest.filter((x) => x !== "web_extractor") : rest;
                    })
                  }
                  {...(id === "web_extractor"
                    ? whyProps("extract", t(EXTRACT_HINT_KEY[family ?? "anthropic"]))
                    : id === "web_search_image"
                      ? whyProps("imgText", t("aiConfig.models.serverToolsHintWebSearchImage"))
                      : id === "image_search"
                        ? whyProps("imgImage", t("aiConfig.models.serverToolsHintImageSearch"))
                        : id === "code_interpreter"
                          ? whyProps("code", t(CODE_HINT_KEY[family ?? "anthropic"]))
                          : whyProps("tools", t(SEARCH_HINT_KEY[family ?? "anthropic"])))}
                />
              ))}
              {/* 可用性矩阵 (屏 05): the switches above are the author's grant,
                  the same on every route; whether a route can *say* each one is
                  the platform's, per route. The current route's column is the
                  one the switches' hints speak for. */}
              {route && (
                <CapabilityMatrix label={t("aiConfig.models.matrixLabel")} ids={matrixTools}
                  rowLabel={(id) => t(`aiConfig.models.serverTool_${id}`)} {...matrixProps(route)} />
              )}
            </Fold>

            {/* Whole-PDF input (Chat Completions `file` / Responses `input_file`).
                Family-gated like the category chips above: Anthropic and Gemini
                have no mapping for the part here, so showing the switch there
                would promise a subagent that refuses at run time. */}
            <Fold open={pdfWire || vlHiResWire || pdfInput || (videoInput && canSeeImages(form))}>
              <Subhead label={t("aiConfig.models.capsGroupInput")} />
            </Fold>
            {/* Shown where the wire has a spelling, and also where it doesn't
                but the model declares it — the declaration is the model's and
                outlives a route switch, so it must stay visible (and able to be
                turned off), with the reason it isn't sent here. */}
            <Fold open={pdfWire || pdfInput}>
              <ToggleField
                title={t("aiConfig.models.pdfInputLabel")}
                hint={pdfWire
                  ? t("aiConfig.models.briefPdf")
                  : notSentHint("pdfInput", capModel)}
                on={pdfInput}
                onChange={(value) => { mediaEdited.current.pdf = true; setPdfInput(value); }}
                {...whyProps("pdf", t("aiConfig.models.pdfInputHint"))}
              />
            </Fold>

            {/* DashScope `vl_high_resolution_images` — only for a model that
                reads pictures, on the one family whose adapter sends it. */}
            <Fold open={vlHiResWire}>
              <ToggleField
                title={t("aiConfig.models.vlHiResLabel")}
                hint={t("aiConfig.models.briefVlHiRes")}
                on={vlHighResolution}
                onChange={setVlHighResolution}
                {...whyProps("vlHiRes", t("aiConfig.models.vlHiResHint"))}
              />
            </Fold>

            {/* Video clips as chat @-attachments — same gate as the hi-res
                switch. The fps field appears under it when on; empty = dashed
                = no `fps` on the part = the endpoint's own ≈2. */}
            <Fold open={videoWire || (videoInput && canSeeImages(form))}>
              <ToggleField
                title={t("aiConfig.models.videoInputLabel")}
                hint={videoWire ? t("aiConfig.models.briefVideo") : notSentHint("videoInput", { type: form.type })}
                on={videoInput}
                onChange={setVideoInput}
                {...whyProps("video", t("aiConfig.models.videoInputHint"))}
              />
            </Fold>
            <Fold open={videoFpsWire && videoInput}>
              <Field label={t("aiConfig.models.videoFpsLabel")} hint={t("aiConfig.models.briefVideoFps")}
                {...whyProps("videoFps", t("aiConfig.models.videoFpsHint"))}>
                <div className={s.numRow}>
                  <input
                    className={inputCls(videoFpsText.trim() === "", s.num)}
                    type="number" min={MIN_VIDEO_FPS} max={MAX_VIDEO_FPS} step="0.5"
                    placeholder={t("aiConfig.models.phNotSent")}
                    value={videoFpsText}
                    onChange={(e) => setVideoFpsText(e.target.value)}
                    aria-label={t("aiConfig.models.videoFpsLabel")}
                  />
                </div>
              </Field>
            </Fold>
            {route && (
              <CapabilityMatrix label={t("aiConfig.models.matrixLabelInput")} ids={matrixInput}
                rowLabel={(id) => t(MATRIX_ROW_KEY[id] ?? id)} {...matrixProps(route)} />
            )}

            {/* How this model is asked for JSON on a structured task
                (lib/ai/jsonMode.ts). Only the modes this family can honour are
                offered; on Anthropic that is 自动 · 关闭, and the hint says why
                rather than the row hiding. The note under 自动 shows what it
                resolves to, same as the thinking category's. */}
            <Subhead label={t("aiConfig.models.capsGroupOutput")} />
            <Field label={t("aiConfig.models.soLabel")} scope={routeScope} hint={soHint} {...soNote}
              {...whyProps("so", t("aiConfig.models.whySo"))}>
              <div className={s.chips}>
                <DashChip
                  label={t("aiConfig.models.soAuto")}
                  active={form.structuredOutput === "auto"}
                  auto
                  onClick={() => setForm({ ...form, structuredOutput: "auto" })}
                />
                {soChoices.map((m) => (
                  <DashChip
                    key={m}
                    label={t(SO_LABEL_KEY[m])}
                    active={form.structuredOutput === m}
                    onClick={() => setForm({ ...form, structuredOutput: m })}
                  />
                ))}
              </div>
            </Field>
            {route && (
              <CapabilityMatrix label={t("aiConfig.models.matrixLabelOutput")} ids={matrixOutput}
                rowLabel={(id) => t(MATRIX_ROW_KEY[id] ?? id)} {...matrixProps(route)} />
            )}

            {/* Dedicated translation models (Sakura). Family-gated for the same
                reason as the PDF switch — they are served by local
                OpenAI-compatible endpoints and nothing else — and Text-only
                (屏 2d ④): Sakura is a text model, and on a multimodal / vision
                row the declaration would also take it out of the vision
                subagent's candidates.

                This is the one control in this drawer that takes a capability
                *away*: a model declared here is a fixed 日→中 function that does
                not read instructions, so it stops being offered as the main
                model or as any other subagent's model. The warning has to say
                so — an author who ticks it and then cannot find their model in
                the chat picker would otherwise read that as a bug. */}
            <Fold open={translateWire && (distributionAllows("sakura") || !!form.translateFormat)}>
              <Subhead label={t("aiConfig.models.capsGroupDedicated")} hint={t("aiConfig.models.capsGroupDedicatedHint")} />
              <Field label={t("aiConfig.models.translateLabel")} hint={t("aiConfig.models.briefTranslate")}
                warn={form.translateFormat ? t("aiConfig.models.translateFormatHintOn") : undefined}>
                <div className={s.chips}>
                  <DashChip
                    label={t("aiConfig.models.translateFormatNone")}
                    active={form.translateFormat === ""}
                    auto
                    onClick={() => setForm({ ...form, translateFormat: "" })}
                  />
                  {TRANSLATE_FORMATS.map((f) => (
                    <DashChip
                      key={f}
                      label={t(`aiConfig.models.translateFormat_${f}`)}
                      active={form.translateFormat === f}
                      onClick={() => setForm({ ...form, translateFormat: f })}
                    />
                  ))}
                </div>
              </Field>
            </Fold>

          </Section>

          <Section
            label={t("aiConfig.models.secSampling")}
            open={open.samp}
            onToggle={() => toggleSection("samp")}
            summary={sampHas ? sampSum : t("aiConfig.models.secSamplingUnset")}
            unset={!sampHas}
          >
            {/* Sampling temperature — shown only where the adapter can actually
                send it: the Messages API accepts temperature 1 alone while
                thinking is on, so a thinking Anthropic model would render a
                control that does nothing. Any stored value survives while the
                row is folded, so flipping the category back brings it out
                unchanged. Empty = dashed + 不发; 0 = solid + 确定性, because the
                two used to look the same and mean opposite things — except
                where the endpoint reads 0 as unset (`zeroIsUnset`): no tag,
                and the line under the field says so instead of calling 0
                deterministic. */}
            <Fold open={temperatureReaches}>
              <Field label={t("aiConfig.models.tempLabel")} scope={routeScope}
                hint={t(zeroIsUnset ? "aiConfig.models.briefTempZeroUnset" : "aiConfig.models.briefTemp")}
                {...whyProps("temp", t("aiConfig.models.temperatureHint"))}>
                <div className={s.numRow}>
                  <input
                    className={inputCls(form.temperature.trim() === "", s.num)}
                    type="number" min="0" max={MAX_TEMPERATURE} step="0.1"
                    placeholder={t("aiConfig.models.phNotSent")}
                    value={form.temperature}
                    onChange={(e) => setForm({ ...form, temperature: e.target.value })}
                    aria-label={t("aiConfig.models.tempLabel")}
                  />
                  {temperature === 0 && !zeroIsUnset && <span className={s.tag}>{t("aiConfig.models.tempDeterministic")}</span>}
                </div>
              </Field>
            </Fold>
            <Fold open={verbosityWire}>
              <Field label={t("aiConfig.models.verbosityLabel")} scope={routeScope} hint={t("aiConfig.models.briefVerbosity")}
                {...whyProps("verb", t("aiConfig.models.verbosityHint"))}>
                <div className={s.chips}>
                  <DashChip
                    label={t("aiConfig.models.verbosityAuto")}
                    active={form.textVerbosity === "auto"}
                    auto
                    onClick={() => setForm({ ...form, textVerbosity: "auto" })}
                  />
                  {TEXT_VERBOSITIES.map((v) => (
                    <DashChip
                      key={v}
                      label={t(`aiConfig.models.verbosity_${v}`)}
                      active={form.textVerbosity === v}
                      onClick={() => setForm({ ...form, textVerbosity: v })}
                    />
                  ))}
                </div>
              </Field>
            </Fold>
            <Field label={t("aiConfig.models.prefixLabelShort")} hint={t("aiConfig.models.briefPrefix")}>
              <textarea
                className={inputCls(form.prefix.trim() === "", s.textarea)}
                rows={4}
                placeholder={t("aiConfig.models.phNoPrefix")}
                value={form.prefix}
                onChange={(e) => setForm({ ...form, prefix: e.target.value })}
              />
            </Field>
          </Section>
        </Fold>

        {/* ── 转写 — replaces the four text sections for an Audio ASR model ── */}
        {/* Transcription endpoint (设计稿 02f 屏 1b; its own section since 05c
            屏 2d ②). The row became a transcription model by its type chip,
            which also pre-filled the id and name; this only picks which
            endpoint it speaks. */}
        <Fold open={isAsrModel}>
          <Section
            label={t("aiConfig.models.secAsr")}
            open={open.asr}
            onToggle={() => toggleSection("asr")}
            summary={t(`aiConfig.models.asrFormat_${asrFormatNow}`)}
            unset={false}
          >
            <Field label={t("aiConfig.models.asrLabel")} hint={t("aiConfig.models.briefAsr")} warn={asrWarn}>
              <div className={s.chips}>
                {ASR_FORMATS.map((f) => (
                  <DashChip
                    key={f}
                    label={t(`aiConfig.models.asrFormat_${f}`)}
                    active={asrFormatNow === f}
                    onClick={() => {
                      // The format decides the path, so it also decides the
                      // sensible id: an id / name still at the other endpoint's
                      // default (or empty) follows the switch; one the author
                      // typed stays, and the warning above says if it no
                      // longer fits.
                      const nameOf = (x: AsrFormat) =>
                        t(x === "dashscope-sync" ? "aiConfig.models.asrDefaultNameSync" : "aiConfig.models.asrDefaultName");
                      const idIsDefault = !form.modelId || form.modelId === ASR_DEFAULT_MODEL_ID[asrFormatNow];
                      const nameIsDefault = !form.name || form.name === nameOf(asrFormatNow);
                      setForm({
                        ...form,
                        asrFormat: f,
                        modelId: idIsDefault ? ASR_DEFAULT_MODEL_ID[f] : form.modelId,
                        name: nameIsDefault ? nameOf(f) : form.name,
                      });
                    }}
                  />
                ))}
              </div>
            </Field>
          </Section>
        </Fold>

        {/* ── 出图 — replaces the four text sections for an image model ────── */}
        <Fold open={isImageModel}>
          <Section
            label={t("aiConfig.models.secImage")}
            open={open.image}
            onToggle={() => toggleSection("image")}
            summary={imageHas ? imageSum : t("aiConfig.models.secImageUnset")}
            unset={!imageHas}
          >
            {imagePreset?.contextSize && <Note text={limitsSum || limitsFollow} tone="faint" />}
            {imageThinking && (
              <Field label={t(imageRoute === "images-api" ? "aiConfig.models.imageComplexity" : "aiConfig.models.effortLabel")}
                hint={imageThinking.length ? "" : t("aiConfig.models.imageThinkingAutomatic")}>
                {imageThinking.length > 0 && <div className={s.chips}>
                  <DashChip label={t("aiConfig.models.reasoningEffortDefault")} auto
                    active={form.reasoningEffort === "default"}
                    onClick={() => setForm({ ...form, reasoningEffort: "default" })} />
                  {imageThinking.map((level) => (
                    <DashChip key={level} label={effortLabel(level)}
                      active={form.reasoningEffort === level}
                      onClick={() => setForm({ ...form, reasoningEffort: level })} />
                  ))}
                </div>}
              </Field>
            )}
            {/* Cloud parameter dialects mean nothing to a local workflow — the
                free-form sizes list is comfyui's whole vocabulary. */}
            <Fold open={!isComfy}>
              <Field label={t("aiConfig.models.capsDialectLabel")} hint={t("aiConfig.models.capsFamilyEffective", { family: effectiveDialect ? t(DIALECT_LABEL_KEY[effectiveDialect]) : t("aiConfig.models.capsDialectGeneric") })}
                {...whyProps("dialect", t("aiConfig.models.capsDialectHint"))}>
                <Select className={s.fieldSelect} value={form.capsDialect}
                  options={[
                    { value: "", label: t("aiConfig.models.capsFamilyAuto") },
                    { value: "generic", label: t("aiConfig.models.capsDialectGeneric") },
                    { value: "nanobanana-3", label: t("aiConfig.models.capsDialectNanobanana3"), disabled: vertexNanoUnavailable },
                    { value: "nanobanana-2", label: t("aiConfig.models.capsDialectNanobanana2") },
                    { value: "nanobanana", label: t("aiConfig.models.capsDialectNanobanana") },
                    { value: "gpt-image-2", label: t("aiConfig.models.capsDialectGptImage2") },
                    { value: "gpt-image-2.5", label: t("imageOutput.gpt25") },
                    { value: "grok-imagine", label: t("imageOutput.grok") },
                    { value: "wan2.7", label: t("aiConfig.models.capsDialectWan27") },
                    { value: "qwen-image", label: t("aiConfig.models.capsDialectQwenImage") },
                    { value: "seedream-5-pro", label: t("aiConfig.models.capsDialectSeedream5Pro") },
                    { value: "seedream-5-lite", label: t("aiConfig.models.capsDialectSeedream5Lite") },
                    { value: "seedream-4", label: t("aiConfig.models.capsDialectSeedream4") },
                  ]}
                  ariaLabel={t("aiConfig.models.capsDialectLabel")}
                  onChange={(v) => {
                    setForm((f) => ({
                      ...f,
                      capsDialect: v as ImageDialect | "",
                      imageOutput: { overrides: undefined, defaults: undefined },
                    }));
                    // Every declared dialect belongs to models that take input
                    // images (Nano Banana natively, GPT-Image via /images/edits,
                    // Wan up to 9 refs) — seed the capability so the common
                    // case needs no thought.
                    setImageOptions(o => ({ responsesModel: o.responsesModel }));
                    const chosen = v || inferImageFamily(form.modelId);
                    if (chosen) setCapsEdit(chosen !== "generic");
                  }} />
              </Field>
            </Fold>
            <Field label={t("aiConfig.models.capsRouteLabel")} hint={t("aiConfig.models.capsRouteEffective", { route: t(ROUTE_LABEL_KEY[draftRoute(provider?.apiStandard, imageDraft) ?? ""]) })}
              {...whyProps("route", t("aiConfig.models.capsRouteHint"))}>
              <Select className={s.fieldSelect} value={form.capsRoute}
                options={[
                  { value: "", label: t("aiConfig.models.capsRouteAuto") },
                  { value: "images-api", label: t("aiConfig.models.capsRouteImages") },
                  { value: "chat", label: t("aiConfig.models.capsRouteChat") },
                  { value: "gemini", label: t("aiConfig.models.capsRouteGemini") },
                  { value: "dashscope", label: t("aiConfig.models.capsRouteDashscope") },
                  { value: "ark", label: t("aiConfig.models.capsRouteArk") },
                  { value: "responses", label: t("aiConfig.models.capsRouteResponses") },
                  { value: "minimax", label: t("aiConfig.models.capsRouteMinimax") },
                  { value: "midjourney", label: t("aiConfig.models.capsRouteMidjourney") },
                  // Behind the Beta flag — but a model already declared onto
                  // this route keeps its option, so flipping the flag off never
                  // turns an imported workflow into unviewable dead data.
                  ...(isComfyUiEnabled() || form.capsRoute === "comfyui"
                    ? [{ value: "comfyui", label: t("aiConfig.models.capsRouteComfyui") }]
                    : []),
                ]}
                ariaLabel={t("aiConfig.models.capsRouteLabel")}
                onChange={(capsRoute) => {
                  // Seed the conventions of the route the pictures now go to —
                  // the effective one, so 自动 on the native route counts as
                  // DashScope and picking it explicitly there changes nothing.
                  const seed = routeSeed(
                    { standard: provider?.apiStandard, ...imageDraft },
                    { standard: provider?.apiStandard, ...imageDraft, route: capsRoute as ImageRoute | "" },
                    form.capsSizes,
                  );
                  const seedSizes = seed.sizes;
                  setForm((f) => ({ ...f, capsRoute, ...(seedSizes !== undefined ? { capsSizes: seedSizes } : {}) }));
                  if (seed.edit) setCapsEdit(true);
                }} />
            </Field>
            <Fold open={form.capsRoute === "responses"}>
              <Field label={t("aiConfig.models.imageDriver")} hint="">
                <Combobox className={s.fieldSelect} suggestions={[]} value={imageOptions.responsesModel ?? ""}
                  onChange={responsesModel => setImageOptions(o => ({ ...o, responsesModel }))} />
              </Field>
            </Fold>
            <Fold open={!!imageOptions.stream || form.capsRoute === "responses" || ["gpt-image-2", "gpt-image-2.5", "seedream-5-lite", "seedream-4"].includes(effectiveDialect ?? "")}>
              <ToggleField hint="" title={t("aiConfig.models.imageStream")} on={imageOptions.stream ?? false}
                onChange={stream => setImageOptions(o => ({ ...o, stream }))} />
            </Fold>
            <Fold open={effectiveDialect?.startsWith("seedream-") ?? false}>
              <Field label={t("aiConfig.models.imageTaskMode")} hint="">
                <Select className={s.fieldSelect} value={imageOptions.seedreamMode ?? "single"}
                  options={[{ value: "single", label: t("aiConfig.models.imageSingle") },
                    ...(effectiveDialect === "seedream-5-pro" ? [{ value: "layers", label: t("aiConfig.models.imageLayers") }]
                      : [{ value: "group", label: t("aiConfig.models.imageGroup") }])]}
                  onChange={seedreamMode => setImageOptions(o => ({ ...o, seedreamMode: seedreamMode as "single" | "group" | "layers" }))} />
              </Field>
              <Fold open={effectiveDialect === "seedream-5-lite" || !!imageOptions.webSearch}>
                <ToggleField hint="" title={t("aiConfig.models.imageSearch")} on={imageOptions.webSearch ?? false}
                  onChange={webSearch => setImageOptions(o => ({ ...o, webSearch }))} />
              </Fold>
            </Fold>
            {provider && <ImageTaskRecovery endpoint={provider.baseUrl} modelId={form.modelId} />}
            {/* PR1 of the comfyui route cannot take input images — the
                declaration is forced false on save, so the switch would lie. */}
            <Fold open={!isComfy}>
              <ToggleField
                title={t("aiConfig.models.capsEditLabel")}
                hint={t("aiConfig.models.briefEdit")}
                on={capsEdit}
                onChange={setCapsEdit}
                {...whyProps("edit", t("aiConfig.models.capsEditHint"))}
              />
            </Fold>
            {/* A declared dialect knows its sizes — the free-form list only
                exists for the generic case, so it folds rather than compete.
                comfyui is always generic: a stored dialect is ignored there. */}
            <Fold open={!effectiveDialect || effectiveDialect === "generic" || isComfy}>
              <Field label={t("aiConfig.models.capsSizesLabel")} hint={t("aiConfig.models.briefSizes")}>
                <input className={inputCls(sizes.length === 0, s.mono)} placeholder={t("aiConfig.models.phNoSize")}
                  value={form.capsSizes}
                  onChange={(e) => setForm({ ...form, capsSizes: e.target.value })} />
              </Field>
            </Fold>
            <ImageOutputFields dialect={isComfy ? undefined : effectiveDialect}
              value={form.imageOutput} onChange={(imageOutput) => setForm((f) => ({ ...f, imageOutput: { overrides: imageOutput.overrides, defaults: imageOutput.defaults } }))} />
            <Fold open={asyncShown}>
              <ToggleField
                title={t("aiConfig.models.capsAsyncLabel")}
                hint={t("aiConfig.models.briefAsync")}
                on={capsAsync}
                onChange={setCapsAsync}
                {...whyProps("async", t("aiConfig.models.capsAsyncHint"))}
              />
            </Fold>
            <Fold open={isComfy}>
              <Field label={t("aiConfig.models.comfyWorkflowLabel")} hint={t("aiConfig.models.briefComfy")}
                {...whyProps("comfy", t("aiConfig.models.comfyWorkflowHint"))}
                {...(comfyError ? { warn: comfyError } : {})}>
                <div className={s.comfyRow}>
                  <button className={styles.fetchBtn} onClick={handleImportWorkflow}>
                    {comfyWorkflow
                      ? t("aiConfig.models.comfyReimportBtn")
                      : t("aiConfig.models.comfyImportBtn")}
                  </button>
                  <span className={s.comfySum}>
                    {comfyWorkflow ? comfySummary() : t("aiConfig.models.comfyNotImported")}
                  </span>
                </div>
              </Field>
            </Fold>
          </Section>
        </Fold>
      </div>

      {/* 「将发送」 — what this row adds to a request, in the wire's own words.
          Empty is a statement too: only model + messages. */}
      <div className={s.wire}>
        <span className={s.wireLabel}>{t("aiConfig.models.willSend")}</span>
        {wire.length === 0 ? (
          <span className={s.wireEmpty}><span className={s.dashMark} />{t(isRetrievalModel ? "semantic.invalidEndpoint" : "aiConfig.models.willSendEmpty")}</span>
        ) : (
          wire.map((w) => (
            <span key={w.key} className={s.wireItem}>
              {w.scope === "prefix"
                ? `${w.key} ${t("aiConfig.models.wirePrefix")}`
                : `${w.key} ${w.value}`}
              {w.scope === "structured" && <span className={s.wireScope}> · {t("aiConfig.models.wireStructuredScope")}</span>}
              {w.scope === "video" && <span className={s.wireScope}> · {t("aiConfig.models.wireVideoScope")}</span>}
            </span>
          ))
        )}
      </div>

      <div className={hub.drawerFoot}>
        <span className={hub.escHint}>{t("aiConfig.hub.escToClose")}</span>
        <span className={hub.footSpacer} />
        <button className={styles.btnSecondary} onClick={onClose}>{t("aiConfig.models.cancel")}</button>
        <button className={styles.btnPrimary} onClick={() => void handleSave()} disabled={parseTokenLimit(form.contextSize, MAX_CONTEXT_SIZE) === null || parseTokenLimit(form.maxOutput, MAX_OUTPUT_SIZE) === null || !form.modelId.trim() || saving || vertexNanoBlocked || (isRetrievalModel && !validRetrievalPath(retrieval.path))}>
          {saving
            ? (existing ? t("aiConfig.models.editing") : t("aiConfig.models.saving"))
            : (existing ? t("aiConfig.models.edit") : t("aiConfig.models.add"))}
        </button>
      </div>
      {retrievalWarning && <ConfirmDialog
        title={t("semantic.modelChangeTitle")}
        message={retrievalWarning}
        confirmLabel={t("aiConfig.models.edit")}
        onConfirm={() => void handleSave(true)}
        onClose={() => setRetrievalWarning(null)}
      />}
    </div>
  );
}
