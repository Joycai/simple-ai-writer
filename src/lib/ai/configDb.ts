import { distributionAllows } from "../distribution";
import { parseImageOptions, type ImageOptions } from "./imageOptions";
/**
 * SQLite-backed AI configuration storage: providers, models, and prompt
 * templates, plus the legacy plaintext-key migration helpers used by keyStore.
 */

import type { ConnOptions } from "./conn";
import { isRerankFormat, parseRetrievalConfig } from "./retrievalConfig";
import Database from "@tauri-apps/plugin-sql";

import type { ComfyWorkflowConfig } from "../comfy/workflow";
import type { SqlStatement } from "../sqlTx";
import type { GeminiSafetySettings } from "./safety";
import {
  authModesFor, familyOf, parseTextVerbosity, type ApiStandard, type AuthMode, type ImageRoute, type TextVerbosity,
} from "./types";
import { parseImageOutputCaps, type ImageDialect, type ImageCapabilityOverrides, type ImageParamSelection } from "./imageDialects";
import { effectiveImageRoute, routeConventions } from "./imageRoute";
import {
  parseReasoningEffort, parseThinkingCategory,
  type ReasoningEffort, type ThinkingCategoryId,
} from "./reasoning";
import { parseServerTools, type ServerToolId } from "./serverTools";
import { ensureLearnedSchema } from "./learnedDb";
import { parseProviderPlatform, platformToStore, usesVertexServiceAccount, type PlatformId } from "./platforms";
import {
  parseRelayUpstreamChoice, parseUpstreamPrefixes,
  type RelayUpstreamChoice, type UpstreamPrefix,
} from "./relayUpstream";
import {
  activeFamily, channelEndpoints, legacyColumnsDiverged, legacyEndpoint, normalizeChannel, parseEndpoints, parseRouteFamily,
  parseRouteProfiles, routeProvider, standardOf, writtenBaseOf,
  type Endpoint, type RouteProfile,
} from "./routes";
import type { ProtocolFamily } from "./types";
import { parseStructuredOutputMode, type StructuredOutputMode } from "./jsonMode";
import { migrateLegacyStandard } from "./urls";
import { clampVideoFps } from "./videoInput";
import { admittedMediaOf } from "./conn";
import { ensureFeeGroupSchema, listFeeGroups, migrateModelPricesToFeeGroups } from "./feeGroupDb";
import { ensureUsageSchema } from "./usageSchema";
import { ensureModelGroupSchema } from "./modelGroupDb";
import { migrateLegacyThinking } from "./legacyThinking";
import {
  costOf, feeConfigOf, priceSpec, totalOf, ZERO_BILLED, ZERO_FEE,
  type Billed, type FeeConfig, type FeeGroup, type PricedSpec,
} from "./feeGroup";

/**
 * What a model row *is*, for the app's forms and candidate lists — never sent.
 *
 * `multimodal` and `vision` both read pictures (`canSeeImages`); `vision` is the
 * specialist that is not offered as a writer. `image` / `video` *generate*.
 * `asr` transcribes and never converses (`isAsrOnly`).
 */
export type ModelType = "text" | "multimodal" | "vision" | "image" | "video" | "asr" | "embedding" | "rerank";

/**
 * The fixed prompt format a dedicated translation model was trained on.
 *
 * A union rather than a boolean because the format *is* the identity: Sakura's
 * system message and user template are frozen at training time, so "this is a
 * translation model" and "these exact strings" are the same fact. A second
 * entry here (GalTransl, say) would arrive as a second template in
 * `lib/translate/`, not as a new branch anywhere else.
 */
export type TranslateFormat = "sakura";

/**
 * The transcription protocol a dedicated speech-to-text model speaks.
 *
 * Same shape as `TranslateFormat`, for the same reason: the format *is* the
 * identity. `dashscope-filetrans` is DashScope's async 录音文件识别 —
 * upload to temporary storage, submit, poll, download (lib/asr/client.ts).
 * A second entry (a local Whisper server, say) would arrive as a second
 * client in `lib/asr/`, not as a branch elsewhere.
 */
/**
 * Which transcription endpoint an `asr` row speaks — the model row picks the
 * path, there is no routing between two rows. `dashscope-filetrans` is the
 * async upload → submit → poll one (any length, timestamps, speakers);
 * `dashscope-sync` is compatible-mode `/chat/completions` with the audio inline
 * (≤5 min / ≤10MB, one plain string back). docs/feature/asr/00-research.md §1.3.
 */
export type AsrFormat = "dashscope-filetrans" | "dashscope-sync";

/**
 * What an image model's endpoint can actually do. Declared rather than probed:
 * a capability probe against an image endpoint costs a real generation, so the
 * author states it once (defaults guessed from the API standard) and the
 * runtime degrades visibly when a request proves the declaration wrong.
 */
export interface ImageCaps {
  options?: ImageOptions;
  overrides?: ImageCapabilityOverrides;
  defaults?: ImageParamSelection;
  /** Accepts input images — editing / img2img. False for generate-only endpoints. */
  edit?: boolean;
  /**
   * Which parameter language the model speaks (lib/ai/imageDialects.ts):
   * "nanobanana" = Gemini's aspectRatio/imageSize, "gpt-image-2" = OpenAI's
   * size/quality. Absent = infer from model ID, then generic; explicit generic disables inference. The free-form `sizes` list below is superseded when a
   * declared dialect supersedes.
   */
  dialect?: ImageDialect;
  /** Sizes the endpoint accepts (e.g. ["1024x1024"]). Empty ⇒ send no size at all. */
  sizes?: string[];
  /** How many reference images one edit request may carry. */
  maxRefs?: number;
  /**
   * Which endpoint serves this model's images. Unset ⇒ derived from the
   * provider's API standard, which is right for first-party endpoints and
   * wrong for relays hosting a Gemini image model behind an OpenAI protocol.
   */
  route?: ImageRoute;
  /**
   * "dashscope" route only: submit as an async task and poll /tasks/{id}.
   * Wan text-to-image (wan2.7-image*) is async-only; qwen-image* and
   * z-image-turbo answer synchronously and leave this unset. Declared, not
   * sniffed from the model id — same rule as every other capability here.
   */
  asyncTask?: boolean;
  /**
   * "comfyui" route only: the author's imported API-format workflow. Lives in
   * caps rather than its own column so it rides the existing JSON storage and
   * the config backup/sync path with zero migration. One Model row = one
   * workflow — placeholder nodes are re-identified from this JSON at request
   * time, never resolved to node ids at import (lib/comfy/workflow.ts).
   */
  comfy?: ComfyWorkflowConfig;
}

/**
 * Default capabilities for a newly added image model: first what every model
 * on its *effective* route is known to do (`routeConventions` — a model left
 * on 自动 on DashScope's native route edits like one declared there), then by
 * wire protocol. `openai_compat` is the conservative case: relays and xAI
 * commonly expose /images/generations but no /images/edits, and guessing "yes"
 * there would promise the author an edit button that always errors.
 */
export function defaultImageCaps(standard: ApiStandard, decl?: Pick<ImageCaps, "route">): ImageCaps {
  if (routeConventions(effectiveImageRoute(standard, decl)).edit) return { edit: true };
  switch (standard) {
    case "openai":
    case "openai_responses":
      // Same host, same `/images/generations` and `/images/edits` below the
      // same base — which protocol the *chat* half speaks says nothing about
      // the image endpoints, so the official Responses standard gets the
      // official OpenAI answer. Its compat half lands in `default` with the
      // other relays.
      return { edit: true, maxRefs: 16 };
    case "gemini":
    case "gemini_compat":
    case "gemini_interactions":
    case "gemini_interactions_compat":
      // Compat gets the optimistic default here, unlike the OpenAI side,
      // because of *how* Gemini expresses an edit: input images are extra parts
      // on the same `:generateContent` call. There is no second endpoint for a
      // relay to be missing — anything that can serve generation can serve an
      // edit, so assuming otherwise would hide a button that works.
      return { edit: true, maxRefs: 3 };
    case "anthropic":
      // Claude generates no images at all, so an image model configured under
      // an Anthropic provider is already a mistake — but the switch still has
      // to answer, and "no editing" is the honest answer.
      return { edit: false };
    default:
      // `openai_compat` lands here on purpose: OpenAI puts editing behind a
      // *separate* endpoint (`/images/edits`, multipart), and relays and xAI
      // commonly expose `/images/generations` without it — so promising an edit
      // button there would promise one that errors. Also covers a DB row
      // carrying a value the union never anticipated, which would otherwise
      // fall out of the switch as `undefined` and crash every caller that
      // trusts the return type.
      return { edit: false };
  }
}

