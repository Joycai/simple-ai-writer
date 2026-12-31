import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import { fetch } from "../http";
import { openaiUrl } from "./urls";
import {
  type ImageConn,
  type ImageRequest,
  type ImageResult,
  ImageHttpError,
  readJson,
  GENERATE_TIMEOUT_MS,
  withDeadline,
  collectLinkedImages,
} from "./imageWire";

export const MINIMAX_IMAGE_PROMPT_LIMIT = 1500;

/** MiniMax image-01 has a dedicated endpoint, not OpenAI Images. */
export async function minimaxImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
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
    return await collectLinkedImages(raw.data?.image_urls ?? [], [], deadline.signal);
  } finally { deadline.done(); }
}
