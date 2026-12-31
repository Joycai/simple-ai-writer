import type { ImageOptions } from "./imageOptions";
import type { ImageCapabilityOverrides, ImageParamSelection, ImageDialect } from "./imageDialects";
import type { ImageRoute, ApiStandard, AuthMode, TextVerbosity, ProtocolFamily } from "./types";
import type { ComfyWorkflowConfig } from "../comfy/workflow";
import { routeConventions, effectiveImageRoute } from "./imageRoute";
import type { GeminiSafetySettings } from "./safety";
import type { PlatformId } from "./platforms";
import type { Endpoint, RouteProfile } from "./routes";
import type { UpstreamPrefix, RelayUpstreamChoice } from "./relayUpstream";
import type { FeeConfig } from "./feeGroup";
import type { ReasoningEffort, ThinkingCategoryId } from "./reasoning";
import type { ServerToolId } from "./serverTools";
import type { StructuredOutputMode } from "./jsonMode";
import type { ConnOptions } from "./conn";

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
 * Every declared transcription format, for the settings drawer to render.
 * The first one is the default `normalizeAsrIdentity` fills into a formatless
 * `asr` row — it stays filetrans, because every such row predates the sync
 * format and was bound to a *-filetrans id.
 */
export const ASR_FORMATS: readonly AsrFormat[] = ["dashscope-filetrans", "dashscope-sync"];