export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  apiStandard: ApiStandard;
  /** Gemini-only: per-request safety filter thresholds. */
  safetySettings?: GeminiSafetySettings;
  /**
   * Anthropic-compat only: which header carries the key. Undefined — every
   * provider configured before this setting existed — means the protocol's own
   * scheme, so an upgrade never changes how an existing provider authenticates.
   */
  authMode?: AuthMode;
  /**
   * Which server this is, beyond its protocol — the key into the platform
   * profiles (`lib/ai/platforms.ts`) that decide which private fields, server
   * tools above all, this row's requests may carry. Absent = inferred from the
   * address on every read (`resolvePlatform`); `listProviders` fills it in, so
   * rows read from the database always carry one. Written by the provider
   * drawer. docs/feature/channel-model-route-plan.md §4.
   */
  platform?: PlatformId;
  /**
   * `scheme://host[:port]` every route of this channel hangs off, typed once
   * (plan §5.1.1). Empty on an official platform, whose routes are vendor
   * constants. Absent only on a hand-built row; `listProviders` fills it.
   */
  host?: string;
  /**
   * The channel's routes, primary first — one per protocol family, each an
   * address below `host` (`lib/ai/routes.ts`). The flat `baseUrl` /
   * `apiStandard` / `authMode` / `safetySettings` above are always the
   * primary route's (`normalizeChannel`); a model on another route reads its
   * channel through `providerFor`. Absent only on a hand-built row, where the
   * flat fields are the one route.
   */
  endpoints?: Endpoint[];
  /**
   * Position in the provider list, written by the reorder buttons (see
   * `lib/ai/providerOrder`). Undefined — every provider never explicitly
   * moved — sorts *after* all ordered rows, by `createdAt`: a new provider
   * appends at the bottom without any write, and a pre-feature config keeps
   * its familiar order. The first move rewrites positions for the whole list.
   */
  sortOrder?: number;
  /**
   * 这个渠道下新建 / 发现的模型预填哪个计费组。
   *
   * 一个渠道的模型通常同价，或者至少「同一家的对话模型一个价、出图模型
   * 另一个价」——预填让加十个模型不用挑十次组。只是预填：模型自己的
   * `feeGroupId` 一旦写上就是它自己的，改渠道默认不会追着改。
   */
  defaultFeeGroupId?: string;
  /**
   * On a relay: which upstream a model id prefix stands for (`[CC量]` → CC),
   * the author's own table (`lib/ai/relayUpstream.ts`). The prefixes are the
   * relay owner's names, so they live here and never in code
   * (capability-gating-plan §8.11). Kept when the platform changes; read only
   * while it is a relay.
   */
  upstreamPrefixes?: UpstreamPrefix[];
  createdAt: number;
}

export interface Model {
  id: string;
  providerId: string;
  modelId: string;
  name: string;
  type: ModelType;
  /**
   * 这个模型按哪个计费组算钱（lib/ai/feeGroup.ts）。空 = 没绑组，一分不收
   * （量照记）。组删掉时这里被置空，模型不动。
   */
  feeGroupId?: string;
  /**
   * 绑定的组解析出来的价，**不是列**——`listModels` 读出来时一并挂上，
   * 所以 `costFor(model, …)` 这类调用点不用各自去查组。
   *
   * 空 = 还没解析过（备份里的行、测试里手搭的行）：按 `ZERO_FEE` 读。
   */
  fee?: FeeConfig;
  /**
   * 旧的模型级价格列，**只剩迁移在读**（`migrateModelPricesToFeeGroups`）。
   * 新代码一律走 `fee`；这几个字段留着只是为了让一台机器从老版本升上来
   * 时价格不丢，以及让一个老版本导出的备份还能读进来。
   */
  priceIn: number;      // USD per 1M input tokens
  priceCachedIn: number;
  priceOut: number;     // USD per 1M output tokens
  enabled: boolean;
  /** Optional model-scoped prefix prompt, prepended to every request as a leading system instruction. */
  prefix?: string;
  /**
   * Optional context window size in tokens (max 2,000,000). When set, requests
   * whose estimated prompt size exceeds it are blocked with a user-facing
   * notice before sending, instead of being silently truncated by the server.
   */
  contextSize?: number;
  /**
   * Optional cap on how many tokens this model can emit in one reply.
   *
   * Mostly a planning input: the context budget stops reserving window the model
   * could never fill (see context/budget.ts), which hands that space back to the
   * prompt. It *is* sent to the provider on the Anthropic path, where the
   * Messages API requires `max_tokens` on every request and has no server-side
   * default to fall back on (see ai/anthropic.ts).
   */
  maxOutput?: number;
  /**
   * Sampling temperature for this model, or absent to send nothing and leave
   * the endpoint's own default alone.
   *
   * Per-model and author-declared, like everything else here, but it exists for
   * a reason the other settings don't have: a *local* endpoint's default is set
   * by whoever packaged the weights, not by the app. ollama serves gemma4 at
   * `temperature 1 / top_k 64 / top_p 0.95` — Gemma's own recommendation for
   * creative writing, and a high-variance setting for picking one tool out of
   * thirty-nine. Until this existed there was no way to lower it from inside
   * the app at all; `extraBody` is an internal escape hatch with no UI.
   *
   * Absent, not 0-means-unset: 0 is a legal and useful temperature (it is the
   * one an author reaches for when a task must stop being creative), so it
   * cannot double as the empty value.
   */
  temperature?: number;
  /**
   * When the endpoint was last probed (ms epoch), or undefined for values the
   * author typed in. Measurements age — a relay can re-route the same model
   * name to a different upstream tomorrow — so the UI dates them rather than
   * presenting them as permanent facts.
   */
  probedAt?: number;
  /**
   * The values the probe wrote at `probedAt`, kept **beside** `contextSize` /
   * `maxOutput` rather than replacing them: the author may overwrite a
   * measured value by hand, and the editor then says so ("手填 · 覆盖 08-30
   * 实测 131,072") instead of presenting the typed number as a measurement.
   * A field the probe did not resolve stays absent. See 设计稿 05c · 实测值的
   * 标记规则.
   */
  probedContextSize?: number;
  probedMaxOutput?: number;
  /**
   * How hard this model should think, in this app's own vocabulary — the
   * adapters translate (see `lib/ai/reasoning.ts`).
   *
   * Per-model rather than per-provider because the levels a model accepts, and
   * whether it can think at all, vary between models served by one endpoint:
   * a relay hosts a reasoning model and a plain one behind the same base URL.
   *
   * Absent (and `"default"`) means send nothing.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Which thinking-parameter **category** this model uses — the author-facing
   * choice (a per-vendor preset carrying its own legal effort menu). Absent =
   * the `auto` state, which `resolveThinkingCategory` turns into the
   * platform's category for the id, else the family default
   * (`lib/ai/capability/values.ts`). See `THINKING_CATEGORIES` in `lib/ai/reasoning.ts`.
   */
  thinkingCategory?: ThinkingCategoryId;
  /**
   * Token budget for a budget-shape category (Claude 4.5- `budget_tokens`,
   * Qwen `thinking_budget`). Absent leaves the endpoint/adapter default.
   */
  thinkingBudget?: number;
  /**
   * Tools this model may have the **endpoint** run for it — `web_search`, and
   * `web_extractor` only beside it (see `lib/ai/serverTools.ts` for which wire
   * spells which).
   *
   * Per-model and declared, for the same reason as everything else here: it is
   * a property of what the author bought (MiniMax-M3 serves it; the M2.x models
   * behind the same base URL do not), and no probe can ask an endpoint which
   * server tools it offers. Absent means none, which is what every model
   * configured before this setting existed sends.
   */
  serverTools?: ServerToolId[];
  /**
   * How this model is asked for JSON when a task needs a structured reply —
   * `off` / `json_object` / `json_schema` (see `lib/ai/jsonMode.ts`).
   *
   * Declared rather than derived, same as `serverTools` above: within one
   * family, and behind one base URL, some models take the strict `json_schema`
   * mode, most take only `json_object`, and a relay may reject `response_format`
   * altogether — none of which the protocol family can tell. Absent means
   * **auto**: the family default, lifted to `json_schema` for model ids known
   * to accept it — which for every model configured before this existed is
   * byte-identical to what it sent before.
   */
  structuredOutput?: StructuredOutputMode;
  /**
   * Whether this endpoint accepts whole PDF files as message content (the
   * OpenAI `file` content part — today Qwen3.8-Max on DashScope
   * compatible-mode; see `docs/api/landscape.md` §7 第六个样本).
   *
   * Declared rather than derived, same as `serverTools` above: it is a
   * property of what the author bought — one model behind a DashScope endpoint
   * reads PDFs, the rest behind the same base URL do not — and no probe can
   * ask without spending a real document run. The PDF subagent's eligibility
   * check reads this. Absent means no, which is what every model configured
   * before this setting existed sends.
   */
  pdfInput?: boolean;
  /**
   * Ask DashScope to read pictures at high resolution —
   * `vl_high_resolution_images: true` on the Chat Completions wire.
   *
   * Measured on qwen3-vl-plus (docs/api/landscape.md §6): an image costs about
   * one token per 32×32 pixels, capped near 2,500 tokens by default; with this
   * on the cap rises to 16,384 (a 4096² picture: 2,502 → 16,386 tokens). Worth
   * it for dense small text, expensive everywhere else, so it is declared per
   * model and off by default. Only a model that can see and only the `openai`
   * family carry it; `detail` does nothing on this endpoint (same measurement).
   */
  vlHighResolution?: boolean;
  /**
   * Whether a chat `@` attachment may put a video clip on this model's
   * request, as a `video_url` part (docs/feature/video-input.md).
   *
   * Declared rather than derived, same as `pdfInput`: qwen3-vl-plus,
   * qwen3-vl-flash and qwen3.8-flash read video behind a DashScope endpoint
   * where other vision models may not, and no probe can ask without spending
   * a real clip. Honoured only where `canReadVideo` (lib/ai/videoInput) says —
   * a model that can see, on a Chat Completions wire the capability table
   * gives `videoInput` (per platform, as measured). Absent means no.
   */
  videoInput?: boolean;
  /**
   * Frames per second the endpoint should sample from an attached clip — the
   * part's `fps` field. Absent sends nothing, which the endpoint treats as
   * about 2. Measured on a 60 s 720p clip: 0.5 → 8,912 tokens in 20 s,
   * default → 35,642 in 125 s, 4 → 71,282. Stored clamped to 0.1–10
   * (`clampVideoFps`); only 0.5–4 were measured. It rides on the content part,
   * but which fps a clip carries is each request's decision: `ConnOptions`
   * carries the declaration and the plan writes it onto every admitted clip
   * (`RequestPlan.clipFps`, docs/feature/video-input.md §4).
   */
  videoFps?: number;
  /**
   * Answer detail on routes that support it. Responses sends `text.verbosity`;
   * supported Chat Completions models send `verbosity`. Absent sends nothing.
   */
  textVerbosity?: TextVerbosity;
  /**
   * Which fixed translation prompt format this model was trained on, if it is a
   * dedicated translation model rather than a general one.
   *
   * Declared rather than derived, same as `serverTools` and `pdfInput` above:
   * it is a property of the weights the author loaded, the model id behind a
   * local endpoint is free text they typed, and no probe can ask.
   *
   * Setting it is a *narrowing*, not a capability: `sakura` is one-way 日→中
   * and does not read instructions at all — asked a question it paraphrases it
   * back — so a model carrying this must never appear as a candidate for the
   * main model, or for any subagent other than `translate`. See
   * docs/feature/translate/01-execution-plan.md §1 不变量 2.
   *
   * Absent means "an ordinary model", which is what every row configured
   * before this existed reads as.
   */
  translateFormat?: TranslateFormat;
  /** Dedicated embedding/reranking model, excluded from conversation pickers. */
  retrieval?: ConnOptions["retrieval"];
  /**
   * Which transcription protocol an `asr`-type model speaks.
   *
   * The *identity* — "this row cannot hold a conversation, keep it out of
   * every chat picker" — is `type: "asr"` (`isAsrOnly`); this field only picks
   * the endpoint. The two always travel together: `normalizeAsrIdentity`
   * upgrades a row saved before the type existed (format set, type `text`)
   * and fills the format on an `asr` row missing one. See
   * docs/feature/asr/01-execution-plan.md §1 不变量 1.
   */
  asrFormat?: AsrFormat;
  /**
   * Price per second of audio, in the same currency column as everything
   * else (`token_usage.cost_usd`). Transcription bills by duration, not by
   * token, so the token prices above mean nothing for such a row; this is
   * what `lib/asr` multiplies the billed seconds by. Absent = unknown, and
   * the usage page cannot account for the run.
   */
  pricePerSecond?: number;
  /**
   * USD per generated image. The billing shape image endpoints usually use;
   * token pricing (priceIn/priceOut) still applies on top for the providers
   * that bill image generation as tokens. See `imageCostFor`.
   */
  pricePerImage?: number;
  /** Image-model capabilities. Meaningless (and unset) for text models. */
  caps?: ImageCaps;
  /**
   * Which of its channel's routes this model's requests take (plan §2.2).
   * Absent = the channel's primary route. The route fields above
   * (`ROUTE_PROFILE_KEYS`: thinking, output cap, temperature, structured
   * output, verbosity, hi-res, the probe's readings) are always *this* route's.
   */
  activeRoute?: ProtocolFamily;
  /**
   * The route fields of every other route this model has been configured on,
   * parked by family. Switching route swaps them with the flat fields
   * (`switchModelRoute`); a family with no entry was never configured and
   * sends nothing (invariant 3).
   */
  routes?: Partial<Record<ProtocolFamily, RouteProfile>>;
  /**
   * On a relay: this model's own upstream, over the channel's prefix table;
   * `"none"` = no upstream on purpose. Absent = follow the channel
   * (`lib/ai/relayUpstream.ts`). A model field, not a route one: every route
   * of a channel goes through the same relay.
   */
  relayUpstream?: RelayUpstreamChoice;
}

