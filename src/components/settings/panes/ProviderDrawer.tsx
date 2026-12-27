import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X, Check, AlertCircle } from "lucide-react";
import { useAiStore } from "../../../stores/aiStore";
import { feeSummary } from "../../../lib/ai/feeGroupLabel";
import { feeGroupOptions } from "../../../lib/ai/feeGroupList";
import { useFeeLabelWords } from "./feeWords";
import type { Model, Provider } from "../../../lib/ai/configDb";
import { authModesFor, type AuthMode, type ProtocolFamily } from "../../../lib/ai/types";
import { anthropicUrl, defaultBaseFor, geminiInteractionsUrl, geminiUrl, nativeUrl, openaiUrl } from "../../../lib/ai/urls";
import { NATIVE_CHAT_PATH } from "../../../lib/ai/dashscope";
import {
  GEMINI_HARM_CATEGORIES,
  GEMINI_THRESHOLD_LEVELS,
  defaultSafetySettings,
  hasGeminiSafetySettings,
  type GeminiSafetySettings,
  type GeminiHarmCategory,
} from "../../../lib/ai/safety";
import { testComfyUiConnection, testProviderConnection } from "../../../lib/ai/providerProbe";
import {
  discardVertexCredential, fetchVertexModels, isVertexInteractionsLocation, pickVertexCredential,
  savedVertexCredentialPreview, stageVertexCredential, vertexBaseUrl, vertexDeployment, vertexInteractionsUrl,
  type VertexCredentialPreview, type VertexSelection,
} from "../../../lib/ai/vertexServiceAccount";
import { isNanoBanana3, testVertexExpressConnection } from "../../../lib/ai/vertexExpress";
import {
  PLATFORM_IDS, platformDefaultPath, platformEndpoints, platformForAddress, platformHasHosts, platformOrigin, usesVertexExpress, usesVertexServiceAccount,
  type PlatformId,
} from "../../../lib/ai/platforms";
import { capabilityVerdict, hasCapability, platformModelCalibration } from "../../../lib/ai/capabilities";
import {
  activeFamily, channelEndpoints, channelHost, endpointBaseUrl, keyOptional, newChannelEndpoints, normalizeChannel,
  pinnableRoute, ROUTE_FAMILIES, ROUTE_LONG, ROUTE_SHORT, standardOf, type Endpoint,
} from "../../../lib/ai/routes";
import { SERVER_TOOL_IDS } from "../../../lib/ai/serverTools";
import { isRelayPlatform, parseUpstreamPrefixes } from "../../../lib/ai/relayUpstream";
import { Select } from "../../common/Select";
import styles from "../settingsCommon.module.css";
import hub from "./ProvidersModels.module.css";
import r from "./Routes.module.css";
import { UpstreamPrefixTable, type PrefixRow } from "./UpstreamFields";
import { VertexCredentialMode, VertexExpressKey, VertexServiceAccountFields } from "./VertexChannelFields";

/**
 * The channel drawer — 设计稿 05k 屏 02 (添加渠道 · 选平台) and 屏 03 (线路表).
 *
 * A channel is one key on one platform (docs/feature/channel-model-route-plan.md
 * §2.1). Adding one starts from the **platform**, not the protocol: the
 * platform says which routes exist, where each one lives and which server tools
 * each one spells, so the author picks it, sees that preview, and types a key.
 * The routes are then a table — one row per protocol family the platform
 * serves, each with its own path (the platform's convention unless changed),
 * auth header and connection test. The host is typed once.
 *
 * What replaced the old preset buttons: a preset was a form fill that vanished
 * once applied. The platform stays on the row, so its routes, paths and tools
 * keep following `lib/ai/platforms.ts` as it learns more (§4 rule 3).
 */

/**
 * The fields a starter row declares; everything else takes the row default.
 *
 * `type` is here because a capability the author has to *discover* is one most
 * of them never turn on: nothing in a model id says whether the endpoint will
 * look at a picture, and a row left at the "text" default has `read_image`,
 * the vision subagent and chat attachments all silently unavailable. A preset
 * that already knows the answer for its own catalogue should answer it.
 */
type StarterModel = Pick<Model, "modelId" | "name"> &
  Partial<Pick<Model, "contextSize" | "maxOutput" | "thinkingCategory" | "type" | "videoInput" | "pdfInput" | "routes" | "caps" | "activeRoute">>;

/**
 * OrcaRouter's free tier (2026-09): rate-limited, billed at $0, and — verified
 * live — all three stream on `/v1/chat/completions` with reasoning arriving in
 * `reasoning_content` and usage on the final chunk. Context sizes are the
 * relay's own model pages; the DeepSeek row also names its output cap (384K).
 * The DeepSeek page lists `thinking` among its accepted parameters, which is
 * the `deepseek` category's dialect, so the author gets the on/off switch;
 * the other two stay on the family default (`reasoning_effort`, which the
 * relay translates per model). Recommendations from the relay's pages, not
 * measurements — which is why they are written here and not among the
 * platform's calibration rows.
 *
 * Then three of the eight paid models the sample measured (2026-09-26), one per
 * vendor, each pinned to the route it was measured best on — the free tier
 * stays first as the zero-cost way in. Values come from the platform's
 * calibration rows (`ORCAROUTER_MODELS` in lib/ai/capability/cells/platform.ts),
 * so these rows and a hand-added one never disagree:
 * - GPT-6 Luna on Responses: the one route that streams a readable reasoning
 *   summary (Chat carries only the encrypted form).
 * - Claude Sonnet 5 on Messages: the response is Anthropic's own, and thinking,
 *   caching and structured output were all measured there.
 * - Gemini 3.8 Flash on Gemini: the response is Vertex AI's own.
 * The pinned route may be one the author removed before saving; `handleSave`
 * then drops the pin (`pinnableRoute`) and the row follows the primary route
 * (OrcaRouter serves every model on Chat).
 */
const orcaStarter = (modelId: string, name: string, activeRoute: ProtocolFamily): StarterModel => ({
  modelId, name, activeRoute, ...platformModelCalibration("orcarouter", modelId),
});
const ORCAROUTER_MODELS: StarterModel[] = [
  { modelId: "deepseek/deepseek-v4-flash-free", name: "DeepSeek V4 Flash (Free)", contextSize: 1_000_000, maxOutput: 384_000, thinkingCategory: "deepseek" },
  { modelId: "qwen/qwen3.8-27b-free", name: "Qwen3.8 27B (Free)", contextSize: 65_536 },
  { modelId: "tencent/hy3-free", name: "Hunyuan Hy3 (Free)", contextSize: 262_144 },
  orcaStarter("openai/gpt-6-luna", "GPT-6 Luna", "responses"),
  orcaStarter("anthropic/claude-sonnet-5", "Claude Sonnet 5", "anthropic"),
  orcaStarter("google/gemini-3.8-flash", "Gemini 3.8 Flash", "gemini"),
];

