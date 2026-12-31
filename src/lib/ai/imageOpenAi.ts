import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import { gptImageComplexity } from "./modelPresets";
import { fetch } from "../http";
import { usageSnapshot } from "./streamUsage";
import { openaiUrl } from "./urls";
import {
  type ImageConn,
  type ImageRequest,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
  GENERATE_TIMEOUT_MS,
  withDeadline,
  readImageJson,
  dataUrlOf,
  decodeDataUrl,
  extForMime,
  sniffImageMime,
  imageFromBase64,
  imageFromDataUrl,
  tryLinkedImage,
  throwIfNoneArrived,
} from "./imageWire";
import { checkResponsesImageRefusal, collectImageStream } from "./imageStream";

// ─── OpenAI / OpenAI-compatible ──────────────────────────────────────────────

/**
 * `POST /images/generations`. Also the path for xAI and relays, which speak the
 * same shape with a smaller parameter set — hence sending `size` only when the
 * caller asked for one: xAI rejects the parameter outright.
 */
export async function openaiImage(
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
export async function grokImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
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
export async function openaiEdit(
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

/** Responses has a conversational driver and a separately selected image tool model. */
export async function responsesImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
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
