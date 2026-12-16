import { distributionAllows } from "../distribution";
import { withAiActivity } from "../aiActivity";
import i18n from "../../i18n";
import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import { imageEvents } from "./imageEvents";
import type { ImageOptions } from "./imageOptions";
import type { ConnOptions } from "./conn";
import { geminiImageThinkingLevel, gptImageComplexity } from "./modelPresets";
import { imageTaskKey, readImageTask, reserveImageTask, saveImageTask, forgetImageTask } from "./imageTasks";
import { validateGeneratedImage } from "../image/validateGenerated";
import { captureImageEvidence, type ImageEvidence } from "./imageEvidence";
import { usesVertexServiceAccount } from "./platforms";
import { isNanoBanana3 } from "./vertexExpress";
import { vertexDeployment } from "./vertexServiceAccount";
import { resolvedImageCaps } from "./imageFamily";
import type { ImageDialect } from "./imageDialects";
/**
 * Image generation client — the sibling of `streamCompletion` for models that
 * return pictures instead of prose.
 *
 * Separate from conversational StreamChunk: image transports return complete
 * artifacts and evidence, with optional SSE previews and completed images.
 * They do not run the conversational tool loop.
 *
 * One entry point for both generation and editing: every provider expresses an
 * edit as "the same endpoint, with input images attached", so a second function
 * would only push provider branching out to the callers. `req.images` being
 * non-empty *is* the edit request. See docs/feature/image-generation-plan.md §2.
 */

import {
  analyzeComfyWorkflow, injectComfyInputs, parseComfySize, parseComfyWorkflow,
  type ComfyWorkflowConfig,
} from "../comfy/workflow";
import { fetch } from "../http";
import { beginImageApiLog, type ImageCallLogger } from "./apiLog";
import { convertToGeminiContents, geminiErrorBody, geminiModelRequestUrl, geminiRequestAuth } from "./gemini";
import { toSafetySettingsArray } from "./safety";
import type { GeminiSafetySettings } from "./safety";
import type { Model, Provider } from "./configDb";
import { effectiveAsyncTask, effectiveImageRoute } from "./imageRoute";
import { usageSnapshot } from "./streamUsage";
import { ProviderHttpError, ProviderRefusalError, ProviderTaskFailedError, type ApiStandard, type AuthMode, type ImageRoute } from "./types";
import { retryableModelFailure } from "./modelGroupRun";
import { openaiUrl, trimBase } from "./urls";

/** The provider coordinates every image call needs. */
export interface ImageConn extends Pick<ConnOptions, "reasoningEffort" | "platform" | "vertexAccountId"> {
  options?: ImageOptions;
  dialect?: ImageDialect;
  baseUrl: string;
  apiKey: string;
  standard: ApiStandard;
  /** How to present the key. Compat endpoints only; officials have one scheme. */
  authMode?: AuthMode;
  modelId: string;
  safetySettings?: GeminiSafetySettings;
  /**
   * The model's declared route (`ImageCaps.route`), as stored. Never read
   * directly — `effectiveImageRoute` turns it and `standard` into the endpoint.
   */
  route?: ImageRoute;
  /** dashscope route only: submit-and-poll. Read through `effectiveAsyncTask`. */
  asyncTask?: boolean;
  /** comfyui route only: the model's imported workflow (ImageCaps.comfy). */
  comfy?: ComfyWorkflowConfig;
}

/**
 * The conn an image model's calls take: its current route's provider
 * (`providerFor`) and its declarations exactly as stored — which endpoint they
 * resolve to is `generateImage`'s question, asked of `effectiveImageRoute`.
 * One builder for every caller, so none of them can pass a pre-resolved or
 * half-copied route.
 */
export function imageConnOf(
  model: Pick<Model, "modelId" | "caps" | "reasoningEffort">,
  provider: Pick<Provider, "baseUrl" | "apiStandard" | "authMode" | "safetySettings" | "platform"> & Partial<Pick<Provider, "id">>,
  apiKey: string,
): ImageConn {
  return {
    platform: provider.platform,
    ...(usesVertexServiceAccount(provider.platform) ? { vertexAccountId: provider.id } : {}),
    baseUrl: provider.baseUrl,
    apiKey,
    standard: provider.apiStandard,
    authMode: provider.authMode,
    modelId: model.modelId,
    reasoningEffort: model.reasoningEffort,
    safetySettings: provider.safetySettings,
    options: model.caps?.options,
    dialect: resolvedImageCaps(model.modelId, model.caps)?.dialect,
    route: model.caps?.route,
    asyncTask: model.caps?.asyncTask,
    comfy: model.caps?.comfy,
  };
}

/**
 * How a submitted image task is getting on, for the routes that poll.
 *
 * The two async routes take **minutes** (their deadline is 10) and, once the
 * author has approved, the only thing above this layer is a tool step sitting
 * on "running" — which is what a dead endpoint looks like too. Reported here
 * rather than timed from outside because only this loop knows the endpoint is
 * still answering, and (on DashScope) whether the task is queued or drawing.
 *
 * `timeoutMs` is the useful half: it turns "is this stuck?" into "it has eight
 * more minutes before it gives up".
 */
export interface ImageProgress {
  /**
   * What the endpoint says it is doing. Omitted where it cannot say — ComfyUI's
   * history only records *finished* runs, so an absent entry means queued or
   * drawing and there is no way to tell which.
   */
  phase?: "queued" | "running";
  /** Polls made so far. */
  polls: number;
  /** Milliseconds since the task was submitted. */
  elapsedMs: number;
  /** When this task will be abandoned. */
  timeoutMs: number;
}

interface ImageRequest {
  /** Settlement runs before materialization, including failed downloads. */
  onSettled?: (result: ImageResult) => Promise<void>;
  onPreview?: (image: GeneratedImage) => void;
  /** Internal per-invocation evidence, never persisted as request parameters. */
  evidence?: ImageEvidence;
  prompt: string;
  /** Input images as base64 data URLs. Non-empty turns the call into an edit. */
  images?: string[];
  /** Input images are references for a new image, not a requested edit. */
  referenceOnly?: boolean;
  /**
   * Edit mask as a base64 data URL — transparent where the model may repaint.
   * OpenAI's edits endpoint only; the other routes have no equivalent field
   * and ignore it rather than failing.
   */
  mask?: string;
  /** How many images to return. Providers cap this; the caller should too. */
  n?: number;
  /**
   * Called by the submit-and-poll routes while they wait. Never called by the
   * synchronous ones: one request has nothing to report between "sent" and
   * "answered", and inventing a tick there would be an animation, not a fact.
   */
  onProgress?: (p: ImageProgress) => void;
  /**
   * Negative prompt — what must not appear. Only the comfyui route has a wire
   * spelling for it (the workflow's negative node); every other route ignores
   * it, and callers there keep folding it into the prompt via `specToPrompt`.
   * Never folded into a ComfyUI positive prompt: SD attracts what it reads,
   * so "Avoid: watermark" in the positive *invites* watermarks.
   */
  negative?: string;
  /** e.g. "1024x1024". Omitted when the model declares no supported sizes. */
  size?: string;
  /**
   * e.g. "9:16". Gemini's image models take the framing this way rather than
   * as pixel dimensions; the OpenAI-shaped routes ignore it and use `size`.
   */
  aspect?: string;
  /**
   * Gemini resolution tier — "1K" | "2K" | "4K", sent as
   * `imageConfig.imageSize`. Only the gemini route has a spelling for it; the
   * chat route folds it into the prompt like the other framing fields.
   */
  imageSize?: string;
  /**
   * OpenAI quality tier — "low" | "medium" | "high". GPT-Image models only;
   * omitted means the endpoint's own default ("auto"). The other routes have
   * no such field and ignore it.
   */
  quality?: string;
  /**
   * Keep the (single, PNG) input's background transparent — the ark route's
   * `background: "transparent"` + `output_format: "png"`. The subject may
   * still change shape (an arrow turned from right to up stays a cut-out);
   * what is promised is a see-through background, so an edit that asks for
   * one to be filled ("add a sky behind it") must not ask for this — measured,
   * it paints the sky *inside* the subject instead (docs/api/landscape.md §7
   * 第十三个样本). The other routes have no such field and ignore it.
   */
  transparentBackground?: boolean;
  /** Extra top-level request fields, mirroring StreamOptions.extraBody. */
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface GeneratedImage {
  layer?: { name?: string; description?: string; zIndex?: number; boundingBox?: unknown };
  /** base64 data URL — every adapter normalizes to this, URLs included. */
  dataUrl: string;
  mime: string;
}

export interface ImageResult {
  /** Stable for this generation; reused by every accounting path. */
  requestId?: string;
  evidence?: ImageEvidence;
  images: GeneratedImage[];
  /** Commentary some models return alongside the picture (Gemini does). */
  text?: string;
  /** Reported only by providers that meter image generation as tokens. */
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
}

/** Thrown when the endpoint answered, but with no image in it. */
export class NoImageError extends Error {
  constructor(detail?: string) {
    super(detail ? `The model returned no image: ${detail}` : "The model returned no image.");
    this.name = "NoImageError";
  }
}

/**
 * An error the endpoint reported, with the parts a decision can be made on
 * kept apart from the prose.
 *
 * The message still reads the way it always did (it is what the author sees),
 * but `status`, `code` and `param` are what code branches on. Matching a
 * regex against the concatenated message is how `Unsupported parameter: 'x'
 * is not supported with this model.` came to mean "this endpoint cannot edit"
 * — and every such misread costs a second, billable generation.
 */
export class ImageHttpError extends ProviderHttpError {
  /** The raw response body, for display and for last-resort matching. */
  readonly body: string;
  /** OpenAI-shaped `error.code`, when the body carried one. */
  readonly code?: string;
  /** OpenAI-shaped `error.param` — the field the endpoint objected to. */
  readonly param?: string;
  /**
   * `task` when the endpoint had already *accepted* the job — raised while
   * polling it or by the job's own failure. The route evidently exists then,
   * so nothing about this error can mean "this endpoint cannot edit"; a 404
   * here is a task that vanished. Absent = the request itself.
   */
  readonly stage?: "task";

  constructor(label: string, status: number, body: string, stage?: "task") {
    const structured = parseErrorBody(body);
    super(status, `${label} ${status}: ${structured.message ?? body}`, structured.code);
    this.name = "ImageHttpError";
    this.body = body;
    this.code = structured.code;
    this.param = structured.param;
    if (stage) this.stage = stage;
  }
}

/** Pull `{ error: { message, code, param } }` out of a response body, if present. */
function parseErrorBody(body: string): { message?: string; code?: string; param?: string } {
  try {
    const json = JSON.parse(body) as {
      error?: { message?: string; code?: string; param?: string } | string;
      code?: string;
      message?: string;
    };
    if (typeof json.error === "string") return { message: json.error };
    if (json.error) {
      return { message: json.error.message, code: json.error.code, param: json.error.param };
    }
    // DashScope puts `{ code, message }` at the top level (and inside a failed
    // task's `output`). Reading it here is what lets a refusal like
    // `DataInspectionFailed` carry a structured code instead of falling
    // through to the prose regexes in isEditUnsupportedError.
    if (typeof json.code === "string" && json.code) {
      return { message: json.message, code: json.code };
    }
    if (typeof json.message === "string" && json.message) return { message: json.message };
  } catch {
    // Plenty of relays answer with plain text or an HTML error page.
  }
  return {};
}

/** Read a response body as JSON, with an error a user can act on when it isn't. */
async function readJson(res: Response, label: string): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    // Without this the author sees `Unexpected token <` and has no way to know
    // the relay answered with an HTML error page.
    throw new ImageHttpError(label, res.status, text.slice(0, 400));
  }
}