/**
 * DeepSeek's own catalogue (api-docs.deepseek.com 模型 & 价格, 2026-09): two
 * models, both 1M window / 384K cap, both on the `deepseek` thinking dialect
 * (`thinking:{type:disabled}` to turn it off — the Flash page calls this
 * "非思考模式").
 *
 * The row that matters is `deepseek-flash` (DeepSeek-V4.1-Flash) being
 * **multimodal**: it reads pictures through the plain OpenAI `image_url` part
 * this app already sends, so the entire gap between "the app can do this" and
 * "the author can do this" was one type chip nobody knew to click. `-pro` has
 * no vision and stays text — the same measurement that says so is quoted in
 * docs/api/landscape.md §千问 (which probed `deepseek-v4-pro-0813`).
 *
 * The older `deepseek-chat` / `deepseek-reasoner` ids are deliberately absent:
 * they still resolve, but a starter list is a recommendation, not an archive.
 */
// Values from the platform's calibration table, so a starter row and a
// hand-added row of the same id can never disagree (lib/ai/platforms.ts).
const DEEPSEEK_MODELS: StarterModel[] = [
  { modelId: "deepseek-flash", name: "DeepSeek V4.1 Flash", ...platformModelCalibration("deepseek", "deepseek-flash") },
  { modelId: "deepseek-v4-pro", name: "DeepSeek V4 Pro", ...platformModelCalibration("deepseek", "deepseek-v4-pro") },
];

/**
 * Bailian's image-reading models. Qwen4-Max follows its official model page
 * (docs/api/reasoning-plan.md, Qwen4-Max); the earlier models were measured
 * 2026-09-14 (docs/api/landscape.md §6):
 * qwen3.8-flash is a general model that also reads images (multimodal); the
 * qwen3-vl pair and the OCR model are the specialists (vision). Window and cap
 * are filled only where the model page states them (qwen3-vl-plus 262K / 32K).
 *
 * Only on the domestic compatible-mode preset: the international host's
 * catalogue was not checked, and qwen3-vl-plus refuses the Responses wire.
 */
const DASHSCOPE_MODELS: StarterModel[] = [
  { modelId: "qwen4-max", name: "Qwen4-Max", type: "multimodal", videoInput: true },
  // videoInput: all three read an mp4 / mov / webm clip on compatible-mode
  // (docs/api/landscape.md §7 第六个样本「视觉理解」, 2026-09-14).
  { modelId: "qwen3.8-flash", name: "Qwen3.8 Flash", type: "multimodal", videoInput: true },
  { modelId: "qwen3-vl-plus", name: "Qwen3-VL Plus", contextSize: 262_144, maxOutput: 32_768, type: "vision", videoInput: true },
  { modelId: "qwen3-vl-flash", name: "Qwen3-VL Flash", type: "vision", videoInput: true },
  { modelId: "qwen-vl-ocr-latest", name: "Qwen-VL OCR", type: "vision" },
];

/**
 * 火山方舟 Agent / Coding Plan's Doubao Seed trio. Their values — window, caps,
 * multimodal and PDF, the `doubao` category on Chat and `doubao-switch` parked
 * for the Anthropic route — are the platform's calibration rows (`DOUBAO` in
 * lib/ai/capability/cells/platform.ts, where the measurements are cited), so a
 * starter row and a hand-added one never disagree.
 *
 * Kimi K3.1 Pro has its own measured Chat/Responses calibration below.
 * Other unmeasured plan models stay out of this recommendation list.
 */
const doubao = (modelId: string, name: string): StarterModel => ({
  modelId, name, ...platformModelCalibration("volcengine-plan", modelId),
  routes: { anthropic: { ...platformModelCalibration("volcengine-plan", modelId, "anthropic") } },
});
/**
 * Seedream 5.0 lite and 5.0 pro — the two image models the plan serves, and the
 * current generation on pay-as-you-go. Typed image and declared onto the `ark`
 * route with their own size dialect, because nothing about the id tells the
 * app that Seedream's body differs from OpenAI's (no `n`, a JSON `image`
 * field, a watermark that defaults on). The two platforms spell the ids
 * differently: the plan documents `doubao-seedream-5.0-*`, pay-as-you-go the
 * dated ids — and the plan answers the undated-lite dated id
 * (`doubao-seedream-5-0-260128`) with 404 UnsupportedModel, so each platform
 * gets the spelling its own docs use (docs/api/landscape.md §7 第十三个样本).
 */
// Pinned to the Chat route: /images/generations sits under `…/v3`, and the
// plan's Anthropic route (`/api/plan`) would build a path that does not exist
// if the author moved it first.
const seedream = (modelId: string, name: string, dialect: "seedream-5-lite" | "seedream-5-pro"): StarterModel => ({
  modelId, name, type: "image", activeRoute: "openai",
  caps: { route: "ark", dialect, edit: true, maxRefs: dialect === "seedream-5-pro" ? 10 : 14 },
});
const VOLCENGINE_PLAN_MODELS: StarterModel[] = [
  {
    modelId: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", activeRoute: "responses",
    ...platformModelCalibration("volcengine-plan", "kimi-k3.1-pro", "responses"),
  },
  {
    modelId: "doubao-seed-2.1-pro", name: "Doubao Seed 2.1 Pro", activeRoute: "responses",
    ...platformModelCalibration("volcengine-plan", "doubao-seed-2.1-pro", "responses"),
  },
  doubao("doubao-seed-2.0-lite", "Doubao Seed 2.0 Lite"),
  doubao("doubao-seed-2.0-mini", "Doubao Seed 2.0 Mini"),
  doubao("doubao-seed-2.1-turbo", "Doubao Seed 2.1 Turbo"),
  seedream("doubao-seedream-5.0-lite", "Seedream 5.0 Lite", "seedream-5-lite"),
  seedream("doubao-seedream-5.0-pro", "Seedream 5.0 Pro", "seedream-5-pro"),
];
/**
 * Pay-as-you-go: the text models were not measured on this key, the image ids are the documented ones.
 * 5.0 flash is here and not on the plan, which answers all three of its spellings with 404
 * UnsupportedModel (2026-09-23). It speaks pro's size table — same tiers, same pixel range in
 * both documents — so it takes pro's dialect; unmeasured, as no pay-as-you-go key was to hand.
 */
