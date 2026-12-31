import { distributionAllows } from "../distribution";
import { withAiActivity } from "../aiActivity";
import i18n from "../../i18n";
import { forgetImageTask } from "./imageTasks";
import { validateGeneratedImage } from "../image/validateGenerated";
import type { ImageEvidence } from "./imageEvidence";
import { usesVertexServiceAccount } from "./platforms";
import { isNanoBanana3 } from "./vertexExpress";
import { vertexDeployment } from "./vertexServiceAccount";
import { resolvedImageCaps } from "./imageFamily";
import { beginImageApiLog, type ImageCallLogger } from "./apiLog";
import type { Model, Provider } from "./configDb";
import { effectiveAsyncTask, effectiveImageRoute } from "./imageRoute";
import { ProviderRefusalError, ProviderTaskFailedError, type ImageRoute } from "./types";
import { retryableModelFailure } from "./modelGroupRun";
import {
  type ImageConn,
  type ImageRequest,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
} from "./imageWire";
import { openaiImage, grokImage, openaiEdit, responsesImage } from "./imageOpenAi";
import { minimaxImage } from "./imageMiniMax";
import { midjourneyImage } from "./imageMidjourney";
import { chatImage } from "./imageChat";
import { geminiImage } from "./imageGemini";
import { dashscopeImage, dashscopeAsyncImage } from "./imageDashscope";
import { arkImage } from "./imageArk";
import { comfyImage } from "./imageComfy";
export {
  type ImageConn,
  type ImageProgress,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
} from "./imageWire";
export { MINIMAX_IMAGE_PROMPT_LIMIT } from "./imageMiniMax";
export { dashscopeNativeBase } from "./imageDashscope";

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