/**
 * 这个模型是不是一个只会翻译的模型。
 *
 * 一个函数而不是散在各处的 `!m.translateFormat`，因为它是一条**不变量**的
 * 判据（见 docs/feature/translate/01-execution-plan.md §1 第 2 条），而不变量
 * 需要一个可以被引用的名字。
 */
export function isTranslateOnly(m: Model): boolean {
  return m.translateFormat !== undefined;
}

/**
 * 这个模型是不是一个只会转写的模型（docs/feature/asr/01-execution-plan.md §1
 * 不变量 1）。同 `isTranslateOnly`：一个有名字的判据，不是散在各处的类型比较。
 *
 * 判据是**类型**，不是 `asrFormat`：00-research.md §4.1 原先只加标记、不加类型，
 * 后来为了列表能按类型筛、徽标能一眼认出而改成了类型即身份（同文 §4.1 补记）。
 * `asrFormat` 仍在，但只回答「走哪种转写接口」。
 */
export function isAsrOnly(m: Pick<Model, "type">): boolean {
  return m.type === "asr";
}

/**
 * 这个模型看不看得见图——判据在 `capability/media.ts`（媒体放行的模型那一半），
 * 从这里再导出，调用方不必知道它搬过家。
 */
export { canSeeImages } from "./capability/media";

/**
 * 这个模型在这条线路上能不能收整份 PDF。
 *
 * `pdfInput` 是模型上的声明（作者买的是这个模型读 PDF 的能力），但只有两族一定有拼法：
 * Chat Completions 的 `file` 片段与 Responses 的 `input_file`（openai.ts / responses.ts）。
 * Anthropic 族的 `document` 块多数兼容端会换成占位符静默吞掉，只有平台画像实测过的
 * （能力表 `capabilities.ts` 的 `pdfInput` 格，如火山方舟 Plan）才算数——所以这里按渠道的平台 × 线路问能力表，
 * 连同模型背后的中转站上游（Kiro、anti 上游的 Claude 在 Chat 线路上会丢 `file` 片段，第十五、十六个样本）。
 * 模型能在渠道的几条线路之间切换以后，声明就不能再在保存时按「当前线路」清掉——
 * 切到 ④ 族再切回来，作者不该重填一遍（channel-model-route-plan.md §3）。所以声明
 * 留着，能不能用在这里按线路回答；PDF 子代理的资格、委派时的拦截都问这一句。
 * 不给渠道（手里没有渠道列表的界面）时只看声明。
 *
 * 给了渠道时就是请求计划的媒体放行（`admittedMediaOf`）：历史里已有的 PDF 每一轮
 * 发不发，问的也是这一句。
 */
export function readsPdf(
  m: Pick<Model, "pdfInput" | "relayUpstream"> & { modelId?: string },
  provider?: Pick<Provider, "apiStandard" | "baseUrl" | "platform" | "upstreamPrefixes">,
): boolean {
  if (!m.pdfInput) return false;
  if (!provider) return true;
  return admittedMediaOf(m, provider).pdf;
}

/**
 * Another route on the model's channel that would carry its PDF, or undefined.
 * `provider` is the channel as the model's route sees it (`providerFor`), so its
 * own family is the one being left. A hint that says "move the model to another
 * route" names this one — on a relay, a route that merely *has* a PDF spelling
 * may still lose the file to the upstream behind it. "Would carry" is
 * `readsPdf`'s answer, so an unmeasured route counts as carrying, the same as
 * the request would treat it.
 */
export function pdfRouteFor(
  m: Pick<Model, "pdfInput" | "relayUpstream"> & { modelId?: string },
  provider: Provider,
): ProtocolFamily | undefined {
  const current = familyOf(provider.apiStandard);
  return channelEndpoints(provider).map((e) => e.family).find((f) => {
    if (f === current) return false;
    const route = routeProvider(provider, f);
    return !!route && readsPdf(m, route);
  });
}

/**
 * 读进来的一行（数据库或备份）在「转写身份」上的规范形。
 *
 * 类型是身份、`asrFormat` 是接口，两者必须同时成立：
 * - 带 `asrFormat` 的行一律是 `asr` 类型 —— 这是「转写模型 = 类型」之前的数据
 *   （当时身份在 `asrFormat` 上，类型存的是 `text`），不升级它就会回到对话列表里；
 * - `asr` 类型缺格式时补上默认格式（filetrans，`ASR_FORMATS[0]`）—— 否则转写连接无从选接口；
 *   同步格式是后来加的，缺格式的行只可能来自那之前。
 * 反方向（`asrFormat` 留在非 `asr` 行上）由保存路径清掉，这里不必管。
 */