const VOLCENGINE_MODELS: StarterModel[] = [
  seedream("doubao-seedream-5-5-261028", "Seedream 5.5", "seedream-5-pro"),
  seedream("doubao-seedream-5-0-lite-260128", "Seedream 5.0 Lite", "seedream-5-lite"),
  seedream("doubao-seedream-5-0-pro-260628", "Seedream 5.0 Pro", "seedream-5-pro"),
  seedream("doubao-seedream-5-0-flash-260915", "Seedream 5.0 Flash", "seedream-5-pro"),
];

/**
 * 智谱 BigModel — three of the eleven calibrated models (one per thinking
 * control, plus the natively multimodal one), with their values read from the
 * platform's calibration table so the starter rows and a hand-added row can
 * never disagree (lib/ai/capability/cells/platform.ts `ZHIPU_MODELS`).
 */
const zhipuStarter = (modelId: string, name: string): StarterModel => ({
  modelId, name, ...platformModelCalibration("zhipu", modelId),
});
const ZHIPU_MODELS: StarterModel[] = [
  zhipuStarter("glm-5.3-flash", "GLM-5.3-Flash"),
  zhipuStarter("glm-4.7", "GLM-4.7"),
  zhipuStarter("glm-4.5-air", "GLM-4.5-Air"),
];

/** Starter rows a new channel on a platform brings along (only on creation). */
const STARTER_MODELS: Partial<Record<PlatformId, StarterModel[]>> = {
  deepseek: DEEPSEEK_MODELS,
  dashscope: DASHSCOPE_MODELS,
  volcengine: VOLCENGINE_MODELS,
  "volcengine-plan": VOLCENGINE_PLAN_MODELS,
  zhipu: ZHIPU_MODELS,
  orcarouter: ORCAROUTER_MODELS,
};

/** Platforms whose routes are the vendor's own constants — no host, no path to type. */
const isOfficialPlatform = (p: PlatformId): boolean =>
  platformEndpoints(p).every((e) => e.official);

/** The request one route's chat call actually goes to — the adapters' own URL functions (§5.1.1). */
function requestUrl(ep: Endpoint, base: string, serviceAccountMode = false): string {
  const b = base || defaultBaseFor(standardOf(ep));
  switch (ep.family) {
    case "anthropic": return anthropicUrl(b, "/messages");
    case "gemini": return geminiUrl(b, "/models/{model}:streamGenerateContent");
    case "gemini_interactions": return serviceAccountMode ? vertexInteractionsUrl(base) : geminiInteractionsUrl(b);
    case "responses": return openaiUrl(b, "/responses");
    case "dashscope": return nativeUrl(b, NATIVE_CHAT_PATH);
    default: return openaiUrl(b, "/chat/completions");
  }
}

interface Props {
  /** null = add a new channel. */
  providerId: string | null;
  /** The key is fetched by the pane before opening, so the drawer never has to
   *  render a half-populated form while the keyring call is in flight. */
  initialApiKey: string;
  onClose: () => void;
  /**
   * Called instead of onClose when a brand-new ComfyUI channel is saved, so
   * the pane can open the model drawer on it right away. A channel alone
   * generates nothing — the workflow import is the step that matters
   * (docs/feature/comfyui-plan.md §7.2).
   */
  onComfyCreated?: (providerId: string) => void;
}

interface Form {
  name: string;
  apiKey: string;
  platform: PlatformId;
  host: string;
  /** Enabled routes, primary first. */
  endpoints: Endpoint[];
  /**
   * 这个渠道下新建 / 发现的模型预填哪个计费组。空串 ＝ 不预填。
   *
   * 只是预填：模型自己的 `feeGroupId` 一旦写上就是它自己的，改这里不会
   * 追着改已有的模型——否则作者给一个模型单独配的价会被渠道的默认悄悄
   * 抹掉，而那种抹法不报错。
   */
  defaultFeeGroupId: string;
  /**
   * The relay's prefix table as edited (UpstreamFields): rows may be half
   * typed. Saved through `parseUpstreamPrefixes`, which keeps the complete,
   * first-of-each-prefix rows only.
   */
  upstreamPrefixes: PrefixRow[];
}