/** Wall-clock cap on one generation. Slow endpoints exist; infinite ones don't. */
const GENERATE_TIMEOUT_MS = 180_000;
/** Cap on pulling back an already-generated image from a signed URL. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * The caller's signal, plus a deadline.
 *
 * Not `AbortSignal.any` + `AbortSignal.timeout`: this code runs in a webview
 * whose Chromium version is whatever the OS shipped, and a missing static
 * would take out image generation entirely rather than degrade. Callers must
 * invoke `done()` so a completed request stops holding a timer.
 */
function withDeadline(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new DOMException(`The image request timed out after ${Math.round(ms / 1000)}s.`, "TimeoutError")),
    ms,
  );
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal?.aborted) ctrl.abort(signal.reason);
  else signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Read usage evidence before decoding or downloading any returned image.
 */
async function readImageJson(res: Response, label: string, conn: ImageConn, req: ImageRequest): Promise<unknown> {
  const raw = await readJson(res, label);
  if (req.evidence) captureImageEvidence(req.evidence, raw, conn);
  return raw;
}

const noImageFallback = new WeakSet<Error>();

/** Only failures before delivery or a confirmed terminal provider error may switch models. */
export function imageModelFallbackFailure(error: unknown, edit = false): boolean {
  return error instanceof Error && !noImageFallback.has(error)
    && (retryableModelFailure(error) || (edit && isEditUnsupportedError(error)));
}

export function generateImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  return withAiActivity(req.signal, () => generateImageInner(conn, req));
}

async function generateImageInner(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  if (!distributionAllows("comfyui") && effectiveImageRoute(conn.standard, conn) === "comfyui") {
    throw new Error(i18n.t("distribution.featureUnavailable"));
  }
  conn = { ...conn, dialect: resolvedImageCaps(conn.modelId, { dialect: conn.dialect })?.dialect };
  let requestId: string = crypto.randomUUID();
  const evidence: ImageEvidence = { outcome: "failed", spec: { size: req.imageSize ?? req.size ?? (typeof req.extraBody?.resolution === "string" ? req.extraBody.resolution : undefined), quality: req.quality } };
  req = { ...req, evidence };
  let result: ImageResult = { images: [], requestId, evidence };
  let previewDelivered = false;
  const onPreview = req.onPreview;
  if (onPreview) req.onPreview = (image) => {
    previewDelivered = true;
    onPreview(image);
  };
  const route = effectiveImageRoute(conn.standard, conn);
  if ((conn.platform === "vertex-express" || usesVertexServiceAccount(conn.platform)) && route !== "gemini") {
    throw new Error(i18n.t("aiConfig.providers.vertex.imageRouteRequired"));
  }
  if (conn.platform === "vertex-express" && (isNanoBanana3(conn.modelId) || conn.dialect === "nanobanana-3")) {
    throw new Error(i18n.t("aiConfig.providers.vertex.expressLimits"));
  }
  if (conn.vertexAccountId && (isNanoBanana3(conn.modelId) || conn.dialect === "nanobanana-3")
      && vertexDeployment(conn.baseUrl)?.location !== "global") {
    throw new Error(i18n.t("aiConfig.providers.vertex.nanoGlobal"));
  }
  const asynchronous = effectiveAsyncTask(conn.standard, conn) || route === "midjourney" || route === "comfyui";
  // Logged like `streamCompletion` is. These calls bill per attempt and their
  // failures are the least reproducible in the app, so leaving them out of the
  // debug log was the wrong way round.
  const log = beginImageApiLog({
    standard: conn.standard,
    route,
    baseUrl: conn.baseUrl,
    modelId: conn.modelId,
    prompt: req.prompt,
    n: req.n,
    size: req.size,
    aspect: req.aspect,
    imageSize: req.imageSize,
    quality: req.quality,
    inputImages: req.images?.length ?? 0,
    ...(req.transparentBackground ? { transparentBackground: true } : {}),
    extraBody: req.extraBody,
  });

  try {
    const received = await dispatchImage(route, effectiveAsyncTask(conn.standard, conn), conn, req, log);
    requestId = evidence.requestId ?? requestId;
    result = { ...received, requestId, evidence };
    const valid: GeneratedImage[] = [];
    const failures: unknown[] = [];
    for (const img of received.images) {
      try { valid.push(await validateGeneratedImage(img)); } catch (e) { failures.push(e); }
    }
    result.images = valid;
    evidence.outcome = req.signal?.aborted ? "cancelled" : failures.length || evidence.partial ? "failed" : "complete";
    if (!valid.length) throw failures[0] ?? new NoImageError();
    if (failures.length) result.text = [result.text, `${failures.length} invalid image(s) discarded.`].filter(Boolean).join("\n");
    if (evidence.partial && !result.text) result.text = "Only part of the image request completed.";
    log.success({ images: result.images.length, usage: result.usage, text: result.text });
    return result;
  } catch (e) {
    evidence.outcome = req.signal?.aborted ? "cancelled" : "failed";
    log.error(e);
    if (evidence.pendingTask) {
      const pending = new Error(`Image task ${evidence.pendingTask} is still recoverable. Retry the same request to resume polling. ${e instanceof Error ? e.message : String(e)}`);
      noImageFallback.add(pending);
      throw pending;
    }
    // A link/preview or reported image count can precede a download failure.
    // Also keep ambiguous async submissions on the original model.
    const explicitRejection = e instanceof ProviderRefusalError || e instanceof ProviderTaskFailedError
      || (e instanceof ImageHttpError && !e.stage && (e.status === 429 || (e.status < 500
        && (retryableModelFailure(e) || (!!req.images?.length && isEditUnsupportedError(e))))));
    if (e instanceof Error && (previewDelivered || evidence.generatedImages || (asynchronous && !explicitRejection))) noImageFallback.add(e);
    throw e;
  } finally {
    result.requestId = evidence.requestId ?? requestId;
    result.usage ??= evidence.usage;
    // A pending async job is not settled: its final receipt must keep the same ID.
    let settled = true;
    try { if (!evidence.pendingTask) await req.onSettled?.(result); }
    catch (error) {
      settled = false;
      console.warn("[image] result settlement needs recovery", error);
      result.text = [result.text, `Result storage needs recovery: ${String(error)}`].filter(Boolean).join("\n");
    }
    if (settled && evidence.taskKey && evidence.outcome === "complete") {
      try { await forgetImageTask(evidence.taskKey); }
      catch (error) { console.warn("[image] could not clear completed task reference", error); }
    }
  }
}

function dispatchImage(
  route: ImageRoute,
  asyncTask: boolean,
  conn: ImageConn,
  req: ImageRequest,
  log: ImageCallLogger,
): Promise<ImageResult> {
  switch (route) {
    case "responses": return responsesImage(conn, req);
    case "minimax": return minimaxImage(conn, req);
    case "midjourney": return midjourneyImage(conn, req);
    case "gemini":
      // One endpoint for both: the input images simply become extra parts.
      return geminiImage(conn, req);
    case "chat":
      // Likewise — an edit is a multimodal user message.
      return chatImage(conn, req);
    case "dashscope":
      // One route, two transports: wan text-to-image only exists as an async
      // task, everything else answers in the request. The split is a declared
      // capability (caps.asyncTask), not a model-id guess.
      return asyncTask ? dashscopeAsyncImage(conn, req, log) : dashscopeImage(conn, req);
    case "comfyui":
      // A local instance running the model's imported workflow — submit the
      // injected graph, poll history, fetch the files. Never a derived route.
      return comfyImage(conn, req, log);
    case "ark":
      // Seedream: the images-api path with its own body. One request per
      // picture — see arkImage for why `n` becomes parallel calls.
      return arkImage(conn, req);
    default:
      // The OpenAI protocol is the odd one out: editing is a different URL
      // with a different encoding (multipart), not the same call with extra
      // fields.
      return conn.dialect === "grok-imagine" ? grokImage(conn, req)
        : req.images?.length ? openaiEdit(conn, req) : openaiImage(conn, req);
  }
}

/**
 * True for errors that mean "this endpoint can't edit", as opposed to a
 * request that was understood and refused.
 *
 * Drives the visible fallback to regeneration (see the image session store):
 * getting this wrong in the permissive direction would silently paper over a
 * real refusal, so it matches only shapes that indicate the *route* is absent
 * — a missing endpoint, a rejected model, an unsupported operation.
 */
export function isEditUnsupportedError(err: unknown): boolean {
  // The model answering in words is a refusal or a misconfiguration, never
  // evidence about the route — and its own text routinely contains phrases
  // like "I don't support image editing", which used to trigger a second
  // billable generation.
  if (err instanceof NoImageError) return false;
  if (!(err instanceof ImageHttpError)) return false;
  // The job was accepted, so the route is there: a 404 while polling is the
  // task gone missing, and falling back would bill a second generation for it.
  if (err.stage === "task") return false;

  // "There is no such endpoint / method here" — unambiguous, and the case the
  // fallback exists for.
  if (err.status === 404 || err.status === 405 || err.status === 501) return true;

  // Structured error: trust it, and only a complaint about the *model* means
  // the route is absent. `Unsupported parameter: 'x' is not supported with
  // this model.` carries param:"x" — that request was understood, and
  // regenerating would bill twice for something dropping the field would fix.
  if (err.code || err.param) {
    return err.param === "model" || UNSUPPORTED_MODEL_CODES.has(err.code ?? "");
  }

  // No structured error at all (relays commonly answer in plain text). Fall
  // back to prose, but only phrasing that is about editing or the model.
  const body = err.body;
  if (/\bparam(eter)?\b/i.test(body)) return false;
  return /only\s+imagen\s+models/i.test(body)
    || /(does\s+not|doesn't|not|no)\s+support[^.]{0,40}\bedit/i.test(body)
    || /\bedit(ing|s)?\b[^.]{0,40}(not\s+supported|unsupported|not\s+available)/i.test(body);
}

/** OpenAI-shaped `error.code` values that name the model rather than the request. */
const UNSUPPORTED_MODEL_CODES = new Set([
  "model_not_found",
  "unsupported_model",
  "unknown_model",
  "model_not_supported",
]);

// ─── Shared helpers ──────────────────────────────────────────────────────────

function dataUrlOf(mime: string, base64: string): string {
  return `data:${mime};base64,${base64}`;
}

/**
 * Decode a data URL into bytes for multipart upload.
 *
 * Deliberately not `lib/fs/images.ts`'s `dataUrlToBytes`: that module imports
 * plugin-fs at module scope, and the wire adapters have no business pulling
 * the filesystem in behind them.
 */
// The Uint8Array<ArrayBuffer> annotation is load-bearing: Blob rejects the
// default Uint8Array<ArrayBufferLike>, whose buffer could be a SharedArrayBuffer.
function decodeDataUrl(dataUrl: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma === -1) throw new Error("Input image is not a data URL");
  const mime = dataUrl.slice(5, comma).replace(";base64", "").trim() || "image/png";
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, mime };
}

/** File extension to send with an uploaded part; the API validates on it. */
function extForMime(mime: string): string {
  if (mime.includes("webp")) return "webp";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  return "png";
}

/** The mime type of a data URL, or a fallback. Tolerates a missing `;base64`. */
function mimeOfDataUrl(url: string): string {
  const comma = url.indexOf(",");
  if (comma === -1) return "image/png";
  return url.slice(5, comma).replace(";base64", "").trim() || "image/png";
}

/**
 * The image format a base64 payload actually is, from its leading magic bytes.
 *
 * The `data[]` wire format carries no mime, and these endpoints have long
 * defaulted to PNG — but `gpt-image-1` takes an `output_format`, and relays
 * hand back whatever their upstream produced. Guessing PNG for a JPEG writes a
 * file whose extension lies about its contents.
 */