export function normalizeAsrIdentity(m: Model): Model {
  if (m.asrFormat !== undefined && m.type !== "asr") return { ...m, type: "asr" };
  if (m.type === "asr" && m.asrFormat === undefined) return { ...m, asrFormat: ASR_FORMATS[0] };
  return m;
}

/** Shared DB/backup normalization, preserving stable model ids and bindings. */
export function normalizeModelIdentity(m: Model): Model {
  // Legacy retrieval registrations used type=text. Keep ids and project bindings.
  if (m.retrieval) return { ...m, type: isRerankFormat(m.retrieval.format) ? "rerank" : "embedding" };
  if (m.type === "embedding" || m.type === "rerank") {
    const format = m.type === "rerank" ? "cohere-rerank" : "openai-embedding";
    return { ...m, retrieval: { format, path: format === "cohere-rerank" ? "/v2/rerank" : "/v1/embeddings" } };
  }
  return normalizeAsrIdentity(m);
}

/** Dedicated retrieval endpoints cannot accept conversational messages. */
export function isRetrievalOnly(m: Pick<Model, "type" | "retrieval">): boolean {
  return m.type === "embedding" || m.type === "rerank" || !!m.retrieval;
}

/**
 * 能拿来对话的模型 —— 任何"选一个模型来干活"的列表都该走这里。
 *
 * 翻译模型被排除掉，而且**排除是无条件的**：Sakura 问它「你是什么模型」会把
 * 问题改写一遍还回来（实测 E1），给它中译日会输出中文（E2）——都不报错，
 * 都看起来像结果。绑错它的代价不是一次失败，是一批看不出问题的坏输出。
 *
 * 不含 `enabled` 过滤：调用方对"停用的模型要不要出现"各有各的答案（设置里
 * 要，选择器里不要），而这个函数只回答"它能不能对话"这一个问题。
 */
export function conversationalModels(models: readonly Model[]): Model[] {
  // 转写模型同样无条件排除：它的端点收的是一个音频 URL，不是 messages，作为
  // 主模型会让对话在第一轮就死掉（asr 执行方案 §1 不变量 1）。
  return models.filter((m) => !isTranslateOnly(m) && !isAsrOnly(m) && !isRetrievalOnly(m)
    && (distributionAllows("comfyui") || effectiveImageRoute("openai", m.caps) !== "comfyui"));
}

/**
 * 能当**对话模型**的模型 —— 对话类选择器（助手头部、角色扮演、各知识库模态、
 * 摘要模型、子代理的对话档位）列的就是它。比 `conversationalModels` 多排除出图 / 视频行：它们
 * 走的是生成接口，拿来对话第一轮就报错。
 *
 * 两者分开是因为 `conversationalModels` 还有别的读者要出图模型留在里面：
 * 子代理设置页从它里面分出 `imagegen` 档位的候选，出图面板的选择器也只列出图
 * 模型。那两处要的是「不是翻译 / 转写」，这里要的是「能对话」。
 */
export function chatModels(models: readonly Model[]): Model[] {
  return conversationalModels(models).filter((m) => m.type !== "image" && m.type !== "video");
}

/**
 * Whether a model may be picked *automatically* as the chat model — the first
 * model ever added, or the fallback when the stored selection went stale. A
 * new channel's starter list can open with an image model (火山方舟
 * pay-as-you-go brings only Seedream), which used to leave a fresh install
 * chatting with it. Same answer as `chatModels`, which the pickers use.
 */
export function canAutoSelectAsChat(m: Model): boolean {
  return chatModels([m]).length > 0;
}

/**
 * 模型绑定的组解析出来的价。没绑组 / 组已删 ⇒ `ZERO_FEE`（一分不收，量照记）。
 *
 * 解析发生在读模型的时候（`listModels`、`attachFees`），之后算钱的每一处都
 * 只读这个扁平结构，不再回头查组——回头查当前价，改一次价历史全变。
 */
export function feeOf(model: Pick<Model, "fee">): FeeConfig {
  return model.fee ?? ZERO_FEE;
}

/**
 * 把计费组解析进模型行。`listModels` 与每个从备份 / store 里拿到模型的地方
 * 都走它，所以「模型 → 价」只有这一条路径。
 */
export function attachFees(models: Model[], groups: FeeGroup[]): Model[] {
  const byId = new Map(groups.map((g) => [g.id, feeConfigOf(g)]));
  return models.map((m) => {
    const fee = m.feeGroupId ? byId.get(m.feeGroupId) : undefined;
    return fee ? { ...m, fee } : m.fee ? { ...m, fee: undefined } : m;
  });
}

/**
 * 一次对话请求的成本。
 *
 * `cachedTokens` 是 `inputTokens` 的**子集**（OpenAI、Gemini 的 usage 都这么
 * 报），而行上存的是**不重叠**的两个数，所以这里先把未命中的余量分出来再
 * 交给唯一的那份算式。
 *
 * 组不是 token 模式时（一个按次计价的中转挂了对话模型）照它自己的模式算：
 * 模式在组上，不在调用点上。
 *
 * `reportedCost`：上游报的金额（空 = 没报）。报了就是它——和用量行
 * （`recordUsage`）同一个口径，草稿上显示的数与账上记的数不会是两个。
 * 必填、没有默认值，理由同 `RecordedUsage`：漏传不会报错，只会显示 $0。
 */
export function costFor(
  model: Pick<Model, "fee">,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  reportedCost: number | null | undefined,
): number {
  return totalOf(costOf({ ...billedForTokens(feeOf(model), inputTokens, outputTokens, cachedTokens), reportedCost: reportedCost ?? null }));
}

/** 一次对话请求的全部计费依据——记账把它原样快照进用量行。 */
function billedForTokens(
  fee: FeeConfig,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
): Billed {
  const cache = Math.max(0, Math.min(cachedTokens, inputTokens));
  return {
    ...ZERO_BILLED,
    billingMode: fee.billingMode,
    inputTokens: Math.max(0, inputTokens - cache),
    cacheTokens: cache,
    outputTokens: Math.max(0, outputTokens),
    inputPrice: fee.inputPrice,
    cachePrice: fee.cachePrice,
    outputPrice: fee.outputPrice,
    requests: 1,
    requestPrice: fee.requestPrice,
  };
}

/**
 * 一次出图 / 转写请求的全部计费依据。
 *
 * 按规格的组数出的是「响应真的带回来几张 / 请求了多少秒」并去档位表里
 * 匹配单价；按 token 的组（gpt-image 那一类把出图计进 token 的）读回包的
 * usage。**不再是两种价相加**——旧的 `imageCostFor` 把 `pricePerImage` 与
 * token 价一并加上去，于是一个两边都填了的模型会被收两次；模式在组上，
 * 一次请求只按一种方式算。
 */
export function billedForSpec(
  fee: FeeConfig,
  counted: { outputUnits: number; inputImages?: number },
  raw: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number },
  reportedCost: number | null = null,
): { billed: Billed; priced: PricedSpec } {
  const priced = priceSpec(fee, raw, {
    outputUnits: counted.outputUnits,
    inputImages: counted.inputImages ?? 0,
  });
  const base = billedForTokens(fee, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, usage?.cachedTokens ?? 0);
  return {
    billed: {
      ...base,
      outputUnits: priced.outputUnits,
      outputUnitPrice: priced.outputUnitPrice,
      inputUnits: priced.inputUnits,
      inputUnitPrice: priced.inputUnitPrice,
      reportedCost,
    },
    priced,
  };
}

/**
 * 一次出图运行的成本估算（确认卡、生成对话框的「≈ $…」用它）。
 *
 * 估算时还没有响应，所以规格取请求参数、张数取要生成的张数；真正记账走
 * `billedForSpec` + `recordUsage`，两边共用 `priceSpec`，所以估的和记的不会
 * 是两套口径。
 */
export function imageCostFor(
  model: Pick<Model, "fee">,
  images: number,
  usage?: { inputTokens?: number; outputTokens?: number },
  raw: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
  inputImages = 0,
): number {
  const fee = feeOf(model);
  const { billed } = billedForSpec(fee, { outputUnits: Math.max(0, images), inputImages }, raw, usage);
  return totalOf(costOf(billed));
}

/**
 * 按规格计费的组在某个规格下的**单价**（每张 / 每秒 / 每条）。
 *
 * 确认卡上要写「¥0.00022 / 秒」这类费率，而费率现在是档位表里被这次规格
 * 命中的那一行。组不是按规格计价、没绑组、或者这个规格没命中任何档位时
 * 返回 undefined——卡上那一格随即写成虚线，而不是印一个 0 让人以为免费。
 */
export function unitRateFor(
  model: Pick<Model, "fee">,
  raw: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
): number | undefined {
  const fee = feeOf(model);
  if (fee.billingMode !== "spec") return undefined;
  // 数量取 1 只是为了让 `priceSpec` 认为「交付了」，它返回的单价与数量无关。
  const priced = priceSpec(fee, raw, { outputUnits: 1, inputImages: 0 });
  return priced.matched ? priced.outputUnitPrice : undefined;
}

/** Upper bound for the per-model context size setting (tokens). */
export const MAX_CONTEXT_SIZE = 2_000_000;