export function ProviderDrawer({ providerId, initialApiKey, onClose, onComfyCreated }: Props) {
  const { t } = useTranslation();
  const { providers, models, feeGroups, addProvider, updateProvider, addModel, updateModel } = useAiStore();
  const feeWords = useFeeLabelWords();
  const existing = providerId ? providers.find((p) => p.id === providerId) : undefined;

  const [form, setForm] = useState<Form | null>(() =>
    existing
      ? {
          name: existing.name,
          apiKey: usesVertexExpress(existing.platform) ? "" : initialApiKey,
          platform: existing.platform ?? "custom",
          host: channelHost(existing),
          endpoints: channelEndpoints(existing),
          defaultFeeGroupId: existing.defaultFeeGroupId ?? "",
          upstreamPrefixes: existing.upstreamPrefixes?.map((row) => ({ ...row })) ?? [],
        }
      : null,
  );
  /**
   * The author chose the platform themselves (the select, or a stored platform
   * the host doesn't name). Then editing the host leaves it alone; otherwise
   * the platform follows the host — pasting DashScope's address means DashScope.
   */
  const [platformPinned, setPlatformPinned] = useState(
    () => !!existing?.platform && !isOfficialPlatform(existing.platform)
      && platformForAddress(existing.platform, channelHost(existing), "openai_compat") !== existing.platform,
  );
  const initialDeployment = vertexDeployment(existing?.baseUrl ?? "");
  const [vertexProject, setVertexProject] = useState(initialDeployment?.projectId ?? "");
  const [vertexLocation, setVertexLocation] = useState(initialDeployment?.location ?? "global");
  const [vertexSelection, setVertexSelection] = useState<VertexSelection>();
  const [vertexSaved, setVertexSaved] = useState<VertexCredentialPreview | null>(null);
  const vertexDrafts = useRef<Partial<Record<"vertex-service-account" | "vertex-express", Endpoint[]>>>({});
  const [vertexPicking, setVertexPicking] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const savedVertexId = usesVertexServiceAccount(existing?.platform) ? existing?.id : undefined;
  useEffect(() => {
    if (!savedVertexId) return;
    let active = true;
    void savedVertexCredentialPreview(savedVertexId).then((preview) => {
      if (active) setVertexSaved(preview);
    }).catch((error: Error) => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [savedVertexId]);
  useEffect(() => () => {
    if (vertexSelection) void discardVertexCredential(vertexSelection.selectionId).catch(() => {});
  }, [vertexSelection]);

  const [starterModels, setStarterModels] = useState<StarterModel[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState<ProtocolFamily | "comfy" | null>(null);
  const [testResult, setTestResult] = useState<{ route: ProtocolFamily | "comfy"; ok: boolean; message: string } | null>(null);

  const pickPlatform = (platform: PlatformId) => {
    if (form?.platform === platform || (usesVertexServiceAccount(platform) && usesVertexExpress(form?.platform))) return;
    const vertexName = t("aiConfig.providers.vertex.platform");
    // A platform no host names (New API, custom) keeps the author's pick when the
    // address is edited — the same rule `platformForAddress` applies.
    setPlatformPinned(!platformHasHosts(platform));
    setStarterModels(STARTER_MODELS[platform] ?? []);
    setTestResult(null);
    if (!usesVertexServiceAccount(platform)) setVertexSelection(undefined);
    setForm((f) => ({
      name: f && f.name && f.name !== vertexName && !PLATFORM_IDS.some((id) => t(`aiConfig.platforms.${id}`) === f.name)
        ? f.name
        : usesVertexServiceAccount(platform) ? vertexName : t(`aiConfig.platforms.${platform}`),
      apiKey: usesVertexServiceAccount(platform) || usesVertexExpress(f?.platform) ? "" : f?.apiKey ?? "",
      platform,
      host: platformOrigin(platform),
      endpoints: newChannelEndpoints(platform),
      // 换平台不该丢掉作者已经挑好的默认计费组——那是关于钱的选择，
      // 和这台服务器说什么协议无关。
      defaultFeeGroupId: f?.defaultFeeGroupId ?? "",
      upstreamPrefixes: f?.upstreamPrefixes ?? [],
    }));
  };

  // ── Add, step 1: the platform grid with its preview ───────────────────────
  if (!form) {
    return (
      <div className={hub.drawer} role="dialog" aria-label={t("aiConfig.providers.addTitle")}>
        <DrawerHead title={t("aiConfig.providers.addTitle")} onClose={onClose} />
        <div className={hub.drawerBody}>
          <div className={styles.fieldGroup}>
            <label className={styles.label}>{t("aiConfig.providers.platformPickLabel")}</label>
            <div className={styles.hint}>{t("aiConfig.providers.platformPickHint")}</div>
          </div>
          <PlatformGrid current={null} onPick={pickPlatform} />
        </div>
      </div>
    );
  }

  const serviceAccountMode = usesVertexServiceAccount(form.platform);
  const expressMode = usesVertexExpress(form.platform);
  const vertexMode = serviceAccountMode || expressMode;
  const location = vertexLocation.trim();
  const vertexBase = serviceAccountMode
    ? vertexBaseUrl(vertexProject.trim(), location, initialDeployment?.version ?? "v1beta1")
    : "";
  const interactionsUnavailable = serviceAccountMode && !isVertexInteractionsLocation(location);
  const unavailableFamilies: ProtocolFamily[] = interactionsUnavailable ? ["gemini_interactions"] : [];
  const endpoints = form.endpoints.filter((ep) => !unavailableFamilies.includes(ep.family));
  const ownModels = existing ? models.filter((model) => model.providerId === existing.id) : [];
  const usesInteractions = !!existing && ownModels.some((model) => activeFamily(model, existing) === "gemini_interactions");
  const usesNano3 = ownModels.some((model) => isNanoBanana3(model.modelId) || model.caps?.dialect === "nanobanana-3");
  const vertexModelConflict = expressMode ? usesInteractions || usesNano3
    : serviceAccountMode && ((usesInteractions && interactionsUnavailable) || (usesNano3 && location !== "global"));
  const switchingVertexMode = !!existing && vertexMode && existing.platform !== form.platform;
  const comfyMode = form.platform === "comfyui"
    || (!!existing && models.some((m) => m.providerId === existing.id && m.caps?.route === "comfyui"));
  // Asked of the routes, not the platform: a compat row whose host happens to
  // be a vendor's (an openai_compat row on api.openai.com) is on the `openai`
  // platform but has a typed address — treating it as official would drop its host.
  const official = form.endpoints.length > 0 && form.endpoints.every((e) => e.official);
  // The draft as a channel: every address below is read off it, through the
  // same functions a request uses, so the table can't show one URL and the
  // request go to another.
  const draft: Provider = normalizeChannel({
    id: existing?.id ?? "draft",
    name: form.name,
    defaultFeeGroupId: form.defaultFeeGroupId || undefined,
    baseUrl: "",
    apiStandard: standardOf(endpoints[0] ?? form.endpoints[0]),
    platform: comfyMode ? "comfyui" : form.platform,
    // A pasted host often ends in "/"; every path starts with one, so keeping
    // it would send `host//api/…`.
    host: official ? "" : form.host.trim().replace(/\/+$/, ""),
    endpoints: serviceAccountMode ? endpoints.map((ep) => ({ ...ep, path: vertexBase })) : endpoints,
    // Present even when empty, so saving an emptied table clears the stored one.
    upstreamPrefixes: parseUpstreamPrefixes(form.upstreamPrefixes),
    createdAt: existing?.createdAt ?? 0,
  });
  const keyRequired = !serviceAccountMode && !comfyMode && !keyOptional(draft);
  const vertexReady = !!vertexBase && (!!vertexSaved || !!vertexSelection);
  const expressSaved = usesVertexExpress(existing?.platform) && !!initialApiKey;
  const expressKey = form.apiKey.trim() || (expressSaved ? initialApiKey : "");
  const expressReady = !!expressKey && !/^AIza/.test(expressKey);
  const vertexBusy = vertexPicking || saving || testing !== null;
  const canSave = !!form.name.trim() && (expressMode ? expressReady : !keyRequired || !!form.apiKey)
    && (!serviceAccountMode || vertexReady) && !vertexModelConflict && endpoints.length > 0;

  const importVertex = async (source?: string | File) => {
    if (vertexBusy) return;
    setVertexPicking(true);
    setError(null);
    try {
      if ((typeof source === "string" && source.length > 16_384) || (source instanceof File && source.size > 16_384)) {
        throw new Error(t("aiConfig.providers.vertex.credentialJson"));
      }
      const selection = source === undefined ? await pickVertexCredential()
        : await stageVertexCredential(typeof source === "string" ? source : await source.text());
      if (!selection) return;
      if (!mounted.current) {
        await discardVertexCredential(selection.selectionId);
        return;
      }
      setVertexSelection(selection);
      setVertexProject((current) => !current.trim() || current === (vertexSelection?.preview ?? vertexSaved)?.projectId
        ? selection.preview.projectId : current);
      setTestResult(null);
    } catch (error) {
      if (mounted.current) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setVertexPicking(false);
    }
  };
  const switchVertexMode = (express: boolean) => {
    const platform = express ? "vertex-express" : "vertex-service-account";
    vertexDrafts.current[express ? "vertex-service-account" : "vertex-express"] = form.endpoints;
    setForm({ ...form, platform, endpoints: vertexDrafts.current[platform] ?? newChannelEndpoints(platform) });
    setTestResult(null);
    setError(null);
  };
  const offered: ProtocolFamily[] = ROUTE_FAMILIES.filter((f) =>
    !(interactionsUnavailable && f === "gemini_interactions")
      && (platformEndpoints(form.platform).some((e) => e.family === f) || endpoints.some((e) => e.family === f)));
  /** Models on this channel that take `family` as their route — a route in use can't be switched off. */
  const usersOf = (family: ProtocolFamily): number => existing
    ? models.filter((m) => m.providerId === existing.id && activeFamily(m, existing) === family).length
    : 0;

  const setEndpoint = (family: ProtocolFamily, patch: Partial<Endpoint> | null) => {
    setForm((f) => {
      if (!f) return f;
      const idx = f.endpoints.findIndex((e) => e.family === family);
      if (patch === null) return { ...f, endpoints: f.endpoints.filter((e) => e.family !== family) };
      if (idx < 0) {
        const spec = platformEndpoints(f.platform).find((e) => e.family === family);
        const ep: Endpoint = {
          family,
          // Official only beside official routes — never a vendor constant on a relay.
          official: spec?.official === true && f.endpoints.every((e) => e.official),
          ...(spec?.authMode ? { authMode: spec.authMode } : {}),
          ...(hasGeminiSafetySettings(family) ? { safetySettings: defaultSafetySettings() } : {}),
          ...patch,
        };
        // Appended in family order after the primary, so the table and the
        // badges read the same way everywhere.
        const rest = [...f.endpoints.slice(1), ep].sort(
          (a, b) => ROUTE_FAMILIES.indexOf(a.family) - ROUTE_FAMILIES.indexOf(b.family));
        return { ...f, endpoints: [f.endpoints[0], ...rest] };
      }
      const next = [...f.endpoints];
      const merged = { ...next[idx], ...patch } as Endpoint;
      for (const k of Object.keys(merged) as (keyof Endpoint)[]) if (merged[k] === undefined) delete merged[k];
      next[idx] = merged;
      return { ...f, endpoints: next };
    });
  };
  const makePrimary = (family: ProtocolFamily) => setForm((f) => f && {
    ...f,
    endpoints: [
      ...f.endpoints.filter((e) => e.family === family),
      ...f.endpoints.filter((e) => e.family !== family),
    ],
  });

  const test = async (family: ProtocolFamily | "comfy") => {
    setTesting(family);
    setTestResult(null);
    try {
      if (expressMode) {
        if (!expressReady) return;
        await testVertexExpressConnection(expressKey);
        setTestResult({ route: family, ok: true, message: t("aiConfig.providers.vertex.expressTestOk") });
        return;
      }
      if (serviceAccountMode) {
        if (!vertexReady) return;
        switch (family) {
          case "gemini_interactions":
            vertexInteractionsUrl(vertexBase);
            break;
          default:
            break;
        }
        await fetchVertexModels(draft.id, vertexBase, { selectionId: vertexSelection?.selectionId, testOnly: true });
        setTestResult({ route: family, ok: true, message: t("aiConfig.providers.vertex.catalogReachable") });
        return;
      }
      if (family === "comfy") {
        const res = await testComfyUiConnection(draft.baseUrl);
        setTestResult({ route: family, ok: res.ok, message: res.ok ? res.message : res.error });
        return;
      }
      const ep = form.endpoints.find((e) => e.family === family)!;
      const base = endpointBaseUrl(draft, ep) || defaultBaseFor(standardOf(ep));
      if (!base || (keyRequired && !form.apiKey)) {
        setTestResult({ route: family, ok: false, message: t("aiConfig.providers.testMissingFields") });
        return;
      }
      const res = await testProviderConnection(base, form.apiKey, standardOf(ep), ep.authMode ?? "default");
      setTestResult({ route: family, ok: res.ok, message: res.ok ? res.message : res.error });
    } catch (e) {
      setTestResult({ route: family, ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(null);
    }
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const channel: Provider = { ...draft, name: form.name.trim() };
      const apiKey = expressMode ? (form.apiKey.trim() || undefined) : serviceAccountMode ? undefined : form.apiKey;
      const selectionId = serviceAccountMode ? vertexSelection?.selectionId : undefined;
      if (existing) {
        // A model that never picked a route follows the primary one; moving the
        // primary would carry it to another protocol with fields set for the
        // old one (invariant 3). Pin those to the route they were on first.
        const oldPrimary = channelEndpoints(existing)[0].family;
        if (channel.endpoints![0].family !== oldPrimary && channel.endpoints!.some((ep) => ep.family === oldPrimary)) {
          for (const m of models) {
            if (m.providerId === existing.id && !m.activeRoute) await updateModel({ ...m, activeRoute: oldPrimary });
          }
        }
        await updateProvider({ ...existing, ...channel, id: existing.id, createdAt: existing.createdAt }, apiKey, selectionId);
      } else {
        const { id: _draftId, createdAt: _draftAt, ...rest } = channel;
        const newId = await addProvider(rest, apiKey ?? "", selectionId);
        // Sequential on purpose: addModel is also where the first model ever
        // added becomes the active one, and two rows racing for that would
        // leave the author with whichever resolved second.
        for (const m of starterModels) {
          await addModel({
            providerId: newId,
            modelId: m.modelId,
            name: m.name,
            type: m.type ?? "text",
            priceIn: 0,
            priceCachedIn: 0,
            priceOut: 0,
            enabled: true,
            contextSize: m.contextSize,
            maxOutput: m.maxOutput,
            thinkingCategory: m.thinkingCategory,
            videoInput: m.videoInput,
            pdfInput: m.pdfInput,
            routes: m.routes,
            caps: m.caps,
            activeRoute: pinnableRoute(m.activeRoute, channel.endpoints!),
          });
        }
        if (comfyMode && onComfyCreated) {
          onComfyCreated(newId);
          return;
        }
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const resultFor = (route: ProtocolFamily | "comfy") => testResult?.route === route && (
    <div className={testResult.ok ? styles.testResultOk : styles.testResultError}>
      {testResult.ok
        ? <Check size={14} className={styles.testResultIcon} />
        : <AlertCircle size={14} className={styles.testResultIcon} />}
      <span className={styles.testResultMessage}>{testResult.message}</span>
    </div>
  );
  const gemini = endpoints.find((e) => hasGeminiSafetySettings(e.family));

  return (
    <div className={hub.drawer} role="dialog" aria-label={existing ? t("aiConfig.providers.editTitle") : t("aiConfig.providers.addTitle")}>
      <DrawerHead
        title={existing ? t("aiConfig.providers.editTitle") : t("aiConfig.providers.addTitle")}
        sub={t(vertexMode ? "aiConfig.providers.vertex.platform" : `aiConfig.platforms.${comfyMode ? "comfyui" : form.platform}`)}
        onClose={onClose}
      />

      <div className={hub.drawerBody}>
        {error && <div className={styles.errorNote}>{error}</div>}

        {!existing && (
          <>
            <PlatformGrid current={expressMode ? "vertex-service-account" : form.platform} onPick={(platform) => { if (!vertexBusy) pickPlatform(platform); }} />
            {!vertexMode && <PlatformPreview platform={form.platform} starters={starterModels} />}
          </>
        )}

        <label className={styles.fieldGroup}>
          <span className={styles.label}>{t("aiConfig.providers.nameLabel")}</span>
          <input className={styles.input} value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>

        {/* 这个渠道下新模型预填的计费组（设计稿 05l）。一个渠道的模型通常
            同价，预填让加十个模型不用挑十次组。 */}
        <div className={styles.fieldGroup}>
          <label className={styles.label}>{t("aiConfig.providers.defaultFeeGroup")}</label>
          <Select
            value={form.defaultFeeGroupId}
            options={[
              { value: "", label: t("aiConfig.fees.unbound") },
              ...feeGroupOptions(
                feeGroups,
                (g) => `${g.name || t("aiConfig.fees.untitled")} — ${feeSummary(g, feeWords)}`,
                t("aiConfig.fees.vendorNone"),
              ),
            ]}
            ariaLabel={t("aiConfig.providers.defaultFeeGroup")}
            searchable
            searchPlaceholder={t("aiConfig.fees.pickSearch")}
            noResultsText={t("aiConfig.fees.pickNoMatch")}
            onChange={(v) => setForm({ ...form, defaultFeeGroupId: v })}
          />
          <div className={styles.hint}>{t("aiConfig.providers.defaultFeeGroupHint")}</div>
        </div>

        {/* The platform: which private fields this server takes beyond its
            protocol, and which routes it serves. Fixed on an official one
            (the vendor *is* the platform); otherwise it follows the host as
            it is typed, and the select covers what no host names — a
            self-hosted New API, a DashScope-shaped proxy. */}
        {existing && !comfyMode && !official && (
          <div className={styles.fieldGroup}>
            <label className={styles.label}>{t("aiConfig.providers.platformLabel")}</label>
            <Select value={form.platform}
              options={PLATFORM_IDS.filter((id) => id !== "comfyui" && !isOfficialPlatform(id))
                .map((id) => ({ value: id, label: t(`aiConfig.platforms.${id}`) }))}
              ariaLabel={t("aiConfig.providers.platformLabel")}
              onChange={(v) => {
                setPlatformPinned(true);
                setForm({ ...form, platform: v as PlatformId });
              }} />
            <div className={styles.hint}>{t("aiConfig.providers.platformHint")}</div>
          </div>
        )}

        {/* The relay's upstreams (UpstreamFields): only where a platform fronts
            several — New API or a typed-in relay. Kept in the form when the
            platform moves off a relay, and read only while it is one. */}
        {!comfyMode && !official && isRelayPlatform(form.platform) && (
          <UpstreamPrefixTable
            rows={form.upstreamPrefixes}
            onChange={(upstreamPrefixes) => setForm({ ...form, upstreamPrefixes })}
            modelIds={existing ? models.filter((m) => m.providerId === existing.id).map((m) => m.modelId) : []}
          />
        )}

        {!official && (
          <div className={styles.fieldGroup}>
            <label className={styles.label}>
              {comfyMode ? t("aiConfig.providers.comfyHostLabel") : t("aiConfig.providers.hostLabel")}
            </label>
            <input className={`${styles.input} ${hub.mono}`} placeholder="https://relay.example.com" value={form.host}
              onChange={(e) => {
                const host = e.target.value;
                setForm({
                  ...form,
                  host,
                  platform: platformPinned || comfyMode
                    ? form.platform
                    : platformForAddress(form.platform, host, "openai_compat"),
                });
              }} />
            <div className={styles.hint}>
              {comfyMode ? t("aiConfig.providers.comfyBaseUrlHint") : t("aiConfig.providers.hostHint")}
            </div>
          </div>
        )}

        {vertexMode && (
          <VertexCredentialMode express={expressMode} disabled={vertexBusy} onChange={switchVertexMode} />
        )}
        {switchingVertexMode && <div className={styles.hint}>{t("aiConfig.providers.vertex.replaceOnSave")}</div>}
        {serviceAccountMode && vertexProject.trim() && location && !vertexBase && (
          <div className={styles.errorNote} role="status">{t("aiConfig.providers.vertex.invalidDeployment")}</div>
        )}
        {vertexModelConflict && (
          <div className={styles.errorNote} role="status">
            {t(expressMode ? "aiConfig.providers.vertex.expressModelConflict" : "aiConfig.providers.vertex.regionModelConflict")}
          </div>
        )}
        {serviceAccountMode ? (
          <VertexServiceAccountFields selection={vertexSelection} saved={vertexSaved} project={vertexProject}
            location={vertexLocation} disabled={vertexBusy}
            onProjectChange={(value) => { setVertexProject(value); setTestResult(null); }}
            onLocationChange={(value) => { setVertexLocation(value); setTestResult(null); }}
            onPick={() => void importVertex()} onImport={(source) => void importVertex(source)} onError={setError} />
        ) : expressMode ? (
          <VertexExpressKey value={form.apiKey} saved={expressSaved} disabled={vertexBusy}
            onChange={(apiKey) => { setForm({ ...form, apiKey }); setTestResult(null); }} />
        ) : <div className={styles.fieldGroup}>
          <label className={styles.label}>
            {comfyMode ? t("aiConfig.providers.comfyCheckLabel") : t("aiConfig.providers.apiKeyLabel")}
            {!comfyMode && !keyRequired && <span className={styles.hint}> · {t("aiConfig.providers.apiKeyOptional")}</span>}
          </label>
          {comfyMode ? (
            <>
              <div className={styles.keyRow}>
                <button className={`${styles.btnSecondary} ${styles.testBtn}`} onClick={() => void test("comfy")}
                  disabled={!draft.baseUrl || testing !== null}>
                  {testing === "comfy" ? t("aiConfig.providers.testing") : t("aiConfig.providers.testConnection")}
                </button>
              </div>
              <div className={styles.hint}>{t("aiConfig.providers.comfyCheckHint")}</div>
              {resultFor("comfy")}
            </>
          ) : (
            <input className={styles.input} type="password"
              placeholder={keyRequired ? "sk-…" : t("aiConfig.providers.apiKeyLocalPlaceholder")}
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })} />
          )}
        </div>}

        {!comfyMode && (
          <div className={styles.fieldGroup}>
            <label className={styles.label}>{t("aiConfig.providers.routesLabel")}</label>
            <div className={styles.hint}>{t(official ? "aiConfig.providers.routesHintOfficial" : "aiConfig.providers.routesHint")}</div>
            <div className={r.table}>
              {offered.map((family) => {
                const ep = endpoints.find((e) => e.family === family);
                const on = !!ep;
                const primary = endpoints[0]?.family === family;
                const users = usersOf(family);
                const def = platformDefaultPath(form.platform, family);
                const std = standardOf(ep ?? { family, official });
                const authModes = authModesFor(std);
                const base = serviceAccountMode ? vertexBase : ep ? endpointBaseUrl(draft, ep) : "";
                const absolute = !!ep?.path && /^[a-z][a-z0-9+.-]*:\/\//i.test(ep.path);
                const blockOff = primary && endpoints.length === 1
                  ? t("aiConfig.providers.routeLastOne")
                  : users > 0 ? t("aiConfig.providers.routeInUse", { count: users }) : null;
                return (
                  <div key={family} className={`${r.row} ${on ? "" : r.rowOff}`}>
                    <div className={r.rowHead}>
                      <input type="checkbox" checked={on}
                        aria-label={t("aiConfig.providers.routeEnable", { route: ROUTE_LONG[family] })}
                        disabled={(on && !!blockOff) || (vertexMode && vertexBusy)}
                        title={on && blockOff ? blockOff : undefined}
                        onChange={(e) => setEndpoint(family, e.target.checked ? {} : null)} />
                      <span className={`${r.badge} ${users > 0 ? r.badgeOn : on ? "" : r.badgeOffered}`}>{ROUTE_SHORT[family]}</span>
                      <span className={r.rowName}>{ROUTE_LONG[family]}</span>
                      {primary && <span className={r.tag}>{t("aiConfig.providers.routePrimary")}</span>}
                      {users > 0 && <span className={r.tag}>{t("aiConfig.providers.routeUsers", { count: users })}</span>}
                      <span className={r.rowSpacer} />
                      {on && !primary && (
                        <button className={r.tinyBtn} onClick={() => makePrimary(family)} disabled={vertexMode && vertexBusy}>
                          {t("aiConfig.providers.routeMakePrimary")}
                        </button>
                      )}
                      {on && (
                        <button className={r.tinyBtn} onClick={() => void test(family)}
                          disabled={testing !== null || (serviceAccountMode && (!vertexReady || vertexBusy)) || (expressMode && (!expressReady || vertexBusy))}>
                          {testing === family ? t("aiConfig.providers.testing")
                            : t(expressMode ? "aiConfig.providers.testConnection" : "aiConfig.providers.routeTest")}
                        </button>
                      )}
                    </div>
                    {on && ep && (
                      <>
                        {ep.official ? (
                          <div className={r.pathRow}>
                            <span className={r.tag}>{t("aiConfig.providers.routeOfficialPath")}</span>
                          </div>
                        ) : (
                          <div className={r.pathRow}>
                            <span className={r.hostCell}>
                              {absolute ? t("aiConfig.providers.routeOwnHostCell") : (draft.host || "—")}
                            </span>
                            <input
                              className={`${styles.input} ${r.pathInput} ${ep.path === undefined ? r.pathInputDefault : ""}`}
                              value={ep.path ?? ""}
                              placeholder={def || "/"}
                              aria-label={t("aiConfig.providers.routePathLabel", { route: ROUTE_LONG[family] })}
                              onChange={(e) => setEndpoint(family, { path: e.target.value })}
                              // An override equal to the convention is the
                              // convention: stored as nothing, so it keeps
                              // following the platform (§5.1.1).
                              onBlur={(e) => { if (e.target.value === def || e.target.value === "") setEndpoint(family, { path: undefined }); }}
                            />
                          </div>
                        )}
                        {!ep.official && (
                          <div className={r.pathRow}>
                            <span className={`${r.tag} ${ep.path !== undefined ? r.tagSet : ""}`}>
                              {ep.path === undefined
                                ? t("aiConfig.providers.routeDefaultTag", { path: def || t("aiConfig.providers.routeRoot") })
                                : absolute
                                  ? t("aiConfig.providers.routeOwnHost")
                                  : t("aiConfig.providers.routeChangedTag", { path: def || t("aiConfig.providers.routeRoot") })}
                            </span>
                            <button className={r.tinyBtn} disabled={ep.path === undefined}
                              onClick={() => setEndpoint(family, { path: undefined })}>
                              {t("aiConfig.providers.routeRestore")}
                            </button>
                          </div>
                        )}
                        {authModes.length > 1 && (
                          <div className={r.pathRow}>
                            <span className={r.hostCell}>{t("aiConfig.providers.authModeLabel")}</span>
                            <Select value={ep.authMode ?? "default"}
                              options={authModes.map((mode) => ({ value: mode, label: t(`aiConfig.providers.authModes.${mode}`) }))}
                              ariaLabel={t("aiConfig.providers.authModeLabel")}
                              onChange={(v) => setEndpoint(family, { authMode: v === "default" ? undefined : v as AuthMode })} />
                          </div>
                        )}
                        <div className={r.url}>
                          {serviceAccountMode && !base ? "—" : `POST ${requestUrl(ep, base, serviceAccountMode)}`}
                        </div>
                        {resultFor(family)}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            {offered.some((f) => form.endpoints.some((e) => e.family === f && authModesFor(standardOf(e)).length > 1)) && (
              <div className={styles.hint}>{t("aiConfig.providers.authModeHint")}</div>
            )}
          </div>
        )}

        {!comfyMode && gemini && (
          <GeminiSafetyEditor
            value={gemini.safetySettings ?? defaultSafetySettings()}
            onChange={(safetySettings) => {
              for (const ep of form.endpoints) {
                if (hasGeminiSafetySettings(ep.family)) setEndpoint(ep.family, { safetySettings });
              }
            }}
          />
        )}
      </div>

      <div className={hub.drawerFoot}>
        <span className={hub.escHint}>{t("aiConfig.hub.escToClose")}</span>
        <span className={hub.footSpacer} />
        <button className={styles.btnSecondary} onClick={onClose}>{t("aiConfig.providers.cancel")}</button>
        <button className={styles.btnPrimary} onClick={handleSave}
          disabled={!canSave || saving || (vertexMode && vertexBusy)}>
          {saving
            ? (existing ? t("aiConfig.providers.editing") : t("aiConfig.providers.saving"))
            : existing
              ? t("aiConfig.providers.edit")
              : comfyMode
                ? t("aiConfig.providers.saveAndAddWorkflow")
                : t("aiConfig.providers.save")}
        </button>
      </div>
    </div>
  );
}

function DrawerHead({ title, sub, onClose }: { title: string; sub?: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div className={hub.drawerHead}>
      <div style={{ minWidth: 0 }}>
        <div className={hub.drawerTitle}>{title}</div>
        {sub && <div className={hub.drawerSub}>{sub}</div>}
      </div>
      <span className={hub.footSpacer} />
      <button className={hub.iconBtn} onClick={onClose} title={t("aiConfig.providers.cancel")}>
        <X size={16} />
      </button>
    </div>
  );
}

/** The platform cards (屏 02): name + the routes it would create. */
function PlatformGrid({ current, onPick }: { current: PlatformId | null; onPick: (p: PlatformId) => void }) {
  const { t } = useTranslation();
  return (
    <div className={r.platformGrid}>
      {PLATFORM_IDS.filter((id) => id !== "vertex-express").map((id) => (
        <button key={id} type="button"
          className={`${r.platformCard} ${current === id ? r.platformCardOn : ""}`}
          aria-pressed={current === id}
          onClick={() => onPick(id)}>
          <span className={r.platformName}>{t(id === "vertex-service-account" ? "aiConfig.providers.vertex.platform" : `aiConfig.platforms.${id}`)}</span>
          {id !== "comfyui" && (
            <span className={r.badges}>
              {newChannelEndpoints(id).map((e) => (
                <span key={e.family} className={r.badge}>{ROUTE_SHORT[e.family]}</span>
              ))}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * A caveat the author needs *before* typing a key (05k 屏 2a). Only where a
 * wrong pick fails in a way the connection test can't explain: 火山方舟's two
 * key kinds each 401 on the other's path, and both sit on one host; 百炼's
 * Token Plan key is a 401 on the pay-as-you-go host and back. 智谱 the
 * other way round: one key reaches every path, so nothing stops a plan key
 * from quietly billing the balance here.
 */
const PLATFORM_NOTES: Partial<Record<PlatformId, string>> = {
  "dashscope-plan": "aiConfig.providers.platformNoteDashscopePlan",
  volcengine: "aiConfig.providers.platformNoteVolcengine",
  "volcengine-plan": "aiConfig.providers.platformNoteVolcenginePlan",
  zhipu: "aiConfig.providers.platformNoteZhipu",
};

/** What picking this platform will create (屏 02 right side): routes, their tools, starter rows. */
function PlatformPreview({ platform, starters }: { platform: PlatformId; starters: StarterModel[] }) {
  const { t } = useTranslation();
  if (platform === "comfyui") return null;
  const routes = newChannelEndpoints(platform);
  const note = PLATFORM_NOTES[platform];
  return (
    <div className={r.preview}>
      {note && <div className={r.previewNote}>{t(note)}</div>}
      <div className={r.previewRow}>
        <span className={r.previewLabel}>{t("aiConfig.providers.previewRoutes")}</span>
        <span className={r.badges}>
          {routes.map((e) => <span key={e.family} className={r.badge}>{ROUTE_LONG[e.family]}</span>)}
        </span>
      </div>
      {routes.map((e) => {
        const wire = { platform, standard: standardOf(e) };
        const tools = SERVER_TOOL_IDS.filter((id) => hasCapability(id, wire));
        return (
          <div key={e.family} className={r.previewRow}>
            <span className={r.previewLabel}>{ROUTE_SHORT[e.family]}</span>
            <span>
              {tools.length
                ? tools.map((id) => t(`aiConfig.models.serverTool_${id}`)
                  + (capabilityVerdict(id, wire).status === "unknown" ? ` (${t("aiConfig.providers.previewUnmeasured")})` : "")).join(" · ")
                : t("aiConfig.providers.previewNoTools")}
            </span>
          </div>
        );
      })}
      {starters.length > 0 && (
        <div className={r.previewRow}>
          <span className={r.previewLabel}>{t("aiConfig.providers.previewStarters")}</span>
          <span>{starters.map((m) => m.name).join(" · ")}</span>
        </div>
      )}
    </div>
  );
}

// ─── Gemini safety filtering editor ───────────────────────────────────────────

function GeminiSafetyEditor({
  value,
  onChange,
}: {
  value: GeminiSafetySettings;
  onChange: (next: GeminiSafetySettings) => void;
}) {
  const { t } = useTranslation();
  const maxIdx = GEMINI_THRESHOLD_LEVELS.length - 1;

  return (
    <div className={styles.safetyCard}>
      <div className={styles.safetyTitle}>{t("aiConfig.providers.safetyLabel")}</div>
      <div className={styles.safetyHint}>{t("aiConfig.providers.safetyHint")}</div>
      <div className={styles.safetyList}>
        {GEMINI_HARM_CATEGORIES.map((category: GeminiHarmCategory) => {
          const threshold = value[category] ?? "BLOCK_NONE";
          const idx = Math.max(0, GEMINI_THRESHOLD_LEVELS.indexOf(threshold));
          return (
            <div key={category} className={styles.safetyRow}>
              <span className={styles.safetyCategory}>{t(`aiConfig.providers.harmCategories.${category}`)}</span>
              <input
                type="range"
                className={styles.rangeSlider}
                min={0}
                max={maxIdx}
                step={1}
                value={idx}
                onChange={(e) =>
                  onChange({ ...value, [category]: GEMINI_THRESHOLD_LEVELS[Number(e.target.value)] })
                }
              />
              <span className={styles.safetyThreshold}>{t(`aiConfig.providers.thresholds.${threshold}`)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