function sniffImageMime(base64: string, fallback = "image/png"): string {
  // 12 base64 chars decode to 9 bytes — more than any signature below needs.
  let head: string;
  try {
    head = atob(base64.slice(0, 16));
  } catch {
    return fallback;
  }
  const b = (i: number) => head.charCodeAt(i);
  if (head.startsWith("\x89PNG")) return "image/png";
  if (b(0) === 0xff && b(1) === 0xd8) return "image/jpeg";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  if (head.startsWith("GIF8")) return "image/gif";
  return fallback;
}

/**
 * A picture from a base64 payload, typed by its bytes.
 *
 * The declared mime is only the fallback: a relay's `inlineData.mimeType` says
 * `image/png` over JPEG bytes (hk.chenmoai.com, 2026-09), and a file saved
 * under the declared extension then lies about its contents.
 */
function imageFromBase64(base64: string, declared?: string): GeneratedImage {
  const mime = sniffImageMime(base64, declared || "image/png");
  return { dataUrl: dataUrlOf(mime, base64), mime };
}

/** Same rule for a data URL already assembled by the endpoint. */
function imageFromDataUrl(dataUrl: string): GeneratedImage {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return { dataUrl, mime: mimeOfDataUrl(dataUrl) };
  const payload = dataUrl.slice(comma + 1);
  const declared = mimeOfDataUrl(dataUrl);
  const mime = sniffImageMime(payload, declared);
  return mime === declared ? { dataUrl, mime } : { dataUrl: dataUrlOf(mime, payload), mime };
}

/** A whole string that is nothing but a picture — a bare link or bare base64. */
function classifyBareText(text: string): { kind: "link" | "base64"; value: string } | undefined {
  const t = text.trim();
  if (/^https?:\/\/\S+$/.test(t)) return { kind: "link", value: t };
  // 64 chars is well past any prose; the signature check is what decides.
  if (t.length >= 64 && /^[A-Za-z0-9+/]+=*$/.test(t) && sniffImageMime(t, "")) return { kind: "base64", value: t };
  return undefined;
}

/**
 * Fetch an image URL and inline it as a data URL.
 *
 * Endpoints that answer with links (xAI's default, most relays) hand back
 * short-lived signed URLs — storing one as a gallery reference would leave a
 * picture that silently 404s within the hour, so the bytes are pulled now.
 */
async function urlToDataUrl(url: string, signal?: AbortSignal): Promise<GeneratedImage> {
  // The picture is already paid for at this point, so one retry is worth it:
  // a link that has just been minted and a network that blinks are both
  // ordinary, and the alternative is losing a generation outright.
  try {
    return await downloadImage(url, signal);
  } catch (e) {
    if (signal?.aborted || (e as Error)?.name === "AbortError") throw e;
    return downloadImage(url, signal);
  }
}

/**
 * One link of a multi-image response, downloaded on its own: a failure is
 * recorded in `failures` and answered with undefined rather than thrown.
 *
 * Every picture in the response is already paid for, so one link that will
 * not download must not take the others down with it — thrown from inside the
 * loop, it used to discard the pictures that had arrived *and* the usage the
 * response reported. The caller rethrows the first failure only when nothing
 * arrived at all ({@link throwIfNoneArrived}). An abort is never swallowed.
 */
async function tryLinkedImage(url: string, signal: AbortSignal | undefined, failures: unknown[]): Promise<GeneratedImage | undefined> {
  try {
    return await urlToDataUrl(url, signal);
  } catch (e) {
    failures.push(e);
    console.warn("[image] a generated picture could not be downloaded; keeping the rest", e);
    return undefined;
  }
}

/** The first download failure, when it is the reason there is no picture to return. */
function throwIfNoneArrived(images: GeneratedImage[], failures: unknown[]): void {
  if (!images.length && failures.length) throw failures[0];
}

async function downloadImage(url: string, signal?: AbortSignal): Promise<GeneratedImage> {
  const deadline = withDeadline(signal, DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: deadline.signal });
    if (!res.ok) throw new Error(`Failed to download generated image (${res.status})`);
    const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
    // A relay answering a 200 with an HTML error page is common, and without
    // this check it lands in the gallery as a `.png` nothing can open while
    // the UI reports success.
    if (!mime.startsWith("image/")) {
      throw new Error(
        `The image link returned ${mime || "no content type"} rather than an image — the endpoint probably answered with an error page.`,
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    let binary = "";
    // Chunked to keep the spread under the argument-count limit — a 4 MB image
    // as one String.fromCharCode(...) call overflows the stack.
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return imageFromBase64(btoa(binary), mime);
  } finally {
    deadline.done();
  }
}

// ─── OpenAI / OpenAI-compatible ──────────────────────────────────────────────

/**
 * `POST /images/generations`. Also the path for xAI and relays, which speak the
 * same shape with a smaller parameter set — hence sending `size` only when the
 * caller asked for one: xAI rejects the parameter outright.
 */
async function openaiImage(
  conn: ImageConn,
  req: ImageRequest,
  /**
   * Ask for base64 rather than a link. dall-e-2/3 and most relays default to a
   * short-lived signed URL, which costs a second network round-trip that can
   * fail *after* the generation is already billed. Cleared on the one retry
   * below — gpt-image-1 always returns base64 and rejects the field outright,
   * as do some relays.
   */
  askB64 = !("response_format" in (req.extraBody ?? {})),
): Promise<ImageResult> {
  const url = openaiUrl(conn.baseUrl, "/images/generations");
  const complexity = gptImageComplexity(conn.modelId, conn.reasoningEffort);
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...costReportHeaders(costReportingPlatform(conn)),
        ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: conn.modelId,
        prompt: req.prompt,
        ...(askB64 ? { response_format: "b64_json" } : {}),
        // Only when it isn't the default: dall-e-3 rejects any n but 1, and
        // sending nothing means 1 everywhere. Same rule as the other routes.
        ...(req.n && req.n > 1 ? { n: req.n } : {}),
        ...(req.size ? { size: req.size } : {}),
        ...(req.quality ? { quality: req.quality } : {}),
        ...(complexity ? { complexity } : {}),
        ...req.extraBody,
        ...(conn.options?.stream ? { stream: true, partial_images: 1 } : {}),
      }),
      signal: deadline.signal,
    });
  } finally {
    deadline.done();
  }

  if (!res.ok) {
    const err = new ImageHttpError("Image API error", res.status, await res.text());
    // The endpoint objected to the field we added, not to anything the author
    // asked for — drop it and go once more, rather than making them find
    // `extraBody` to use their model at all. Only ever one retry: `askB64` is
    // false on the way back in.
    if (askB64 && namesResponseFormat(err)) return openaiImage(conn, req, false);
    throw err;
  }
  if (res.headers.get("content-type")?.includes("text/event-stream")) return collectImageStream(res, conn, req);
  return parseOpenAiImagePayload(await readImageJson(res, "Image API error", conn, req), req.signal);
}

/** xAI edits use JSON; OpenAI's multipart body is not wire-compatible. */
async function grokImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const refs = req.images ?? [];
  if (refs.length > 3) throw new Error("Grok supports at most 3 reference images.");
  if (req.mask) throw new Error("Grok does not support an edit mask.");
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  try {
    const res = await fetch(openaiUrl(conn.baseUrl, refs.length ? "/images/edits" : "/images/generations"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...costReportHeaders(costReportingPlatform(conn)), ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}) },
      signal: deadline.signal,
      body: JSON.stringify({
        model: conn.modelId, prompt: req.prompt, n: req.n ?? 1, response_format: "b64_json",
        ...(req.aspect ? { aspect_ratio: req.aspect } : {}),
        ...(req.quality ? { quality: req.quality } : {}),
        ...req.extraBody,
        ...(refs.length === 1 ? { image: { url: refs[0], type: "image_url" } }
          : refs.length > 1 ? { images: refs.map(url => ({ url, type: "image_url" })) } : {}),
      }),
    });
    if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());
    return await parseOpenAiImagePayload(await readImageJson(res, "Image API error", conn, req), deadline.signal);
  } finally { deadline.done(); }
}

/** True when an error is specifically about the `response_format` field. */
function namesResponseFormat(err: ImageHttpError): boolean {
  return err.param === "response_format" || /response_format/i.test(err.body);
}

/** The `{ data: [...] }` body, shared by the generations and edits endpoints. */
async function parseOpenAiImagePayload(raw: unknown, signal?: AbortSignal): Promise<ImageResult> {
  const json = raw as {
    data?: { b64_json?: string; url?: string; revised_prompt?: string }[];
    usage?: { input_tokens?: number; output_tokens?: number };
    error?: { message?: string } | string;
  };
  // Status 200 with an error inside — carried as an ImageHttpError anyway so
  // the structured code/param survive for isEditUnsupportedError.
  if (json.error) throw new ImageHttpError("Image API error", 200, JSON.stringify({ error: json.error }));

  const entries = json.data ?? [];
  const images: GeneratedImage[] = [];
  const failures: unknown[] = [];
  for (const entry of entries) {
    if (entry.b64_json) {
      // The wire format carries no mime, so read it off the bytes: the
      // endpoints mostly return PNG, but `output_format: "jpeg"` exists and a
      // relay returns whatever its upstream did.
      const mime = sniffImageMime(entry.b64_json);
      images.push({ dataUrl: dataUrlOf(mime, entry.b64_json), mime });
    } else if (entry.url?.startsWith("data:")) {
      // Some relays put the base64 in `url`. Fetching that as a link happens
      // to work in a browser and does not in Tauri's reqwest transport.
      images.push(imageFromDataUrl(entry.url));
    } else if (entry.url) {
      const img = await tryLinkedImage(entry.url, signal, failures);
      if (img) images.push(img);
    }
  }
  throwIfNoneArrived(images, failures);
  if (!images.length) throw new NoImageError(entries.length ? "no image data in response" : undefined);

  // Present on the token-billed image models, absent on the per-image ones.
  const usage = json.usage
    ? usageSnapshot("responses", json.usage)
    : undefined;
  // revised_prompt is what the provider actually rendered after its own
  // rewriting — worth surfacing, since it explains output the author's prompt
  // doesn't account for.
  const revised = entries.map((e) => e.revised_prompt).filter(Boolean).join("\n\n");
  return { images, usage, ...(revised ? { text: revised } : {}) };
}

/** The sizes the GPT-Image edits endpoint documents (besides "auto"). */
const EDIT_PRESET_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;

/** The documented edit preset whose aspect ratio is closest to `size`'s. */
function nearestEditPreset(size: string): string | undefined {
  const [w, h] = size.toLowerCase().split(/[x*×]/).map(Number);
  if (!w || !h) return undefined;
  let best: string | undefined;
  let delta = Infinity;
  for (const preset of EDIT_PRESET_SIZES) {
    const [pw, ph] = preset.split("x").map(Number);
    const d = Math.abs(Math.log(pw / ph) - Math.log(w / h));
    if (d < delta) { delta = d; best = preset; }
  }
  return best;
}

/**
 * True when an error is specifically about the `size` field's value.
 *
 * Deliberately narrow on the prose side: "size" also appears in complaints
 * about *file* size, and retrying with a different dimension cannot fix those.
 */
function namesSizeValue(err: ImageHttpError): boolean {
  if (err.param === "size") return true;
  if (err.param) return false;
  return /\bsize\b[^.]{0,60}(invalid|unsupported|not\s+supported)|(invalid|unsupported|not\s+supported)[^.]{0,40}\bsize\b/i
    .test(err.body);
}

/**
 * `POST /images/edits` — multipart, the only place in the app that uploads a
 * file body.
 *
 * **`Content-Type` must not be set here.** The header is generated by the
 * webview when it serializes the FormData, boundary included, and
 * plugin-http's fetch only copies browser-generated headers the caller did not
 * declare. Setting it by hand replaces a value containing the boundary with
 * one that doesn't, and every such request fails to parse server-side.
 * (Transport verified in docs/feature/image-generation-plan.md §2.3.)
 */
