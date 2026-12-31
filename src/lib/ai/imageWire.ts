import type { ImageOptions } from "./imageOptions";
import type { ConnOptions } from "./conn";
import { captureImageEvidence, type ImageEvidence } from "./imageEvidence";
import type { ImageDialect } from "./imageDialects";
import type { ComfyWorkflowConfig } from "../comfy/workflow";
import { fetch } from "../http";
import type { GeminiSafetySettings } from "./safety";
import { ProviderHttpError, type ApiStandard, type AuthMode, type ImageRoute } from "./types";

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

export interface ImageRequest {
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
export async function readJson(res: Response, label: string): Promise<unknown> {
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
export const GENERATE_TIMEOUT_MS = 180_000;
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
export function withDeadline(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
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
export async function readImageJson(res: Response, label: string, conn: ImageConn, req: ImageRequest): Promise<unknown> {
  const raw = await readJson(res, label);
  if (req.evidence) captureImageEvidence(req.evidence, raw, conn);
  return raw;
}

// ─── Shared helpers ──────────────────────────────────────────────────────────

export function dataUrlOf(mime: string, base64: string): string {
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
export function decodeDataUrl(dataUrl: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma === -1) throw new Error("Input image is not a data URL");
  const mime = dataUrl.slice(5, comma).replace(";base64", "").trim() || "image/png";
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, mime };
}

/** File extension to send with an uploaded part; the API validates on it. */
export function extForMime(mime: string): string {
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
export function sniffImageMime(base64: string, fallback = "image/png"): string {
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
export function imageFromBase64(base64: string, declared?: string): GeneratedImage {
  const mime = sniffImageMime(base64, declared || "image/png");
  return { dataUrl: dataUrlOf(mime, base64), mime };
}

/** Same rule for a data URL already assembled by the endpoint. */
export function imageFromDataUrl(dataUrl: string): GeneratedImage {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return { dataUrl, mime: mimeOfDataUrl(dataUrl) };
  const payload = dataUrl.slice(comma + 1);
  const declared = mimeOfDataUrl(dataUrl);
  const mime = sniffImageMime(payload, declared);
  return mime === declared ? { dataUrl, mime } : { dataUrl: dataUrlOf(mime, payload), mime };
}

/** A whole string that is nothing but a picture — a bare link or bare base64. */
export function classifyBareText(text: string): { kind: "link" | "base64"; value: string } | undefined {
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
export async function urlToDataUrl(url: string, signal?: AbortSignal): Promise<GeneratedImage> {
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
export async function tryLinkedImage(url: string, signal: AbortSignal | undefined, failures: unknown[]): Promise<GeneratedImage | undefined> {
  try {
    return await urlToDataUrl(url, signal);
  } catch (e) {
    failures.push(e);
    console.warn("[image] a generated picture could not be downloaded; keeping the rest", e);
    return undefined;
  }
}

/** The first download failure, when it is the reason there is no picture to return. */
export function throwIfNoneArrived(images: GeneratedImage[], failures: unknown[]): void {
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

/** Download every URL now — DashScope links expire in 24 h — and inline data URLs as-is. */
export async function collectLinkedImages(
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

/** Wall-clock cap on one async task, submit through last download. */
export const IMAGE_TASK_TIMEOUT_MS = 600_000;
export const IMAGE_TASK_SLOW_POLL_MS = 5_000;

/** Sleep that a deadline or the user's 停止 can cut short. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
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
