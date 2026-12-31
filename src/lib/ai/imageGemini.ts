import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import { geminiImageThinkingLevel } from "./modelPresets";
import type { ImageEvidence } from "./imageEvidence";
import { isNanoBanana3 } from "./vertexExpress";
import { fetch } from "../http";
import { convertToGeminiContents, geminiErrorBody, geminiModelRequestUrl, geminiRequestAuth } from "./gemini";
import { toSafetySettingsArray } from "./safety";
import { usageSnapshot } from "./streamUsage";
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
  readImageJson,
  imageFromBase64,
} from "./imageWire";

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
export async function geminiImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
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