/** Upper bound for the per-model max-output setting (tokens). */
export const MAX_OUTPUT_SIZE = 1_048_576;

/**
 * Upper bound for the per-model sampling temperature.
 *
 * 2 rather than 1: OpenAI Chat Completions, Gemini and every OpenAI-compatible
 * relay accept up to 2, and the Anthropic path (whose own ceiling is 1) clamps
 * on its way to the wire rather than having the field refuse a legal value for
 * a model configured elsewhere.
 */
export const MAX_TEMPERATURE = 2;

export interface Prompt {
  id: string;
  name: string;
  content: string;
  /**
   * 'system' (selectable system prompt), a task id (overrides that task's
   * built-in instruction), or SNIPPET_SCENE (a reusable snippet the input
   * boxes offer for quick insertion — never auto-applied to anything).
   */
  scene: string;
  /**
   * Snippets only: the one section this snippet files under, or "" for the
   * 「未分组」 inbox that right-click saves land in. A *single* group rather
   * than tags — the picker reuses the model selector's section list, so the
   * organising axis costs no chip row, and the author answers one question
   * ("which shelf") instead of inventing a taxonomy. See
   * `docs/feature/prompt-snippets-ui-brief.md` → 开放问题 1.
   */
  group?: string;
  /** Snippets only: how many times it has been inserted (drives 「常用」). */
  useCount?: number;
  /** Snippets only: epoch ms of the last insertion; 0 / absent = never used. */
  lastUsedAt?: number;
}

/**
 * Scene value for quick-insert snippets. Deliberately not a task id — a
 * prompt with this scene overrides nothing; the input surfaces (自定义 task
 * box, chat) list it in their snippet picker instead.
 */
export const SNIPPET_SCENE = "snippet";

/**
 * `ALTER TABLE … ADD COLUMN`, skipped when the column is already there and
 * tolerant of losing the race to add it.
 *
 * "Read the columns, then add the missing ones" is not atomic, and this schema
 * check has historically run from more than one place. A second process (or a
 * second window) that added the column between the read and the write makes
 * SQLite answer `duplicate column name`, which is the outcome this function
 * was trying to produce anyway — so it is success, not failure.
 */