async function openaiEdit(
  conn: ImageConn,
  req: ImageRequest,
  /**
   * One shot at recovering from a rejected `size`. gpt-image-2's generations
   * take arbitrary dimensions and the dialect sends the same on edits — the
   * official doc lists only presets there, and endpoints that enforce that
   * answer 400 (unbilled). The retry swaps in the closest documented preset,
   * or drops the field entirely if a preset was already what got rejected.
   */
  sizeRetry = true,
): Promise<ImageResult> {
  const url = openaiUrl(conn.baseUrl, "/images/edits");
  if (req.evidence) req.evidence.spec = { size: req.size, quality: req.quality };
  const form = new FormData();
  form.append("model", conn.modelId);
  form.append("prompt", req.prompt);

  const images = req.images ?? [];
  // Single vs plural field name: the API takes `image` for one and `image[]`
  // for several, and older endpoints only understand the singular form.
  const field = images.length > 1 ? "image[]" : "image";
  images.forEach((dataUrl, i) => {
    const { bytes, mime } = decodeDataUrl(dataUrl);
    form.append(field, new Blob([bytes], { type: mime }), `image-${i}.${extForMime(mime)}`);
  });
  if (req.mask) {
    const { bytes, mime } = decodeDataUrl(req.mask);
    form.append("mask", new Blob([bytes], { type: mime }), `mask.${extForMime(mime)}`);
  }
  if (req.size) form.append("size", req.size);
  if (req.quality) form.append("quality", req.quality);
  const complexity = gptImageComplexity(conn.modelId, conn.reasoningEffort);
  if (complexity && !("complexity" in (req.extraBody ?? {}))) form.append("complexity", complexity);
  if (conn.options?.stream) { form.append("stream", "true"); form.append("partial_images", "1"); }
  if (req.n && req.n > 1) form.append("n", String(req.n));
  // Carried like every other route does — a relay that needs an extra field to
  // accept an edit had no way to get one here, with nothing saying why.
  // Multipart is flat, so object values go as JSON text.
  for (const [k, v] of Object.entries(req.extraBody ?? {})) {
    if (v === undefined || v === null) continue;
    form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }

  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { ...costReportHeaders(costReportingPlatform(conn)), ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}) },
      body: form,
      signal: deadline.signal,
    });
    if (!res.ok) {
      const err = new ImageHttpError("Image edit error", res.status, await res.text());
      if (sizeRetry && req.size && namesSizeValue(err)) {
        const preset = nearestEditPreset(req.size);
        // A preset that already failed means the endpoint wants no size at all.
        return openaiEdit(conn, { ...req, size: preset !== req.size ? preset : undefined }, false);
      }
      throw err;
    }
    if (res.headers.get("content-type")?.includes("text/event-stream")) return await collectImageStream(res, conn, req);
    return await parseOpenAiImagePayload(await readImageJson(res, "Image edit error", conn, req), req.signal);
  } finally {
    deadline.done();
  }
}

export const MINIMAX_IMAGE_PROMPT_LIMIT = 1500;

/** MiniMax image-01 has a dedicated endpoint, not OpenAI Images. */
async function minimaxImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  if (req.images?.length && !req.referenceOnly) throw new Error("MiniMax image-01 supports subject references, not general image editing. Use a model with editing support.");
  if ((req.images?.length ?? 0) > 1) throw new Error("MiniMax accepts one character reference.");
  if ((req.n ?? 1) > 9 || req.prompt.length > MINIMAX_IMAGE_PROMPT_LIMIT) {
    throw new Error(`MiniMax accepts at most 9 images and a ${MINIMAX_IMAGE_PROMPT_LIMIT}-character prompt.`);
  }
  const dimensions = req.size?.split(/[x*×]/).map(Number);
  if (dimensions && (dimensions.length !== 2 || dimensions.some(n => !Number.isInteger(n) || n < 512 || n > 2048 || n % 8))) {
    throw new Error("MiniMax dimensions must be multiples of 8 between 512 and 2048.");
  }
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  try {
    const res = await fetch(openaiUrl(conn.baseUrl, "/image_generation"), {
      method: "POST", signal: deadline.signal,
      headers: { "Content-Type": "application/json", ...costReportHeaders(costReportingPlatform(conn)), ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}) },
      body: JSON.stringify({ model: conn.modelId, prompt: req.prompt, n: req.n ?? 1, response_format: "url",
        ...(req.images?.length ? { subject_reference: [{ type: "character", image_file: req.images[0] }] } : {}),
        ...(dimensions ? { width: dimensions[0], height: dimensions[1] } : req.aspect ? { aspect_ratio: req.aspect } : {}),
        ...req.extraBody }),
    });
    if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());
    const raw = await readJson(res, "Image API error") as { base_resp?: { status_code?: number; status_msg?: string }; metadata?: { success_count?: string }; data?: { image_urls?: string[] } };
    if (raw.base_resp?.status_code !== 0) throw new ImageHttpError("Image API error", 200, JSON.stringify(raw.base_resp ?? raw));
    const count = Number(raw.metadata?.success_count);
    if (req.evidence && raw.metadata?.success_count !== undefined && Number.isInteger(count) && count >= 0) {
      req.evidence.generatedImages = count;
      req.evidence.rawUsage = raw.metadata;
    }
    return await collectDashscopeImages(raw.data?.image_urls ?? [], [], deadline.signal);
  } finally { deadline.done(); }
}

/** Explicit midjourney-proxy dialect; not a claim that Midjourney offers this API. */
async function midjourneyImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  if ((req.n ?? 1) !== 1) throw new Error("midjourney-proxy returns one image grid per task.");
  if (req.mask) throw new Error("midjourney-proxy does not accept edit masks.");
  const base = trimBase(conn.baseUrl).replace(/\/(?:v1|mj)$/, "");
  const body = { prompt: req.prompt + (req.aspect && !/--(?:ar|aspect)\s/.test(req.prompt) ? ` --ar ${req.aspect}` : ""), base64Array: req.images ?? [] };
  const key = await imageTaskKey(`${base}/mj`, conn.modelId, conn.apiKey, body);
  let saved = await readImageTask(key);
  const deadline = withDeadline(req.signal, DASHSCOPE_TASK_TIMEOUT_MS);
  const headers = { "Content-Type": "application/json", "mj-api-secret": conn.apiKey };
  try {
    if (!saved) {
      if (!await reserveImageTask(key, { endpoint: conn.baseUrl, modelId: conn.modelId })) throw new Error("An identical image task is being submitted. Retry to resume it.");
      const res = await fetch(`${base}/mj/submit/imagine`, { method: "POST", headers, body: JSON.stringify(body), signal: deadline.signal });
      if (!res.ok) {
        if ([400, 401, 403, 404, 422, 429].includes(res.status)) await forgetImageTask(key);
        throw new ImageHttpError("Image API error", res.status, await res.text());
      }
      const submitted = await readJson(res, "Image API error") as { code?: number; result?: string };
      if (![1, 21, 22].includes(submitted.code ?? 0) || !submitted.result) throw new ImageHttpError("Image API error", 200, JSON.stringify(submitted));
      saved = { taskId: submitted.result, requestId: crypto.randomUUID(), submittedAt: Date.now() };
      await saveImageTask(key, saved);
    }
    if (!saved.taskId) throw new Error("The previous image submission has an unknown outcome. Check the proxy task history before submitting again.");
    if (req.evidence) Object.assign(req.evidence, { taskKey: key, requestId: saved.requestId, pendingTask: saved.taskId });
    for (let polls = 0; ; polls++) {
      const res = await fetch(`${base}/mj/task/${encodeURIComponent(saved.taskId)}/fetch`, { headers, signal: deadline.signal });
      if (!res.ok) throw new ImageHttpError("Image task error", res.status, await res.text(), "task");
      const task = await readJson(res, "Image task error") as { status?: string; imageUrl?: string; failReason?: string };
      if (task.status === "SUCCESS" && task.imageUrl) {
        if (req.evidence) { delete req.evidence.pendingTask; req.evidence.generatedImages = 1; }
        return { images: [await urlToDataUrl(task.imageUrl, deadline.signal)] };
      }
      if (task.status === "FAILURE") {
        if (req.evidence) delete req.evidence.pendingTask;
        await forgetImageTask(key);
        throw new ProviderTaskFailedError(task.failReason || "Image task failed");
      }
      req.onProgress?.({ phase: "running", polls, elapsedMs: Date.now() - saved.submittedAt, timeoutMs: DASHSCOPE_TASK_TIMEOUT_MS });
      await sleep(DASHSCOPE_POLL_SLOW_MS, deadline.signal);
    }
  } finally { deadline.done(); }
}

/** Responses has a conversational driver and a separately selected image tool model. */
async function responsesImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  if ((req.n ?? 1) !== 1) throw new Error("Responses image generation returns one result per request.");
  if (req.mask) throw new Error("This Responses image route does not accept masks; select Images API for masked edits.");
  const driver = conn.options?.responsesModel?.trim();
  if (!driver) throw new Error("Select a Responses driver model in this image model's settings.");
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  try {
    const res = await fetch(openaiUrl(conn.baseUrl, "/responses"), {
      method: "POST", signal: deadline.signal,
      headers: { "Content-Type": "application/json", ...costReportHeaders(costReportingPlatform(conn)), ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}) },
      body: JSON.stringify({ model: driver, store: false, instructions: "",
        input: [{ role: "user", content: [{ type: "input_text", text: req.prompt },
          ...(req.images ?? []).map(image_url => ({ type: "input_image", image_url }))] }],
        tools: [{ type: "image_generation", model: conn.modelId,
          ...(req.size ? { size: req.size } : {}), ...(req.quality ? { quality: req.quality } : {}),
          ...(conn.options?.stream ? { partial_images: 1 } : {}) }],
        tool_choice: { type: "image_generation" }, stream: conn.options?.stream ?? false,
      }),
    });
    if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());
    if (res.headers.get("content-type")?.includes("text/event-stream")) return await collectImageStream(res, conn, req);
    const raw = await readImageJson(res, "Image API error", conn, req) as {
      output?: Record<string, unknown>[];
      error?: unknown;
      incomplete_details?: { reason?: string };
    };
    const images = (raw.output ?? []).filter(o => o.type === "image_generation_call" && typeof o.result === "string")
      .map(o => imageFromBase64(o.result as string));
    if (!images.length) {
      if (raw.error) throw new ImageHttpError("Image API error", 200, JSON.stringify({ error: raw.error }));
      checkResponsesImageRefusal(raw);
      throw new NoImageError();
    }
    return { images, usage: req.evidence?.usage };
  } finally { deadline.done(); }
}

function checkResponsesImageRefusal(response?: {
  output?: Record<string, unknown>[];
  incomplete_details?: { reason?: string };
}) {
  if (isImageRefusalReason(response?.incomplete_details?.reason) || response?.output?.some(hasImageRefusalPart)) {
    throw new ProviderRefusalError("OpenAI Responses blocked or refused the image request.");
  }
}

function hasImageRefusalPart(item: Record<string, unknown>): boolean {
  return item.type === "refusal"
    || (Array.isArray(item.content) && item.content.some((part) => part?.type === "refusal"));
}

function isImageRefusalReason(reason?: string): boolean {
  return /^(?:content_filter|sensitive|blocked|refused|refusal)$/i.test(reason ?? "");
}

