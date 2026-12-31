import { imageEvents } from "./imageEvents";
import { validateGeneratedImage } from "../image/validateGenerated";
import { captureImageEvidence } from "./imageEvidence";
import { ProviderRefusalError } from "./types";
import {
  type ImageConn,
  type ImageRequest,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
  GENERATE_TIMEOUT_MS,
  withDeadline,
  imageFromBase64,
  tryLinkedImage,
} from "./imageWire";

export function checkResponsesImageRefusal(response?: {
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

export function isImageRefusalReason(reason?: string): boolean {
  return /^(?:content_filter|sensitive|blocked|refused|refusal)$/i.test(reason ?? "");
}

/** Final images survive a stream error; preview frames never count as delivered images. */
export async function collectImageStream(res: Response, conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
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