async function addColumn(
  db: Awaited<ReturnType<typeof Database.load>>,
  existing: { name: string }[],
  table: string,
  column: string,
  type: string,
): Promise<void> {
  if (existing.some((c) => c.name === column)) return;
  try {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (e) {
    if (!/duplicate column name/i.test(String(e))) throw e;
  }
}

export async function ensureAiSchema(db: Awaited<ReturnType<typeof Database.load>>) {
  await ensureFeeGroupSchema(db);
  await ensureModelGroupSchema(db);
  // 总体用量：跨项目、比任何一个项目活得久（lib/ai/usageRow.ts 的两处 sink）。
  await ensureUsageSchema(db, "global");
  // 端点学到的降级（learnedDb.ts）：不是作者的配置，备份与同步都不带它。
  await ensureLearnedSchema(db);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_standard TEXT NOT NULL DEFAULT 'openai',
      safety_settings TEXT,
      auth_mode TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  // Migrations: columns added to providers after the table shipped.
  const providerCols = await db.select<{ name: string }[]>(`PRAGMA table_info(providers)`);
  await addColumn(db, providerCols, "providers", "safety_settings", "TEXT");
  await addColumn(db, providerCols, "providers", "auth_mode", "TEXT");
  await addColumn(db, providerCols, "providers", "sort_order", "INTEGER");
  // NULL = never saved since platforms existed; read as inferred from the
  // address (resolvePlatform), written the next time the drawer saves the row.
  await addColumn(db, providerCols, "providers", "platform", "TEXT");
  // Routes (channel-model-route-plan.md P1). NULL on a row saved before them:
  // read as the one route its base_url / api_standard describe (legacyEndpoint).
  await addColumn(db, providerCols, "providers", "host", "TEXT");
  await addColumn(db, providerCols, "providers", "endpoints", "TEXT");
  // 计费组：这个渠道下新模型预填的组（feeGroup.ts）。
  await addColumn(db, providerCols, "providers", "default_fee_group_id", "TEXT");
  // 中转站上游前缀表（relayUpstream.ts），JSON 数组。NULL = 没配。
  await addColumn(db, providerCols, "providers", "upstream_prefixes", "TEXT");

  await db.execute(`
    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      price_in REAL NOT NULL DEFAULT 0,
      price_cached_in REAL NOT NULL DEFAULT 0,
      price_out REAL NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      prefix TEXT
    )
  `);

  // Migration: columns added to models after the table's first shipped shape.
  const modelCols = await db.select<{ name: string }[]>(`PRAGMA table_info(models)`);
  await addColumn(db, modelCols, "models", "prefix", "TEXT");
  await addColumn(db, modelCols, "models", "context_size", "INTEGER");
  await addColumn(db, modelCols, "models", "max_output", "INTEGER");
  await addColumn(db, modelCols, "models", "probed_at", "INTEGER");
  await addColumn(db, modelCols, "models", "price_per_image", "REAL");
  await addColumn(db, modelCols, "models", "caps", "TEXT");
  await addColumn(db, modelCols, "models", "reasoning_effort", "TEXT");
  await addColumn(db, modelCols, "models", "thinking_dialect", "TEXT");
  await addColumn(db, modelCols, "models", "thinking_category", "TEXT");
  await addColumn(db, modelCols, "models", "thinking_budget", "INTEGER");
  await addColumn(db, modelCols, "models", "server_tools", "TEXT");
  await addColumn(db, modelCols, "models", "pdf_input", "INTEGER");
  await addColumn(db, modelCols, "models", "temperature", "REAL");
  await addColumn(db, modelCols, "models", "translate_format", "TEXT");
  await addColumn(db, modelCols, "models", "structured_output", "TEXT");
  await addColumn(db, modelCols, "models", "asr_format", "TEXT");
  await addColumn(db, modelCols, "models", "retrieval", "TEXT");
  await addColumn(db, modelCols, "models", "price_per_second", "REAL");
  await addColumn(db, modelCols, "models", "probed_context_size", "INTEGER");
  await addColumn(db, modelCols, "models", "probed_max_output", "INTEGER");
  await addColumn(db, modelCols, "models", "text_verbosity", "TEXT");
  await addColumn(db, modelCols, "models", "vl_high_resolution", "INTEGER");
  await addColumn(db, modelCols, "models", "video_input", "INTEGER");
  await addColumn(db, modelCols, "models", "video_fps", "REAL");
  // P2: the route this model takes, and the other routes' parked fields.
  await addColumn(db, modelCols, "models", "active_route", "TEXT");
  await addColumn(db, modelCols, "models", "routes", "TEXT");
  // 计费组。价格从此不在模型行上（老的 price_* 列留着不删：一台机器可能
  // 从老版本升上来，迁移要读它们；删列还会让老版本读这张表直接失败）。
  await addColumn(db, modelCols, "models", "fee_group_id", "TEXT");
  // 「这一行的旧价格搬进组了」。NULL = 还没搬（包括老版本新加的行）。
  await addColumn(db, modelCols, "models", "fee_migrated", "INTEGER");
  // 这个模型自己选的中转站上游；NULL = 跟随渠道的前缀表。
  await addColumn(db, modelCols, "models", "relay_upstream", "TEXT");

  await db.execute(`
    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      scene TEXT NOT NULL DEFAULT 'system'
    )
  `);

  // Migration: the snippet library's three columns. `group` is a SQL keyword,
  // hence `grp` — the app-side field keeps the readable name.
  const promptCols = await db.select<{ name: string }[]>(`PRAGMA table_info(prompts)`);
  await addColumn(db, promptCols, "prompts", "grp", "TEXT");
  await addColumn(db, promptCols, "prompts", "use_count", "INTEGER");
  await addColumn(db, promptCols, "prompts", "last_used_at", "INTEGER");

  // 表结构就位之后才能搬数据：把模型行上的旧价格列归并成计费组。幂等、
  // 每行一次（`models.fee_migrated`），所以放在这里跑而不是另找一个启动钩子
  // ——凡是读这个库的路径都先过 ensureAiSchema，漏掉哪一条都会读到没价的模型。
  try {
    await migrateModelPricesToFeeGroups(db);
  } catch (e) {
    // 搬不动不该挡住应用启动：模型还在，价暂时读成 0，下次启动再试。
    console.warn("[configDb] 计费组迁移未完成：", e);
  }
  // Same place, same reason: every read of this database passes here first.
  try {
    await migrateThinkingDialects(db);
  } catch (e) {
    // A row left unmigrated thinks by the tables' category (自动) until the next start.
    console.warn("[configDb] 旧思考方言迁移未完成：", e);
  }
}

/**
 * Rewrite every row still carrying a legacy `thinking_dialect` — on the row or
 * in a parked route profile — into a category (`legacyThinking.ts`). The
 * column stays in the schema for older databases, and nothing reads it after
 * this. Idempotent: a migrated row carries no dialect. An old backup is
 * migrated by the same function as it is parsed (`parseConfigBundle`), so it
 * lands the way an upgraded machine does.
 */
export async function migrateThinkingDialects(db: Awaited<ReturnType<typeof Database.load>>): Promise<number> {
  const rows = await db.select<Record<string, unknown>[]>(
    `SELECT id, provider_id, thinking_category, thinking_dialect, active_route, routes FROM models
     WHERE thinking_dialect IS NOT NULL OR routes LIKE '%thinkingDialect%'`,
  );
  if (rows.length === 0) return 0;
  const channels = new Map((await listProviders(db)).map((p) => [p.id, p]));
  let n = 0;
  for (const r of rows) {
    const channel = channels.get(r.provider_id as string);
    let routes: unknown;
    try { routes = typeof r.routes === "string" ? JSON.parse(r.routes) : undefined; } catch { routes = undefined; }
    const pinned = parseRouteFamily(r.active_route);
    const family = pinned ?? (channel ? activeFamily({}, channel) : undefined);
    const out = migrateLegacyThinking({ thinkingCategory: r.thinking_category, thinkingDialect: r.thinking_dialect, routes }, family);
    if (!out) continue;
    const kept = out.routes && typeof out.routes === "object" && Object.keys(out.routes).length ? JSON.stringify(out.routes) : null;
    await db.execute(
      "UPDATE models SET thinking_category = ?, thinking_dialect = NULL, routes = ? WHERE id = ?",
      [out.thinkingCategory ?? null, kept, r.id],
    );
    n++;
  }
  return n;
}

// ─── Legacy plaintext key storage (migration only) ────────────────────────────
// Keys used to be stored in plaintext in the `api_keys` table. They now live in
// the OS keyring (see keyStore.ts). These helpers only exist so keyStore can
// migrate old rows out of the DB; no code path writes new keys here.

export async function loadLegacyKeyFromDb(
  db: Awaited<ReturnType<typeof Database.load>>,
  providerId: string,
): Promise<string | null> {
  const rows = await db.select<{ api_key: string }[]>(
    `SELECT api_key FROM api_keys WHERE provider_id = ?`,
    [providerId],
  );
  return rows[0]?.api_key ?? null;
}

export async function deleteLegacyKeyFromDb(
  db: Awaited<ReturnType<typeof Database.load>>,
  providerId: string,
): Promise<void> {
  await db.execute(`DELETE FROM api_keys WHERE provider_id = ?`, [providerId]);
}

/**
 * Every remaining plaintext key row.
 *
 * The per-provider lookup above only migrates a key when something asks for
 * that provider, so a provider the author stopped using keeps its key in
 * plaintext indefinitely — including after they deleted the provider from the
 * UI, since that path deletes the row it knows about and not one for an id it
 * no longer lists. Reading the whole table is what lets the migration finish
 * instead of trailing off (see `migrateLegacyKeys` in keyStore).
 */
export async function listLegacyKeyRows(
  db: Awaited<ReturnType<typeof Database.load>>,
): Promise<{ providerId: string; apiKey: string }[]> {
  const rows = await db.select<{ provider_id: string; api_key: string }[]>(
    `SELECT provider_id, api_key FROM api_keys`,
  );
  return rows
    .filter((r) => typeof r.provider_id === "string" && typeof r.api_key === "string" && r.api_key)
    .map((r) => ({ providerId: r.provider_id, apiKey: r.api_key }));
}

/**
 * Remove the legacy table itself.
 *
 * Emptying it is not enough: a deleted SQLite row leaves its bytes in the page
 * until something overwrites them, so the keys stay recoverable from the file
 * with a hex editor. Dropping the table and vacuuming rewrites the database
 * without them. VACUUM cannot run inside a transaction and may fail on a
 * database another window holds open — that is a cleanup shortfall, not a
 * migration failure, so it is tolerated separately.
 */
export async function dropLegacyKeyTable(
  db: Awaited<ReturnType<typeof Database.load>>,
): Promise<void> {
  await db.execute(`DROP TABLE IF EXISTS api_keys`);
  try {
    await db.execute("VACUUM");
  } catch (e) {
    console.warn("[configDb] dropped api_keys but could not VACUUM:", e);
  }
}

export async function listProviders(db: Awaited<ReturnType<typeof Database.load>>): Promise<Provider[]> {
  // Explicitly ordered rows first, in their order; never-moved rows (NULL)
  // after them, oldest first — see Provider.sortOrder.
  const rows = await db.select<Record<string, unknown>[]>(
    "SELECT id, name, base_url, api_standard, safety_settings, auth_mode, sort_order, platform, host, endpoints, default_fee_group_id, upstream_prefixes, created_at FROM providers ORDER BY (sort_order IS NULL) ASC, sort_order ASC, created_at ASC"
  );
  return rows.map(rowToProvider);
}

/**
 * One stored provider row → a normalized channel. Shared with the config
 * restore's reader in spirit (it builds the same shape from a backup and runs
 * the same `readChannel`), so a pre-routes row and a pre-routes backup become
 * the same channel.
 */
function rowToProvider(r: Record<string, unknown>): Provider {
  const baseUrl = typeof r.base_url === "string" ? r.base_url : "";
  const standard = parseApiStandard(r.api_standard);
  const platform = parseProviderPlatform(r.platform, standard);
  const apiStandard = usesVertexServiceAccount(platform) ? standard : migrateLegacyStandard(standard, baseUrl);
  return readChannel({
    id: r.id as string,
    name: r.name as string,
    baseUrl,
    // Re-labels pre-split rows (see migrateLegacyStandard); the row itself is
    // rewritten only when the author next saves the provider.
    apiStandard,
    safetySettings: parseSafetySettings(r.safety_settings),
    authMode: parseAuthMode(r.auth_mode, apiStandard),
    platform,
    host: typeof r.host === "string" ? r.host : undefined,
    endpoints: parseEndpoints(r.endpoints),
    sortOrder: typeof r.sort_order === "number" ? r.sort_order : undefined,
    defaultFeeGroupId: typeof r.default_fee_group_id === "string" && r.default_fee_group_id ? r.default_fee_group_id : undefined,
    upstreamPrefixes: parseUpstreamPrefixes(r.upstream_prefixes),
    createdAt: r.created_at as number,
  }, writtenBaseOf(r.endpoints));
}

/**
 * The read-side normalization of a channel, from whatever it was stored as.
 *
 * Three shapes arrive here: a row with routes; a row from before routes (no
 * `endpoints`) — its one route is the legacy columns (`legacyEndpoint`), with
 * the path stored only where it differs from the platform's convention, so no
 * request changes (plan §5.2); and a row with routes that an **older build**
 * edited since — it rewrote base_url / api_standard and knows nothing of
 * routes, so its edit is the newer truth for the primary route, which is
 * rebuilt from the columns while the other routes stay.
 */
export function readChannel(p: Provider, writtenBase?: string): Provider {
  let endpoints = p.endpoints;
  let host = p.host;
  // With the marker, "diverged" means the columns changed since this build
  // wrote them — not that today's platform table computes another address,
  // which is exactly what a route with no stored path is supposed to follow.
  const diverged = endpoints?.length
    ? writtenBase !== undefined
      ? writtenBase !== p.baseUrl || standardOf(endpoints[0]) !== p.apiStandard
      : legacyColumnsDiverged({ ...p, host }, endpoints)
    : false;
  if (endpoints?.length && diverged) {
    const legacy = legacyEndpoint(p);
    endpoints = [legacy.endpoint, ...endpoints.slice(1).filter((e) => e.family !== legacy.endpoint.family)];
    host = legacy.host || host;
  }
  return normalizeChannel({ ...p, host, endpoints });
}

const API_STANDARDS: ApiStandard[] = [
  "openai",
  "openai_compat",
  "openai_responses",
  "openai_responses_compat",
  "gemini",
  "gemini_compat",
  "gemini_interactions",
  "gemini_interactions_compat",
  "anthropic",
  "anthropic_compat",
  "dashscope_compat",
];

/**
 * Narrow a stored `api_standard` to the union instead of asserting it.
 *
 * The column is free text: rows predate the current names, backups and hand
 * edits land here unchecked, and a bare `as ApiStandard` hands the rest of the
 * app a value no `switch` covers. Anything unrecognised becomes
 * `openai_compat`, which is where the dispatch sent it anyway (everything
 * that is not `gemini` takes the OpenAI adapter) — so this narrows the type
 * without changing which adapter a provider talks to.
 */
function parseApiStandard(raw: unknown): ApiStandard {
  return API_STANDARDS.includes(raw as ApiStandard) ? (raw as ApiStandard) : "openai_compat";
}

/**
 * Narrow a stored `auth_mode`, and drop one the standard can't use.
 *
 * The second half matters when a provider is switched from compat back to
 * official: the row keeps its old `bearer`, and honouring that on
 * api.anthropic.com sends a credential it rejects. Reading it against the
 * standard means the stale value is inert rather than breaking the request.
 */
function parseAuthMode(raw: unknown, standard: ApiStandard): AuthMode | undefined {
  const allowed = authModesFor(standard);
  return allowed.includes(raw as AuthMode) ? (raw as AuthMode) : undefined;
}

function parseSafetySettings(raw: unknown): GeminiSafetySettings | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    return JSON.parse(raw) as GeminiSafetySettings;
  } catch {
    return undefined;
  }
}