/** Final images survive a stream error; preview frames never count as delivered images. */
async function collectImageStream(res: Response, conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  const images: GeneratedImage[] = [];
  const seen = new Set<string>();
  let complete = false;
  let refused = false;
  const add = async (event: Record<string, unknown>) => {
    const b64 = event.b64_json ?? event.result;
    const url = event.url;
    const id = typeof b64 === "string" ? b64 : typeof url === "string" ? url : undefined;
    if (!id || seen.has(id)) return;
    seen.add(id);
    if (req.evidence) req.evidence.generatedImages = Math.max(req.evidence.generatedImages ?? 0, seen.size);
    if (typeof b64 === "string") images.push(imageFromBase64(b64));
    else if (typeof url === "string") {
      const image = await tryLinkedImage(url, req.signal, []);
      if (image) images.push(image);
    }
  };
  try {
    for await (const event of imageEvents(res, deadline.signal)) {
      const preview = event.partial_image_b64 ?? ((event.type === "image_generation.partial_image" || event.type === "image_edit.partial_image") ? event.b64_json : undefined);
      if (typeof preview === "string" && req.onPreview) {
        try { req.onPreview(await validateGeneratedImage(imageFromBase64(preview))); }
        catch { /* corrupt previews never become final results */ }
      }
      if (req.evidence) captureImageEvidence(req.evidence, event.response ?? event, conn);
      if (event.type === "error" || event.type === "response.failed") {
        throw new ImageHttpError("Image stream error", 200, JSON.stringify(event.response ?? event));
      }
      if (event.type === "image_generation.partial_succeeded" || event.type === "image_generation.completed" || event.type === "image_edit.completed") await add(event);
      if (event.type === "response.output_item.done") await add((event.item ?? {}) as Record<string, unknown>);
      if (event.type === "response.completed") {
        const output = (event.response as { output?: Record<string, unknown>[] })?.output ?? [];
        for (const item of output) if (item.type === "image_generation_call") await add(item);
      }
      if (!images.length && (event.type === "response.incomplete" || event.type === "response.completed")) {
        checkResponsesImageRefusal(event.response as Parameters<typeof checkResponsesImageRefusal>[0]);
      }
      if (event.type === "response.refusal.done" || (event.type === "response.output_item.done"
          && hasImageRefusalPart((event.item ?? {}) as Record<string, unknown>))) {
        refused = true;
      }
      if (event.type === "response.completed" || event.type === "image_generation.completed" || event.type === "image_edit.completed") complete = true;
    }
    if (!images.length && refused) throw new ProviderRefusalError("OpenAI Responses refused the image request.");
    if (!complete) throw new Error("Image stream ended before completion");
  } catch (e) {
    if (!images.length) throw e;
    if (req.evidence) req.evidence.partial = true;
    return { images, text: `Partial image result: ${e instanceof Error ? e.message : String(e)}` };
  } finally { deadline.done(); }
  if (!images.length) throw new NoImageError();
  return { images, usage: req.evidence?.usage };
}

// ─── Chat completions (relay-hosted image models) ────────────────────────────

/**
 * `POST /chat/completions` — the route newAPI-style relays use for image models
 * that are not Imagen. The picture comes back inside the assistant message, and
 * every relay puts it somewhere slightly different, so all the known shapes are
 * accepted rather than betting on one:
 *
 *   - `message.images[]`      — OpenRouter's shape, adopted by newAPI
 *   - `message.content` parts — the multimodal-content array
 *   - markdown in the text    — `![img](data:…)` or `![img](https://…)`
 *
 * Anything that arrives as an http URL is downloaded, same as on the images
 * route: relays hand out expiring links.
 */
async function chatImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const url = openaiUrl(conn.baseUrl, "/chat/completions");
  // The chat protocol has no size/aspect fields, so the only channel this
  // route has for the author's framing choice is the prompt itself. Saying it
  // there is imperfect; dropping it silently — which is what happened before —
  // meant asking for 9:16 and getting a square picture with no explanation.
  const framing = [
    req.aspect ? `aspect ratio ${req.aspect}` : "",
    req.size ? `output size ${req.size}` : "",
    req.imageSize ? `resolution ${req.imageSize}` : "",
  ].filter(Boolean).join(", ");
  const prompt = framing ? `${req.prompt}\n\n(Render at ${framing}.)` : req.prompt;

  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...costReportHeaders(costReportingPlatform(conn)),
        ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: conn.modelId,
        messages: [{
          role: "user",
          // Always the parts array, even with no input image. An edit is just
          // a multimodal message here — the same `image_url` parts a vision
          // request uses, which is why relays accept it — and the relay that
          // translates this call into an image request answers a plain string
          // with `400 images[0] must be an http/https URL or image data URI`
          // while taking the one-part array (hk.chenmoai.com `[R]gpt-image-2`,
          // 2026-09; it had accepted the string an hour earlier, so the two
          // spellings reach different channels). The array is valid Chat
          // Completions everywhere; the string is the one that costs a route.
          content: [
            { type: "text", text: prompt },
            ...(req.images ?? []).map((url) => ({ type: "image_url", image_url: { url } })),
          ],
        }],
        stream: false,
        ...((conn.dialect === "nanobanana" || conn.dialect === "nanobanana-2" || conn.dialect === "nanobanana-3") ? {
          extra_body: { google: { image_config: {
            ...(req.aspect ? { aspect_ratio: req.aspect } : {}),
            ...(req.imageSize ? { image_size: req.imageSize } : {}),
          } } },
        } : {}),
        // Same "only when it isn't the default" rule as the other routes. Most
        // relays serving an image model here return one picture regardless;
        // the UI says so rather than letting the count silently mean nothing.
        ...(req.n && req.n > 1 ? { n: req.n } : {}),
        ...req.extraBody,
      }),
      signal: deadline.signal,
    });
  } finally {
    deadline.done();
  }

  if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());

  const json = (await readImageJson(res, "Image API error", conn, req)) as {
    choices?: { finish_reason?: string; message?: {
      content?: string | { type?: string; text?: string; image_url?: { url?: string } }[];
      refusal?: string;
      images?: ({ image_url?: { url?: string }; url?: string; b64_json?: string } | string)[];
      image_b64_json?: string;
    } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    error?: { message?: string } | string;
  };
  if (json.error) throw new ImageHttpError("Image API error", 200, JSON.stringify({ error: json.error }));

  // There is no one shape here — the protocol has no image field, so every
  // relay invents its own, and one answer often carries the same picture in
  // several places at once. Seen so far (each is a real endpoint, not a guess):
  //   - `images[].image_url.url` (OpenRouter-style, data URL or link)
  //   - `content` with markdown `![](…)` (newAPI serving Gemini image models)
  //   - `content` as a multimodal part array
  //   - `images[].b64_json` + `image_b64_json` + `content` = the same bare
  //     base64 string three times, and an *edit* answered with a bare signed
  //     URL as `content` (hk.chenmoai.com, `[R]gpt-image-2`, 2026-09)
  // Everything found is deduplicated by value, so a picture repeated across
  // fields comes out once; links are downloaded in the order they appeared.
  const message = json.choices?.[0]?.message;
  const found: (GeneratedImage | { link: string })[] = [];
  const seen = new Set<string>();
  const texts: string[] = [];
  const addBase64 = (b64: string, declared?: string) => {
    if (seen.has(b64)) return;
    seen.add(b64);
    found.push(imageFromBase64(b64, declared));
  };
  const addUrl = (u: string) => {
    if (u.startsWith("data:")) {
      const payload = u.slice(u.indexOf(",") + 1);
      if (seen.has(payload)) return;
      seen.add(payload);
      found.push(imageFromDataUrl(u));
    } else if (!seen.has(u)) {
      seen.add(u);
      found.push({ link: u });
    }
  };
  const addText = (text: string) => {
    const bare = classifyBareText(text);
    if (!bare) texts.push(text.trim());
    else if (bare.kind === "link") addUrl(bare.value);
    else addBase64(bare.value);
  };

  for (const entry of message?.images ?? []) {
    if (typeof entry === "string") addUrl(entry);
    else if (entry.b64_json) addBase64(entry.b64_json);
    else {
      const u = entry.image_url?.url ?? entry.url;
      if (u) addUrl(u);
    }
  }
  if (message?.image_b64_json) addBase64(message.image_b64_json);
  if (typeof message?.content === "string") {
    for (const m of message.content.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) addUrl(m[1]);
    // Strip the markdown images so the leftover prose reads as commentary —
    // unless the leftover *is* the picture (bare base64 or a bare link).
    const prose = message.content.replace(/!\[[^\]]*\]\([^)\s]+\)/g, "").trim();
    if (prose) addText(prose);
  } else if (Array.isArray(message?.content)) {
    for (const part of message.content) {
      if (part.image_url?.url) addUrl(part.image_url.url);
      else if (part.text) addText(part.text);
    }
  }

  const images: GeneratedImage[] = [];
  const failures: unknown[] = [];
  if (req.evidence && found.length) {
    req.evidence.generatedImages = Math.max(req.evidence.generatedImages ?? 0, found.length);
  }
  for (const f of found) {
    const img = "link" in f ? await tryLinkedImage(f.link, req.signal, failures) : f;
    if (img) images.push(img);
  }
  throwIfNoneArrived(images, failures);
  if (!images.length) {
    if (message?.refusal || isImageRefusalReason(json.choices?.[0]?.finish_reason)
        || (Array.isArray(message?.content) && message.content.some((part) => part.type === "refusal"))) {
      throw new ProviderRefusalError("The provider blocked or refused the image request.");
    }
    // The model replying in words is the usual symptom of a text model being
    // configured as an image one — say so with its own words attached.
    throw new NoImageError(texts.join(" ").slice(0, 200) || "the reply contained no image");
  }

  const usage = json.usage
    ? usageSnapshot("openai", json.usage)
    : undefined;
  return { images, usage, ...(texts.length ? { text: texts.join("\n\n") } : {}) };
}

// ─── Gemini ──────────────────────────────────────────────────────────────────

function isSingleCandidateGemini(conn: Pick<ImageConn, "modelId" | "dialect">): boolean {
  return conn.dialect === "nanobanana-3" || isNanoBanana3(conn.modelId);
}

function sumTokenBuckets<T extends { inputTokens?: number; outputTokens?: number; cachedTokens?: number }>(
  buckets: readonly (T | undefined)[],
): T | undefined {
  const present = buckets.filter((b): b is T => !!b);
  if (!present.length) return undefined;
  const sumField = (key: "inputTokens" | "outputTokens" | "cachedTokens"): number | undefined => {
    const vals = present.map((b) => b[key]).filter((v): v is number => typeof v === "number");
    return vals.length ? vals.reduce((a, b) => a + b, 0) : undefined;
  };
  const inputTokens = sumField("inputTokens");
  const outputTokens = sumField("outputTokens");
  const cachedTokens = sumField("cachedTokens");
  const out = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  } as T;
  return Object.keys(out).length ? out : undefined;
}

/**
 * `POST /models/{id}:generateContent` with an IMAGE response modality — the
 * same endpoint as chat, which is why the message conversion is shared with the
 * streaming adapter rather than re-derived here.
 *
 * Non-streaming on purpose: the payload is one inlineData blob, so streaming
 * would buy nothing but a second SSE parser.
 *
 * Nano Banana 3 rejects `candidateCount > 1` with 400 INVALID_ARGUMENT, so
 * multi-image requests fan out as parallel single-image calls (mirroring `arkImage`).
 */
