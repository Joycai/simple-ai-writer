import type { Model } from "../../../lib/ai/configDb";
import { type ProtocolFamily } from "../../../lib/ai/types";
import { type PlatformId } from "../../../lib/ai/platforms";
import { platformModelCalibration } from "../../../lib/ai/capabilities";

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
export type StarterModel = Pick<Model, "modelId" | "name"> &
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
export const STARTER_MODELS: Partial<Record<PlatformId, StarterModel[]>> = {
  deepseek: DEEPSEEK_MODELS,
  dashscope: DASHSCOPE_MODELS,
  volcengine: VOLCENGINE_MODELS,
  "volcengine-plan": VOLCENGINE_PLAN_MODELS,
  zhipu: ZHIPU_MODELS,
  orcarouter: ORCAROUTER_MODELS,
};