/**
 * The write for one provider, as a statement rather than an execution.
 *
 * Split out so the config restore can hand the whole batch to `sqlTransaction`
 * (which runs it on one connection, atomically) without restating the columns
 * — the schema stays described in exactly one place. Same for the model and
 * prompt builders below.
 */
export function providerUpsert(p: Provider): SqlStatement {
  const c = normalizeChannel(p);
  // A real upsert, NOT `INSERT OR REPLACE`: that is a DELETE followed by an
  // INSERT, and `models.provider_id` declares `ON DELETE CASCADE`. sqlx (which
  // backs tauri-plugin-sql) connects with `foreign_keys = ON` by default, so
  // renaming a provider — or importing a config over an existing one — would
  // take every model configured under it with it. `created_at` is deliberately
  // left out of the update: editing a provider must not re-date it.
  return {
    sql: `INSERT INTO providers (id, name, base_url, api_standard, safety_settings, auth_mode, sort_order, platform, host, endpoints, default_fee_group_id, upstream_prefixes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       base_url = excluded.base_url,
       api_standard = excluded.api_standard,
       safety_settings = excluded.safety_settings,
       auth_mode = excluded.auth_mode,
       sort_order = excluded.sort_order,
       platform = excluded.platform,
       host = excluded.host,
       endpoints = excluded.endpoints,
       default_fee_group_id = excluded.default_fee_group_id,
       upstream_prefixes = excluded.upstream_prefixes`,
    values: [
      c.id,
      c.name,
      // The legacy columns hold the primary route, always — an older build
      // reading this row talks to exactly what this one's primary route does.
      c.baseUrl,
      c.apiStandard,
      c.safetySettings ? JSON.stringify(c.safetySettings) : null,
      c.authMode ?? null,
      c.sortOrder ?? null,
      // Only a platform the address doesn't already name (platformToStore):
      // an inferred one is left NULL so it keeps following the table.
      platformToStore(c) ?? null,
      c.host ?? null,
      // The primary route carries the base_url written beside it, so a read can
      // tell an older build's edit to the columns (they no longer match) from a
      // platform convention that moved since (they still do) — routes.ts
      // `writtenBaseOf`.
      JSON.stringify(c.endpoints!.map((e, i) => (i === 0 ? { ...e, writtenBase: c.baseUrl } : e))),
      c.defaultFeeGroupId ?? null,
      c.upstreamPrefixes?.length ? JSON.stringify(c.upstreamPrefixes) : null,
      c.createdAt,
    ],
  };
}

/**
 * One provider's new list position. The reorder actions batch these — one per
 * provider, whole list at once — through `sqlTransaction`, so a crash mid-way
 * can't leave two providers claiming one slot.
 */
export function providerOrderUpdate(id: string, sortOrder: number): SqlStatement {
  return {
    sql: `UPDATE providers SET sort_order = ? WHERE id = ?`,
    values: [sortOrder, id],
  };
}

export async function saveProvider(
  db: Awaited<ReturnType<typeof Database.load>>,
  p: Provider
): Promise<void> {
  const { sql, values } = providerUpsert(p);
  await db.execute(sql, values);
}

export async function deleteProvider(
  db: Awaited<ReturnType<typeof Database.load>>,
  id: string
): Promise<void> {
  // Delete the dependent model rows explicitly rather than relying on the
  // declared `ON DELETE CASCADE`: whether SQLite enforces it depends on a
  // per-connection `PRAGMA foreign_keys`, which nothing in this app sets — it
  // is whatever the driver happens to default to. Doing it here makes the
  // outcome the same either way, instead of leaving orphan rows that reappear
  // on the next launch if the default ever changes.
  await db.execute("DELETE FROM models WHERE provider_id = ?", [id]);
  await db.execute("DELETE FROM providers WHERE id = ?", [id]);
}

export async function listModels(
  db: Awaited<ReturnType<typeof Database.load>>,
  providerId?: string
): Promise<Model[]> {
  const sql = providerId
    ? "SELECT * FROM models WHERE provider_id = ? ORDER BY name ASC"
    : "SELECT * FROM models ORDER BY name ASC";
  const args = providerId ? [providerId] : [];
  const rows = await db.select<Record<string, unknown>[]>(sql, args);
  // 价在这里就解析好挂上：往后每个算钱的调用点只读 `Model.fee`，没有第二条
  // 「模型 → 价」的路径可以走岔。
  return attachFees(rows.map(rowToModel), await listFeeGroups(db));
}

/**
 * 这一行的价从哪里来，决定 `fee_migrated` 写什么：
 * - `local`：本机新代码手里的模型（抽屉、探测回写、渠道合并）。绑了组就盖章；
 *   **没绑组时沿用这一行原来的标记**——启动时的迁移万一没跑完（它失败只 warn），
 *   库里还有没搬的行，这时一次保存不能替它盖章，否则旧价再也归不了组、从此按
 *   0 计。新行没有原来的标记，读作 NULL：新建模型的旧价列全是 0，迁移只盖章。
 * - `restored`：v3 备份包里的模型。绑没绑组都是源机器上决定过的，盖章——
 *   新机器上没有这一行，「沿用」会读成 NULL，一个在源机器上主动不绑的模型
 *   就会被迁移按旧价绑回去。
 * - `legacy`：只有旧的 `price_*` 列可信（v2 及更早的备份包），强制 NULL，
 *   让迁移按旧价归组——和老机器升上来是同一条路。
 */
type ModelPricing = "local" | "restored" | "legacy";

/**
 * `INSERT OR REPLACE` 是先删旧行再插新行，列清单里没有的列一律回到默认值。
 * `fee_migrated` 没有默认值，所以它**必须在列清单里**：漏掉它，每写一次模型
 * 行（抽屉保存、渠道合并、配置还原）标记就被清回 NULL，下次启动迁移把这行
 * 当成老版本留下的，按从不清零的旧价列重新归组——改过价的组长出重复组，
 * 主动解绑的模型被绑回去。
 *
 * `pricing` 是必填的：`.map(modelUpsert)` 会把下标塞进第二个参数，必填加
 * 字面量联合让编译器当场点名，每个调用方都得想清楚这一行算哪一种。
 */
export function modelUpsert(m: Model, pricing: ModelPricing): SqlStatement {
  // 沿用原来的标记要在 SQL 里读：REPLACE 删旧行之前，VALUES 里的子查询已经
  // 求值（sqlite3 实测），而调用方手里的 `Model` 不带这个库内标记。
  const keep = pricing === "local" && !m.feeGroupId;
  return {
    sql: `INSERT OR REPLACE INTO models
      (id, provider_id, model_id, name, type, price_in, price_cached_in, price_out, enabled, prefix, context_size, max_output, probed_at, price_per_image, caps, reasoning_effort, thinking_category, thinking_budget, server_tools, pdf_input, temperature, translate_format, structured_output, probed_context_size, probed_max_output, asr_format, price_per_second, text_verbosity, vl_high_resolution, video_input, video_fps, active_route, routes, fee_group_id, relay_upstream, retrieval, fee_migrated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${keep ? "(SELECT fee_migrated FROM models WHERE id = ?)" : "?"})`,
    // The flat columns are the current route's (lib/ai/routes.ts), which is
    // also all an older build reads; the other routes ride in `routes`.
    values: [m.id, m.providerId, m.modelId, m.name, m.type, m.priceIn, m.priceCachedIn, m.priceOut, m.enabled ? 1 : 0, m.prefix ?? null, m.contextSize ?? null, m.maxOutput ?? null, m.probedAt ?? null, m.pricePerImage ?? null, m.caps ? JSON.stringify(m.caps) : null, m.reasoningEffort ?? null, m.thinkingCategory ?? null, m.thinkingBudget ?? null, m.serverTools?.length ? JSON.stringify(m.serverTools) : null, m.pdfInput ? 1 : null, m.temperature ?? null, m.translateFormat ?? null, m.structuredOutput ?? null, m.probedContextSize ?? null, m.probedMaxOutput ?? null, m.asrFormat ?? null, m.pricePerSecond ?? null, m.textVerbosity ?? null, m.vlHighResolution ? 1 : null, m.videoInput ? 1 : null, m.videoFps ?? null, m.activeRoute ?? null, m.routes && Object.keys(m.routes).length ? JSON.stringify(m.routes) : null, m.feeGroupId ?? null, m.relayUpstream ?? null, m.retrieval ? JSON.stringify(m.retrieval) : null, keep ? m.id : pricing === "legacy" ? null : 1],
  };
}

export async function saveModel(
  db: Awaited<ReturnType<typeof Database.load>>,
  m: Model
): Promise<void> {
  // 抽屉、探测回写、新增：本机新代码手里的 `Model`。
  const { sql, values } = modelUpsert(m, "local");
  await db.execute(sql, values);
}

export async function deleteModel(
  db: Awaited<ReturnType<typeof Database.load>>,
  id: string
): Promise<void> {
  await db.execute("DELETE FROM models WHERE id = ?", [id]);
}