async function geminiImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  if (!isSingleCandidateGemini(conn) || !req.n || req.n <= 1) {
    return geminiImageOnce(conn, req);
  }
  const n = Math.max(1, req.n);
  const evidence = Array.from({ length: n }, (): ImageEvidence => ({ outcome: "failed", spec: { ...req.evidence?.spec } }));
  const settled = await Promise.allSettled(evidence.map((e) => geminiImageOnce(conn, { ...req, n: 1, evidence: e })));
  const images: GeneratedImage[] = [];
  const texts: string[] = [];
  const usages: (ImageResult["usage"] | undefined)[] = [];
  const failures: unknown[] = [];
  let generatedCount = 0;
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i];
    if (s.status === "fulfilled") {
      images.push(...s.value.images);
      if (s.value.text) texts.push(s.value.text);
      usages.push(s.value.usage);
      generatedCount += evidence[i].generatedImages ?? s.value.images.length;
    } else {
      failures.push(s.reason);
    }
  }
  if (req.evidence) {
    req.evidence.generatedImages = generatedCount;
    req.evidence.rawUsage = evidence.map((e) => e.rawUsage);
    req.evidence.partial = settled.some((s) => s.status === "rejected") || evidence.some((e) => e.partial);
    req.evidence.requests = settled.filter((s) => s.status === "fulfilled").length;
    req.evidence.usage = sumTokenBuckets(evidence.map((e) => e.usage));
    const imageModality = sumTokenBuckets(evidence.map((e) => e.modalities?.image));
    if (imageModality) req.evidence.modalities = { image: imageModality };
    req.evidence.reportedCost = evidence.every((e) => e.reportedCost !== undefined)
      ? evidence.reduce((sum, e) => sum + e.reportedCost!, 0)
      : undefined;
  }
  if (!images.length) throw failures[0];
  if (failures.length) {
    const reason = failures[0] instanceof Error ? failures[0].message : String(failures[0]);
    texts.push(`${failures.length} of ${n} requests returned no image: ${reason}`);
  }
  const usage = sumTokenBuckets(usages);
  return { images, ...(usage ? { usage } : {}), ...(texts.length ? { text: texts.join("\n\n") } : {}) };
}

async function geminiImageOnce(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const url = geminiModelRequestUrl(conn, ":generateContent");

  const contents = convertToGeminiContents([
    {
      role: "user",
      content: [
        { type: "text", text: req.prompt },
        ...(req.images ?? []).map((dataUrl) => ({
          type: "image_url" as const,
          image_url: { url: dataUrl },
        })),
      ],
    },
  ]);

  const safetySettings = toSafetySettingsArray(conn.safetySettings);
  const thinkingLevel = geminiImageThinkingLevel(conn.modelId, conn.reasoningEffort);
  // Gemini takes framing as a ratio, not pixel dimensions — `size` is
  // meaningless here. The resolution tier ("1K"/"2K"/"4K") lives in the same
  // config object; both are omitted when unset, which is the one request every
  // model revision accepts (gemini-2.5-flash-image has no imageSize at all).
  const imageConfig = {
    ...(req.aspect ? { aspectRatio: req.aspect } : {}),
    ...(req.imageSize ? { imageSize: req.imageSize } : {}),
  };
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  let res: Response;
  try {
    const auth = await geminiRequestAuth(conn, "ai", deadline.signal);
    res = await fetch(url, {
      method: "POST",
      ...auth,
      headers: { "Content-Type": "application/json", ...auth.headers, ...costReportHeaders(costReportingPlatform(conn)) },
      body: JSON.stringify({
        contents,
        generationConfig: {
          // TEXT stays in the list: the image models refuse an IMAGE-only
          // modality set on some revisions, and the text part is useful anyway.
          responseModalities: ["TEXT", "IMAGE"],
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
          ...(Object.keys(imageConfig).length ? { imageConfig } : {}),
          ...(req.n && req.n > 1 && !isSingleCandidateGemini(conn) ? { candidateCount: req.n } : {}),
        },
        ...(safetySettings.length ? { safetySettings } : {}),
        ...req.extraBody,
      }),
      signal: deadline.signal,
    });
  } finally {
    deadline.done();
  }

  if (!res.ok) throw new ImageHttpError("Gemini image error", res.status, await geminiErrorBody(res, conn));

  const json = (await readImageJson(res, "Gemini image error", conn, req)) as {
    candidates?: {
      content?: { parts?: { thought?: boolean; text?: string; inlineData?: { mimeType?: string; data?: string } }[] };
      finishReason?: string;
    }[];
    promptFeedback?: { blockReason?: string };
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    error?: { message?: string };
  };
  if (json.error) throw new ImageHttpError("Gemini image error", 200, JSON.stringify({ error: json.error }));
  if (json.promptFeedback?.blockReason) {
    throw new ProviderRefusalError(
      `Gemini blocked this request (${json.promptFeedback.blockReason}). The prompt may have triggered a safety filter — try rewording it or another provider.`,
    );
  }

  const images: GeneratedImage[] = [];
  const texts: string[] = [];
  let blocked: string | undefined;
  for (const candidate of json.candidates ?? []) {
    // A per-candidate block is not an error when other candidates produced
    // images — remember it and only surface it if nothing came back at all.
    if (candidate.finishReason && /SAFETY|PROHIBITED_CONTENT|BLOCKLIST|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|RECITATION/i.test(candidate.finishReason)) blocked = candidate.finishReason;
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought) continue;
      if (part.inlineData?.data) {
        // Typed by the bytes, not the declared mime — see imageFromBase64.
        images.push(imageFromBase64(part.inlineData.data, part.inlineData.mimeType));
      } else if (part.text) {
        texts.push(part.text);
      }
    }
  }
  if (!images.length) {
    if (blocked) throw new ProviderRefusalError(`Gemini blocked this response (${blocked}).`);
    throw new NoImageError(texts.join(" ").slice(0, 200) || undefined);
  }

  const usage = json.usageMetadata
    ? usageSnapshot("gemini", json.usageMetadata)
    : undefined;
  return { images, usage, ...(texts.length ? { text: texts.join("\n\n") } : {}) };
}

// ─── DashScope (Qwen / Wan image models, native protocol) ────────────────────
//
// DashScope's compatible-mode serves text models only; its image models speak
// the native `input.messages` / `parameters` shape at /api/v1. Generation and
// editing are the same call — input images are extra content parts — and the
// answer is a short-lived (24 h) https URL, downloaded immediately like every
// other link-returning endpoint here. Wan text-to-image is the one async case:
// submit with `X-DashScope-Async`, then poll /tasks/{id}.
// Protocol facts: docs/api/landscape.md.

/**
 * The native `/api/v1` base for a DashScope provider row.
 *
 * The provider preset stores the compatible-mode base
 * (`https://dashscope.aliyuncs.com/compatible-mode/v1`) because that is what
 * the text side speaks — deriving the native base from it means one provider
 * row and one keyring entry serve both, on the domestic and intl hosts alike.
 * A base that is already native (or a bare host) passes through unchanged.
 */
export function dashscopeNativeBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const host = trimmed.replace(/\/compatible-mode\/v1$/, "").replace(/\/api\/v1$/, "");
  return `${host}/api/v1`;
}

/** `1024x1024` → `1024*1024`; anything that isn't `W×H` (e.g. "2K") passes through. */
function normalizeDashscopeSize(size: string): string {
  const m = size.toLowerCase().match(/^(\d+)\s*[x*×]\s*(\d+)$/);
  return m ? `${m[1]}*${m[2]}` : size;
}

/**
 * The shared request body — sync and async take the same shape. `extraBody`
 * merges into `parameters` rather than the top level: that is DashScope's
 * knob namespace (`negative_prompt`, `watermark`, `seed`, `prompt_extend`…),
 * and the top level has only `model` and `input` beside it.
 */
function dashscopeBody(conn: ImageConn, req: ImageRequest): Record<string, unknown> {
  return {
    model: conn.modelId,
    input: {
      messages: [{
        role: "user",
        content: [
          ...(req.images ?? []).map((image) => ({ image })),
          { text: req.prompt },
        ],
      }],
    },
    parameters: {
      // Always explicit, unlike the other routes: wan2.7's documented default
      // is n = 4 — omitting the field there would draw (and bill) four
      // pictures when the author asked for one.
      n: req.n ?? 1,
      ...(req.size ? { size: normalizeDashscopeSize(req.size) } : {}),
      ...req.extraBody,
    },
  };
}

function dashscopeHeaders(conn: ImageConn): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...costReportHeaders(costReportingPlatform(conn)),
        ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
  };
}

/** Both output shapes: `choices[].message.content[]` (qwen) and `results[].url` (wan tasks). */
interface DashscopeOutput {
  choices?: { message?: { content?: ({ image?: string; text?: string } | string)[] } }[];
  results?: { url?: string }[];
  task_status?: string;
  code?: string;
  message?: string;
}

function parseDashscopeOutput(output: DashscopeOutput | undefined): { urls: string[]; texts: string[] } {
  const urls: string[] = [];
  const texts: string[] = [];
  for (const choice of output?.choices ?? []) {
    const content = choice.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part === "string") {
        if (part.trim()) texts.push(part);
      } else if (part.image) {
        urls.push(part.image);
      } else if (part.text) {
        texts.push(part.text);
      }
    }
  }
  for (const r of output?.results ?? []) if (r.url) urls.push(r.url);
  return { urls, texts };
}

/** Download every URL now — DashScope links expire in 24 h — and inline data URLs as-is. */
async function collectDashscopeImages(
  urls: string[],
  texts: string[],
  signal: AbortSignal | undefined,
): Promise<ImageResult> {
  const images: GeneratedImage[] = [];
  const failures: unknown[] = [];
  for (const u of urls) {
    if (u.startsWith("data:")) images.push({ dataUrl: u, mime: mimeOfDataUrl(u) });
    else {
      const img = await tryLinkedImage(u, signal, failures);
      if (img) images.push(img);
    }
  }
  throwIfNoneArrived(images, failures);
  if (!images.length) throw new NoImageError(texts.join(" ").slice(0, 200) || undefined);
  // No usage: DashScope reports image counts and dimensions, not tokens —
  // billing goes through pricePerImage like the other per-image endpoints.
  return { images, ...(texts.length ? { text: texts.join("\n\n") } : {}) };
}

/**
 * `POST /services/aigc/multimodal-generation/generation` — the synchronous
 * path, serving qwen-image-3.0*, qwen-image-edit*, z-image-turbo and wan
 * editing.
 */
async function dashscopeImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const url = `${dashscopeNativeBase(conn.baseUrl)}/services/aigc/multimodal-generation/generation`;
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: dashscopeHeaders(conn),
      body: JSON.stringify(dashscopeBody(conn, req)),
      signal: deadline.signal,
    });
  } finally {
    deadline.done();
  }

  if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());
  const json = (await readImageJson(res, "Image API error", conn, req)) as { code?: string; output?: DashscopeOutput };
  // Status 200 with `code` set is how DashScope delivers e.g.
  // DataInspectionFailed — an ImageHttpError so the structured code survives.
  if (json.code) throw new ImageHttpError("Image API error", 200, JSON.stringify(json));

  const { urls, texts } = parseDashscopeOutput(json.output);
  return collectDashscopeImages(urls, texts, req.signal);
}

/** Wall-clock cap on one async task, submit through last download. */
const DASHSCOPE_TASK_TIMEOUT_MS = 600_000;
/** Poll cadence: the documented ~3 s at first, easing off for long renders. */
const DASHSCOPE_POLL_MS = 3_000;
const DASHSCOPE_POLL_SLOW_MS = 5_000;

/** Sleep that a deadline or the user's 停止 can cut short. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) return fail();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      fail();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The async task flow (wan text-to-image): submit to
 * `/services/aigc/image-generation/generation` with `X-DashScope-Async`, then
 * poll `/tasks/{id}` until it settles. One deadline spans the whole task —
 * the generation is minutes, not seconds, so the per-call cap would be wrong.
 */
