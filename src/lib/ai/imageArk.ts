import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import type { ImageEvidence } from "./imageEvidence";
import { fetch } from "../http";
import { openaiUrl } from "./urls";
import {
  type ImageConn,
  type ImageRequest,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
  withDeadline,
  readImageJson,
  imageFromBase64,
  imageFromDataUrl,
  tryLinkedImage,
  throwIfNoneArrived,
} from "./imageWire";
import { collectImageStream } from "./imageStream";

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
export async function arkImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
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