export async function listPrompts(
  db: Awaited<ReturnType<typeof Database.load>>
): Promise<Prompt[]> {
  const rows = await db.select<Record<string, unknown>[]>(
    "SELECT id, name, content, scene, grp, use_count, last_used_at FROM prompts ORDER BY name ASC"
  );
  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    content: r.content as string,
    scene: r.scene as string,
    group: (r.grp as string | null) ?? "",
    useCount: (r.use_count as number | null) ?? 0,
    lastUsedAt: (r.last_used_at as number | null) ?? 0,
  }));
}

export function promptUpsert(p: Prompt): SqlStatement {
  return {
    sql: `INSERT OR REPLACE INTO prompts (id, name, content, scene, grp, use_count, last_used_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    values: [p.id, p.name, p.content, p.scene, p.group ?? "", p.useCount ?? 0, p.lastUsedAt ?? 0],
  };
}

export async function savePrompt(
  db: Awaited<ReturnType<typeof Database.load>>,
  p: Prompt
): Promise<void> {
  const { sql, values } = promptUpsert(p);
  await db.execute(sql, values);
}

export async function deletePrompt(
  db: Awaited<ReturnType<typeof Database.load>>,
  id: string
): Promise<void> {
  await db.execute("DELETE FROM prompts WHERE id = ?", [id]);
}

function rowToModel(r: Record<string, unknown>): Model {
  return normalizeModelIdentity({
    id: r.id as string,
    providerId: r.provider_id as string,
    modelId: r.model_id as string,
    name: r.name as string,
    type: parseModelType(r.type),
    priceIn: r.price_in as number,
    priceCachedIn: r.price_cached_in as number,
    priceOut: r.price_out as number,
    enabled: (r.enabled as number) === 1,
    prefix: (r.prefix as string | null) ?? undefined,
    contextSize: (r.context_size as number | null) ?? undefined,
    maxOutput: (r.max_output as number | null) ?? undefined,
    // Absent unless a real number is stored — see Model.temperature on why 0
    // must survive as a value rather than collapsing into "unset".
    temperature: typeof r.temperature === "number" ? r.temperature : undefined,
    probedAt: (r.probed_at as number | null) ?? undefined,
    probedContextSize: typeof r.probed_context_size === "number" ? r.probed_context_size : undefined,
    probedMaxOutput: typeof r.probed_max_output === "number" ? r.probed_max_output : undefined,
    pricePerImage: (r.price_per_image as number | null) ?? undefined,
    caps: parseImageCaps(r.caps),
    reasoningEffort: parseReasoningEffort(r.reasoning_effort),
    thinkingCategory: parseThinkingCategory(r.thinking_category),
    thinkingBudget: typeof r.thinking_budget === "number" ? r.thinking_budget : undefined,
    serverTools: parseServerTools(r.server_tools),
    // Absent for anything but an explicit 1 — the column is free-typed like
    // the rest, and "no declaration" must stay one representation.
    pdfInput: r.pdf_input === 1 ? true : undefined,
    vlHighResolution: r.vl_high_resolution === 1 ? true : undefined,
    videoInput: r.video_input === 1 ? true : undefined,
    videoFps: clampVideoFps(r.video_fps),
    textVerbosity: parseTextVerbosity(r.text_verbosity),
    translateFormat: parseTranslateFormat(r.translate_format),
    structuredOutput: parseStructuredOutputMode(r.structured_output),
    asrFormat: parseAsrFormat(r.asr_format),
    retrieval: parseRetrievalConfig(r.retrieval),
    pricePerSecond: typeof r.price_per_second === "number" ? r.price_per_second : undefined,
    feeGroupId: typeof r.fee_group_id === "string" && r.fee_group_id ? r.fee_group_id : undefined,
    activeRoute: parseRouteFamily(r.active_route),
    routes: parseRouteProfiles(r.routes),
    relayUpstream: parseRelayUpstreamChoice(r.relay_upstream),
  });
}

/**
 * Every type, in the order the drawer's chips and the list filter show them.
 * One list: the drawer, the filter and both readers (this file, configTransfer)
 * used to keep their own copies, and a type added to one of four is a row that
 * saves fine and reads back as "text".
 */
export const MODEL_TYPES: readonly ModelType[] = ["text", "multimodal", "vision", "image", "video", "asr", "embedding", "rerank"];

/**
 * Narrow a stored `type` to the union instead of asserting it, for the same
 * reason `parseApiStandard` exists next door: the column is free text, and an
 * unrecognised value made the model vanish from *both* the text and the image
 * pickers with nothing on screen to say why. "text" is where a model with no
 * declared type belonged before the column existed.
 *
 * An older build reading a newer row therefore sees `vision` as `text` (it
 * loses image input until retyped) and `asr` as `text` — which stays out of the
 * chat pickers there anyway, because that build still keys on `asrFormat`.
 */
export function parseModelType(raw: unknown): ModelType {
  return MODEL_TYPES.includes(raw as ModelType) ? (raw as ModelType) : "text";
}

/** Every declared format, for the settings drawer to render. */
export const TRANSLATE_FORMATS: readonly TranslateFormat[] = ["sakura"];

/**
 * Narrow a stored `translate_format`, same as `parseModelType` next door — but
 * the fallback is the opposite direction. An unrecognised value must read as
 * "not a translation model", never as a guess: getting it wrong the other way
 * would silently exclude an ordinary model from every picker in the app.
 */
export function parseTranslateFormat(raw: unknown): TranslateFormat | undefined {
  return TRANSLATE_FORMATS.includes(raw as TranslateFormat) ? (raw as TranslateFormat) : undefined;
}

/**
 * Every declared transcription format, for the settings drawer to render.
 * The first one is the default `normalizeAsrIdentity` fills into a formatless
 * `asr` row — it stays filetrans, because every such row predates the sync
 * format and was bound to a *-filetrans id.
 */
export const ASR_FORMATS: readonly AsrFormat[] = ["dashscope-filetrans", "dashscope-sync"];

/**
 * Same direction as `parseTranslateFormat`: an unrecognised value must read as
 * "not a transcription model" — wrong that way it becomes a usable ordinary
 * model, wrong the other way it vanishes from every picker.
 */
export function parseAsrFormat(raw: unknown): AsrFormat | undefined {
  return ASR_FORMATS.includes(raw as AsrFormat) ? (raw as AsrFormat) : undefined;
}

/**
 * The values this build can honour. Records rather than arrays so that adding a
 * member to either union fails `tsc` here until it is listed — an unlisted value
 * would otherwise be dropped from every stored model the day it ships.
 */
const IMAGE_ROUTES: Record<ImageRoute, true> = {
  "images-api": true, chat: true, gemini: true, dashscope: true, comfyui: true, ark: true, responses: true, minimax: true, midjourney: true,
};
const IMAGE_DIALECT_IDS: Record<ImageDialect, true> = {
  generic: true, "nanobanana-3": true, "nanobanana-2": true, nanobanana: true, "gpt-image-2": true, "gpt-image-2.5": true, "grok-imagine": true, "wan2.7": true, "qwen-image": true,
  "seedream-5-pro": true, "seedream-5-lite": true, "seedream-4": true,
};

const listed = (table: object, v: unknown): boolean =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(table, v);

/**
 * Narrow an image model's `caps` — the stored JSON text, or the object a backup
 * carries — field by field. Shared by the DB read and `parseConfigBundle`.
 *
 * Every consumer reads these fields without a second check (`caps.sizes.join`
 * in the model drawer, `.map` in the image modal, `comfy.workflow` parsed as
 * text), so a cast here turned a hand-edited backup into a crash on a page far
 * from the restore. A field this build cannot read degrades to absent on its
 * own; nothing readable at all → no caps. See config-backup-plan.md §5.5.
 */
export function parseImageCaps(raw: unknown): ImageCaps | undefined {
  let value = raw;
  if (typeof raw === "string") {
    if (!raw) return undefined;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;

  const caps: ImageCaps = { ...parseImageOutputCaps(r), ...(parseImageOptions(r.options) ? { options: parseImageOptions(r.options) } : {}) };
  if (typeof r.edit === "boolean") caps.edit = r.edit;
  if (listed(IMAGE_DIALECT_IDS, r.dialect)) caps.dialect = r.dialect as ImageDialect;
  // An empty list is kept: it means "send no size", which absent does not.
  if (Array.isArray(r.sizes)) {
    caps.sizes = r.sizes.filter((s): s is string => typeof s === "string" && s.length > 0);
  }
  if (typeof r.maxRefs === "number" && Number.isInteger(r.maxRefs) && r.maxRefs > 0) {
    caps.maxRefs = r.maxRefs;
  }
  if (listed(IMAGE_ROUTES, r.route)) caps.route = r.route as ImageRoute;
  if (typeof r.asyncTask === "boolean") caps.asyncTask = r.asyncTask;
  const comfy = r.comfy as Record<string, unknown> | null | undefined;
  if (comfy && typeof comfy === "object" && typeof comfy.workflow === "string") {
    caps.comfy = { workflow: comfy.workflow };
  }
  return Object.keys(caps).length ? caps : undefined;
}