async function dashscopeAsyncImage(conn: ImageConn, req: ImageRequest, log: ImageCallLogger): Promise<ImageResult> {
  const base = dashscopeNativeBase(conn.baseUrl);
  const deadline = withDeadline(req.signal, DASHSCOPE_TASK_TIMEOUT_MS);
  try {
    const body = dashscopeBody(conn, req);
    const key = await imageTaskKey(base, conn.modelId, conn.apiKey, body);
    let saved = await readImageTask(key);
    if (!saved) {
      if (!await reserveImageTask(key, { endpoint: conn.baseUrl, modelId: conn.modelId })) throw new Error("An identical image request is being submitted. Retry to resume it.");
      const res = await fetch(`${base}/services/aigc/image-generation/generation`, {
        method: "POST", headers: { ...dashscopeHeaders(conn), "X-DashScope-Async": "enable" },
        body: JSON.stringify(body), signal: deadline.signal,
      });
      if (!res.ok) {
        if ([400, 401, 403, 404, 422, 429].includes(res.status)) await forgetImageTask(key);
        throw new ImageHttpError("Image API error", res.status, await res.text());
      }
      const submitted = await readJson(res, "Image API error") as { code?: string; output?: { task_id?: string } };
      if (submitted.code || !submitted.output?.task_id) {
        const error = new ImageHttpError("Image API error", 200, JSON.stringify(submitted));
        if (submitted.code && retryableModelFailure(error)) await forgetImageTask(key);
        throw error;
      }
      saved = { taskId: submitted.output.task_id, requestId: crypto.randomUUID(), submittedAt: Date.now() };
      try { await saveImageTask(key, saved); }
      catch (e) { throw new Error(`Could not save image task ${saved.taskId}; do not submit again. ${String(e)}`); }
    }
    if (!saved.taskId) throw new Error("The previous image submission has an unknown outcome. Check the provider task history before submitting again.");
    const taskId = saved.taskId;
    if (req.evidence) Object.assign(req.evidence, { requestId: saved.requestId, taskKey: key, pendingTask: taskId });
    log.note({ taskId });

    let polls = 0;
    let misses = 0;
    const submittedAt = Date.now();
    for (;;) {
      await sleep(polls < 10 ? DASHSCOPE_POLL_MS : DASHSCOPE_POLL_SLOW_MS, deadline.signal);
      polls++;

      let json: { output?: DashscopeOutput };
      try {
        const poll = await fetch(`${base}/tasks/${taskId}`, {
          headers: dashscopeHeaders(conn),
          signal: deadline.signal,
        });
        if (!poll.ok) throw new ImageHttpError("Image task error", poll.status, await poll.text(), "task");
        json = (await readImageJson(poll, "Image task error", conn, req)) as { output?: DashscopeOutput };
      } catch (e) {
        // The generation is already paid for and a poll is a cheap GET, so a
        // network blip or a 429 is worth riding out — but only a few in a row,
        // after which the error is real.
        if (deadline.signal.aborted || ++misses >= 3) throw e;
        continue;
      }
      misses = 0;

      const status = json.output?.task_status;
      if (status === "PENDING" || status === "RUNNING") {
        req.onProgress?.({
          phase: status === "PENDING" ? "queued" : "running",
          polls,
          elapsedMs: Date.now() - submittedAt,
          timeoutMs: DASHSCOPE_TASK_TIMEOUT_MS,
        });
        continue;
      }
      if (status === "SUCCEEDED") {
        if (req.evidence) delete req.evidence.pendingTask;
        const { urls, texts } = parseDashscopeOutput(json.output);
        return await collectDashscopeImages(urls, texts, deadline.signal);
      }
      const error = new ImageHttpError("Image task error", 200, JSON.stringify(json.output ?? json), "task");
      if (status !== "FAILED" && status !== "CANCELED") throw error;
      if (req.evidence) delete req.evidence.pendingTask;
      await forgetImageTask(key);
      if (status === "FAILED") throw new ProviderTaskFailedError(error.message);
      throw error;
    }
  } finally {
    deadline.done();
  }
}

// ─── 火山方舟 Seedream (ark) ──────────────────────────────────────────────────
//
// `POST {base}/images/generations` — the OpenAI generations path, so the base is
// the channel's Chat route (`…/api/v3` pay-as-you-go, `…/api/plan/v3` plan).
// The body is not OpenAI's: no `n`, no `quality`, reference images ride a JSON
// `image` field instead of /images/edits multipart, and `watermark` defaults to
// *true* upstream. Synchronous only. Protocol facts: docs/api/landscape.md §7
// 第十三个样本; choices: docs/feature/image-generation-plan.md PR7.

/**
 * One Seedream picture takes 26–43 s (5.0 lite 2K / 5.0 pro 1K, measured); a
 * 4K one longer. Wider than GENERATE_TIMEOUT_MS because a request cut off here
 * has usually already been billed.
 */
const ARK_TIMEOUT_MS = 300_000;

/** The endpoint rejects `data:image/PNG;…` — the format token must be lowercase. */
function lowercaseDataUrlMime(url: string): string {
  const comma = url.indexOf(",");
  if (!url.startsWith("data:") || comma === -1) return url;
  return url.slice(0, comma).toLowerCase() + url.slice(comma);
}

/**
 * The Seedream request body for exactly one picture.
 *
 * `watermark: false` is always written: upstream stamps 「AI 生成」 on every
 * image unless told otherwise, and bills it the same. It sits before
 * `extraBody` so an author who wants the mark can still ask for it.
 * Group/layer/search options are validated against the declared model family.
 * `transparentBackground` becomes the two
 * fields the endpoint insists on together: transparent output must be png.
 */
function arkImageBody(conn: ImageConn, req: ImageRequest): Record<string, unknown> {
  const refs = (req.images ?? []).map(lowercaseDataUrlMime);
  const mode = conn.options?.seedreamMode ?? "single";
  if (refs.length > (conn.dialect === "seedream-5-pro" ? 10 : 14)) throw new Error("Too many Seedream reference images.");
  const size = mode === "layers" && req.size && /[x*]/i.test(req.size) ? "auto" : req.size;
  if (req.evidence) req.evidence.spec.size = size;
  if (mode === "layers" && (conn.dialect !== "seedream-5-pro" || refs.length !== 1 || req.transparentBackground)) {
    throw new Error("Layer decomposition requires Seedream Pro/Flash, exactly one input and no transparent-edit mode.");
  }
  if (mode === "group" && conn.dialect === "seedream-5-pro") throw new Error("This model does not support grouped images.");
  if (conn.options?.webSearch && conn.dialect !== "seedream-5-lite") throw new Error("Web search requires Seedream 5.0 Lite.");
  if (conn.options?.stream && conn.dialect === "seedream-5-pro") throw new Error("This model does not support image streaming.");
  return {
    model: conn.modelId,
    prompt: req.prompt,
    // One reference goes as a string, several as an array — both documented.
    ...(refs.length === 1 ? { image: refs[0] } : refs.length > 1 ? { image: refs } : {}),
    ...(size ? { size } : {}),
    ...(mode === "layers" ? { layer_decomposition: true } : {}),
    ...(mode === "group" ? { sequential_image_generation: "auto", sequential_image_generation_options: { max_images: Math.max(1, Math.min(req.n ?? 1, 15 - refs.length)) } } : {}),
    ...(conn.options?.webSearch ? { tools: [{ type: "web_search" }] } : {}),
    ...(conn.options?.stream ? { stream: true } : {}),
    response_format: "b64_json",
    watermark: false,
    ...(req.transparentBackground ? { background: "transparent", output_format: "png" } : {}),
    ...req.extraBody,
  };
}

/**
 * The 400 for a transparent-background request whose PNG has an alpha channel
 * but no transparent pixel. The app only reads the header, which says "may be
 * transparent"; the endpoint decodes and says which. It refuses before
 * drawing, so the answer costs nothing.
 */
function isNoTransparentPixelError(err: unknown): boolean {
  if (!(err instanceof ImageHttpError) || err.status !== 400) return false;
  return (err.param === undefined || err.param === "image") && /transparent pixel/i.test(err.body);
}

/**
 * Generate with Seedream.
 *
 * The endpoint has no `n`. Its group mode (`sequential_image_generation`) is
 * not the same thing: the model decides how many to draw and draws a related
 * *set*, not alternatives — and 5.0 pro has no group mode at all. So `n`
 * candidates are `n` single-picture requests in parallel, which bill exactly
 * what `n` pictures cost anyway. A request that fails while others succeed is
 * reported in `text`, not thrown: the successful ones are already paid for.
 */
async function arkImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const n = conn.options?.seedreamMode && conn.options.seedreamMode !== "single" ? 1 : Math.max(1, req.n ?? 1);
  const evidence = Array.from({ length: n }, (): ImageEvidence => ({ outcome: "failed", spec: { ...req.evidence?.spec } }));
  const settled = await Promise.allSettled(evidence.map(e => arkImageOnce(conn, { ...req, evidence: e })));
  if (req.evidence) {
    req.evidence.generatedImages = evidence.reduce((sum, e) => sum + (e.generatedImages ?? 0), 0);
    req.evidence.rawUsage = evidence.map(e => e.rawUsage);
    req.evidence.partial = settled.some(s => s.status === "rejected") || evidence.some(e => e.partial);
    req.evidence.requests = settled.filter(s => s.status === "fulfilled").length;
    if (evidence.every(e => e.spec.size === evidence[0]?.spec.size)) req.evidence.spec = evidence[0].spec;
    req.evidence.reportedCost = evidence.every(e => e.reportedCost !== undefined)
      ? evidence.reduce((sum, e) => sum + e.reportedCost!, 0) : undefined;
  }
  const images: GeneratedImage[] = [];
  const failures: unknown[] = [];
  for (const s of settled) {
    if (s.status === "fulfilled") images.push(...s.value);
    else failures.push(s.reason);
  }
  if (!images.length) throw failures[0];
  if (!failures.length) return { images };
  const reason = failures[0] instanceof Error ? failures[0].message : String(failures[0]);
  return { images, text: `${failures.length} of ${n} requests returned no image: ${reason}` };
}

async function arkImageOnce(conn: ImageConn, req: ImageRequest): Promise<GeneratedImage[]> {
  try {
    return await arkImageRequest(conn, req);
  } catch (err) {
    // Nothing transparent to keep, so the plain edit is the same request as
    // far as the picture goes — retried once, without the two fields.
    if (!req.transparentBackground || !isNoTransparentPixelError(err)) throw err;
    return await arkImageRequest(conn, { ...req, transparentBackground: false });
  }
}

async function arkImageRequest(conn: ImageConn, req: ImageRequest): Promise<GeneratedImage[]> {
  const url = openaiUrl(conn.baseUrl, "/images/generations");
  const deadline = withDeadline(req.signal, ARK_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...costReportHeaders(costReportingPlatform(conn)),
        ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
      },
      body: JSON.stringify(arkImageBody(conn, req)),
      signal: deadline.signal,
    });
    if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());
    if (res.headers.get("content-type")?.includes("text/event-stream")) return (await collectImageStream(res, conn, req)).images;
    return await parseArkImagePayload(await readImageJson(res, "Image API error", conn, req), deadline.signal);
  } finally {
    deadline.done();
  }
}

/**
 * The `{ data: [...] }` answer. An entry can be `{ error: { code, message } }`
 * on its own — a moderation refusal (`OutputImageSensitiveContentDetected`)
 * drops that one picture and keeps the rest. Only when nothing came back is it
 * an error, thrown with the entry's structured code so a refusal is never read
 * as "this endpoint cannot edit" (isEditUnsupportedError).
 *
 * `usage.output_tokens` is deliberately not returned: it is pixels / 256, a
 * reference figure, while the bill is per picture (`generated_images`). As
 * token usage it would make a token-priced fee group charge money that was
 * never spent; the per-image price covers these models.
 */
async function parseArkImagePayload(raw: unknown, signal?: AbortSignal): Promise<GeneratedImage[]> {
  const json = raw as {
    data?: { b64_json?: string; url?: string; name?: string; description?: string; z_index?: number; bounding_box?: unknown; error?: { code?: string; message?: string } }[];
    error?: { code?: string; message?: string } | string;
  };
  if (json.error) throw new ImageHttpError("Image API error", 200, JSON.stringify({ error: json.error }));
  const images: GeneratedImage[] = [];
  const failures: unknown[] = [];
  let refused: { code?: string; message?: string } | undefined;
  for (const entry of json.data ?? []) {
    const before = images.length;
    if (entry.b64_json) images.push(imageFromBase64(entry.b64_json));
    else if (entry.url?.startsWith("data:")) images.push(imageFromDataUrl(entry.url));
    // A 24-hour link when the author's extraBody asked for `url`.
    else if (entry.url) {
      const img = await tryLinkedImage(entry.url, signal, failures);
      if (img) images.push(img);
    } else if (entry.error) refused ??= entry.error;
    if (images.length > before && (entry.z_index !== undefined || entry.bounding_box !== undefined)) {
      images[images.length - 1].layer = { name: entry.name, description: entry.description, zIndex: entry.z_index, boundingBox: entry.bounding_box };
    }
  }
  if (images.length) return images;
  if (!refused) throwIfNoneArrived(images, failures);
  if (refused) throw new ImageHttpError("Image API error", 200, JSON.stringify({ error: refused }));
  throw new NoImageError();
}

// ─── ComfyUI (local instance, imported workflow) ─────────────────────────────
//
// The one route with no model id: the whole "model" is an API-format workflow
// the author exported from ComfyUI and imported in Settings (ImageCaps.comfy).
// This adapter only injects the request's values into the graph's placeholder
// nodes (lib/comfy/workflow.ts) and drives submit → poll → fetch; it never
// constructs nodes itself. Design: docs/feature/comfyui-plan.md §2.

/** Wall-clock cap on one workflow run — local SD on a weak GPU takes minutes. */
const COMFY_TASK_TIMEOUT_MS = 600_000;
/** Constant cadence: a loopback GET is nearly free, so no backoff needed. */
const COMFY_POLL_MS = 1_000;

/**
 * A fresh random seed per submission. ComfyUI caches node outputs by input
 * hash, so resubmitting a byte-identical graph re-executes nothing and can
 * complete without producing a new image — "retry" only means anything if the
 * seed moves. An explicit `extraBody.seed` overrides for reproducible runs.
 */
function randomComfySeed(): number {
  return Math.floor(Math.random() * 0xffff_ffff);
}

interface ComfyHistoryEntry {
  status?: { status_str?: string; completed?: boolean; messages?: [string, Record<string, unknown>][] };
  outputs?: Record<string, { images?: { filename?: string; subfolder?: string; type?: string }[] }>;
}

/**
 * The files a finished run produced. SaveImage nodes emit `type: "output"`,
 * PreviewImage emits `"temp"` — when both exist only the outputs count, so an
 * author's debugging preview nodes don't leak into the result.
 */
function collectComfyFiles(entry: ComfyHistoryEntry): { filename: string; subfolder: string; type: string }[] {
  const all: { filename: string; subfolder: string; type: string }[] = [];
  for (const out of Object.values(entry.outputs ?? {})) {
    for (const img of out.images ?? []) {
      if (img.filename) all.push({ filename: img.filename, subfolder: img.subfolder ?? "", type: img.type ?? "output" });
    }
  }
  const saved = all.filter((f) => f.type === "output");
  return saved.length ? saved : all;
}

/** A failed run's detail, shaped so parseErrorBody surfaces the message. */
function comfyErrorDetail(status: NonNullable<ComfyHistoryEntry["status"]>): string {
  for (const [name, data] of status.messages ?? []) {
    if (name === "execution_error") {
      const nodeType = typeof data.node_type === "string" ? data.node_type : "node";
      const msg = typeof data.exception_message === "string" ? data.exception_message : "execution failed";
      return JSON.stringify({ message: `${nodeType}: ${msg}` });
    }
  }
  return JSON.stringify({ message: status.status_str ?? "the workflow run failed" });
}

/**
 * Best-effort cancel after the author's 停止 (or the deadline): drop the job
 * from the queue, and only if it is confirmed to be the one *running* send an
 * interrupt — a blind /interrupt would kill whatever the author's own ComfyUI
 * tab happens to be rendering.
 */
async function cancelComfyTask(base: string, promptId: string): Promise<void> {
  try {
    await fetch(`${base}/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delete: [promptId] }),
    });
    const res = await fetch(`${base}/queue`);
    if (!res.ok) return;
    const q = (await res.json()) as { queue_running?: unknown[][] };
    const running = q.queue_running?.some((item) => Array.isArray(item) && item[1] === promptId);
    if (running) await fetch(`${base}/interrupt`, { method: "POST" });
  } catch {
    // The job at worst renders into ComfyUI's own output folder unobserved.
  }
}

/**
 * Upload one input image to ComfyUI's input store, returning the name a
 * LoadImage node's `image` input takes.
 *
 * A fresh random filename per upload, `overwrite` on: reusing a name would be
 * exactly the input-hash collision the seed randomization exists to avoid —
 * a LoadImage whose filename *and* bytes both repeat resolves from cache.
 *
 * **`Content-Type` must not be set here** — same multipart rule as
 * `openaiEdit`: the webview generates the boundary-bearing header only for
 * headers the caller did not declare.
 */
async function uploadComfyImage(base: string, dataUrl: string, signal: AbortSignal): Promise<string> {
  const { bytes, mime } = decodeDataUrl(dataUrl);
  const form = new FormData();
  const name = `aiwriter-${Math.random().toString(36).slice(2, 10)}.${extForMime(mime)}`;
  form.append("image", new Blob([bytes], { type: mime }), name);
  form.append("overwrite", "true");
  const res = await fetch(`${base}/upload/image`, { method: "POST", body: form, signal });
  if (!res.ok) throw new ImageHttpError("ComfyUI upload error", res.status, await res.text());
  const json = (await readJson(res, "ComfyUI upload error")) as { name?: string; subfolder?: string };
  if (!json.name) throw new ImageHttpError("ComfyUI upload error", 200, JSON.stringify(json).slice(0, 400));
  return json.subfolder ? `${json.subfolder}/${json.name}` : json.name;
}

async function comfyImage(conn: ImageConn, req: ImageRequest, log: ImageCallLogger): Promise<ImageResult> {
  const raw = conn.comfy?.workflow;
  if (!raw) {
    throw new Error("This model has no ComfyUI workflow imported — import an API-format export in Settings → 渠道与模型.");
  }
  const parsed = parseComfyWorkflow(raw);
  if ("error" in parsed) {
    throw new Error(`The stored ComfyUI workflow no longer parses (${parsed.error}) — re-import it in Settings.`);
  }

  // Input images ride the workflow's own LoadImage nodes — checked before any
  // upload so a mismatch costs nothing. A plain Error on purpose: it stays out
  // of isEditUnsupportedError (which only reads ImageHttpError), so the
  // no-slots case surfaces as configuration advice instead of triggering the
  // degrade-to-regeneration retry against the same graph.
  const inputImages = req.images ?? [];
  const slots = analyzeComfyWorkflow(parsed.graph).loadImageNodes.length;
  if (inputImages.length > slots) {
    throw new Error(
      slots === 0
        ? "This workflow has no LoadImage node, so it cannot take input images — img2img and references need a workflow with one."
        : `This workflow has ${slots} image input(s) (LoadImage) but ${inputImages.length} were supplied — drop some references or export a workflow with more slots.`,
    );
  }

  const base = trimBase(conn.baseUrl);
  const deadline = withDeadline(req.signal, COMFY_TASK_TIMEOUT_MS);
  let promptId: string | undefined;
  try {
    // Uploads share the run's deadline — a stalled 8MB transfer to a hung
    // instance should die with the run, not hold its own timer.
    const explicitSeed = req.extraBody?.seed;
    const size = parseComfySize(req.size);
    const imageNames: string[] = [];
    for (const dataUrl of inputImages) {
      imageNames.push(await uploadComfyImage(base, dataUrl, deadline.signal));
    }
    const graph = injectComfyInputs(parsed.graph, {
      prompt: req.prompt,
      negative: req.negative,
      seed: typeof explicitSeed === "number" ? explicitSeed : randomComfySeed(),
      ...(size ?? {}),
      batch: req.n,
      ...(imageNames.length ? { imageNames } : {}),
    });
    if (!graph) {
      throw new Error(
        "No positive-prompt node could be located in this workflow — in ComfyUI, title a text node \"positive\"（正面） and re-export the API format.",
      );
    }
    const res = await fetch(`${base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: graph }),
      signal: deadline.signal,
    });
    // A 400 here carries node_errors — missing custom nodes, renamed
    // checkpoints — which is exactly what the author needs to see verbatim.
    if (!res.ok) throw new ImageHttpError("ComfyUI error", res.status, await res.text());
    const submitted = (await readImageJson(res, "ComfyUI error", conn, req)) as { prompt_id?: string };
    if (!submitted.prompt_id) {
      throw new ImageHttpError("ComfyUI error", 200, JSON.stringify(submitted).slice(0, 400));
    }
    promptId = submitted.prompt_id;
    // Same rule as the DashScope task id: the one fact a hung poll would
    // otherwise take with it.
    log.note({ taskId: promptId });

    let misses = 0;
    let polls = 0;
    const submittedAt = Date.now();
    for (;;) {
      await sleep(COMFY_POLL_MS, deadline.signal);
      polls++;

      let entry: ComfyHistoryEntry | undefined;
      try {
        const poll = await fetch(`${base}/history/${promptId}`, { signal: deadline.signal });
        if (!poll.ok) throw new ImageHttpError("ComfyUI task error", poll.status, await poll.text(), "task");
        const json = (await readImageJson(poll, "ComfyUI task error", conn, req)) as Record<string, ComfyHistoryEntry>;
        entry = json[promptId];
      } catch (e) {
        // A loopback blip is rare but a restarting ComfyUI is not — ride out a
        // few misses before calling it real, like the DashScope poll does.
        if (deadline.signal.aborted || ++misses >= 3) throw e;
        continue;
      }
      misses = 0;

      // History only records finished runs — absent means still queued/running,
      // and there is no way here to tell which, so `phase` is left out.
      if (!entry) {
        req.onProgress?.({
          polls,
          elapsedMs: Date.now() - submittedAt,
          timeoutMs: COMFY_TASK_TIMEOUT_MS,
        });
        continue;
      }
      if (entry.status?.status_str === "error") {
        throw new ProviderTaskFailedError(`ComfyUI task failed: ${comfyErrorDetail(entry.status)}`);
      }

      const files = collectComfyFiles(entry);
      if (!files.length) {
        throw new NoImageError(
          "the workflow completed without producing an image — does it end in a SaveImage node? (An unchanged graph also re-executes nothing; the app randomizes the seed to avoid this.)",
        );
      }
      const images: GeneratedImage[] = [];
      const failures: unknown[] = [];
      for (const f of files) {
        const query =
          `filename=${encodeURIComponent(f.filename)}` +
          `&subfolder=${encodeURIComponent(f.subfolder)}` +
          `&type=${encodeURIComponent(f.type)}`;
        const img = await tryLinkedImage(`${base}/view?${query}`, deadline.signal, failures);
        if (img) images.push(img);
      }
      throwIfNoneArrived(images, failures);
      // No usage and no text: ComfyUI meters nothing, and billing stays on
      // pricePerImage (normally 0 — it is the author's own GPU).
      return { images };
    }
  } catch (e) {
    if (promptId && deadline.signal.aborted) void cancelComfyTask(base, promptId);
    throw e;
  } finally {
    deadline.done();
  }
}
