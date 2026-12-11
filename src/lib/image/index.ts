import { saveImageBundle } from "./resultBundle";
import type { ImageResult } from "../ai/image";
import type { ImageEvidence } from "../ai/imageEvidence";
/**
 * Image generation domain: prompt building (./promptGen), size negotiation and
 * usage accounting. The wire client itself lives in lib/ai/image.ts alongside
 * the other provider adapters.
 */

import { type ImageCaps, type Model } from "../ai/configDb";
import { imageDialect, imageSelection, validateImageSelection, validateImageOutputConfig, ImageOutputValidationError, type ImageParamSelection, type ImageParamOptions, type ImageWireParams } from "../ai/imageDialects";
import { readImageHeader } from "./imageSize";
import { recordUsage } from "../ai/usageRow";
import type { ImageAspect } from "./promptGen";

export * from "./promptGen";

/**
 * Resolve the author's framing choices into the wire fields one request should
 * carry, honouring the model's declared parameter dialect.
 *
 * With a dialect declared, the dialect table decides (Gemini's ratio +
 * imageSize, or GPT-Image's computed pixel size + quality). Without one, the
 * pre-dialect behaviour stands: an explicit size wins, else the closest of the
 * model's declared sizes, else no size at all — and the aspect rides along for
 * the routes that can express it.
 */
export function imageRequestParams(
  caps: ImageCaps | undefined,
  sel: ImageParamSelection,
  /** `edit` marks an image-conditioned call — see ImageDialectSpec.params. */
  opts?: ImageParamOptions,
): ImageWireParams {
  const spec = imageDialect(caps?.dialect);
  if (!spec && !caps?.overrides && !caps?.defaults && !sel.sizingMode) {
    return { aspect: sel.aspect, size: sel.size?.trim() || sizeForAspect(sel.aspect ?? "1:1", caps?.sizes) };
  }
  // Old generic callers pass a size without a mode; declared dialects used
  // to ignore that field and must keep doing so until exact is explicit.
  const configError = caps && validateImageOutputConfig(caps);
  if (configError) throw new ImageOutputValidationError(configError);
  const selection = imageSelection(caps, {
    ...sel,
    ...(!spec && sel.size && !sel.sizingMode ? { sizingMode: "exact" as const } : {}),
  });
  const error = validateImageSelection(caps, selection);
  if (error) throw new ImageOutputValidationError(error);
  if (selection.sizingMode === "exact") {
    if ((caps?.dialect === "nanobanana" || caps?.dialect === "nanobanana-2")) throw new ImageOutputValidationError("mode");
    // Nano Banana 3 spells exact pixels as `imageSize: "WxH"` and refuses an aspectRatio beside it.
    if (caps?.dialect === "nanobanana-3") return { imageSize: selection.size!.trim().replace(/[x*]/, "x") };
    if (caps?.dialect === "wan2.7" && opts?.edit) {
      const editError = validateImageSelection({ ...caps, overrides: {
        ...caps.overrides, pixels: { ...caps.overrides?.pixels, maxEdge: Math.min(caps.overrides?.pixels?.maxEdge ?? 2048, 2048) },
      } }, selection);
      if (editError) throw new ImageOutputValidationError(editError);
    }
    return {
      ...(!sel.sizingMode && !spec && sel.aspect ? { aspect: sel.aspect } : {}),
      size: selection.size!.trim().replace(/[x*]/, caps?.dialect === "wan2.7" || caps?.dialect === "qwen-image" ? "*" : "x"),
      ...(selection.quality ? { quality: selection.quality } : {}),
    };
  }
  if (spec) {
    const params = spec.params(selection, opts);
    if (params.size && /^\d+[x*]\d+$/.test(params.size)) {
      const dimensionError = validateImageSelection(caps, { sizingMode: "exact", size: params.size }, false);
      // Pixel constraints apply to computed output too, independent of mode availability.
      if (dimensionError) throw new ImageOutputValidationError(dimensionError);
    }
    return params;
  }
  return {
    aspect: selection.aspect,
    size: selection.resolution || sizeForAspect(selection.aspect ?? "1:1", caps?.sizes),
    ...(selection.quality ? { quality: selection.quality } : {}),
  };
}

/** Same selected spec for estimates and usage; inactive sizing fields are removed. */
export function imageSelectedSpec(caps: ImageCaps | undefined, sel: ImageParamSelection): { size?: string; quality?: string } {
  const selected = imageSelection(caps, sel);
  // Resolve implicit preset sizes too, while keeping an explicitly picked tier
  // as the billing key. Invalid input has no estimate and is rejected on submit.
  let implicitSize: string | undefined;
  try {
    const wire = imageRequestParams(caps, sel);
    implicitSize = wire.imageSize ?? wire.size;
  } catch (e) {
    if (!(e instanceof ImageOutputValidationError)) throw e;
  }
  return { size: selected.sizingMode === "exact" ? selected.size : selected.resolution || implicitSize, quality: selected.quality };
}

/**
 * The pixel size of an input image, read off the head of its data URL — for
 * `ImageParamOptions.inputSize`. Header-only: PNG/GIF/WebP answer in the first
 * few dozen bytes and a JPEG within its leading segments, so only the first
 * 64 KB of base64 is decoded. Undefined when the format isn't one this app
 * accepts or the URL isn't a data URL.
 */
export function inputImageSize(dataUrl: string): { width: number; height: number } | undefined {
  const header = inputImageHeader(dataUrl);
  return header ? { width: header.width, height: header.height } : undefined;
}

/** The header of an input image's data URL — from its first 64KB only, as above. */
function inputImageHeader(dataUrl: string): ReturnType<typeof readImageHeader> | undefined {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma === -1) return undefined;
  const head = dataUrl.slice(comma + 1, comma + 1 + 64 * 1024).replace(/[^A-Za-z0-9+/=]/g, "");
  try {
    const binary = atob(head.slice(0, head.length - (head.length % 4)));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return readImageHeader(bytes) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether an input image may carry transparency the endpoint could keep: a
 * PNG whose header declares alpha. "May" — an alpha channel can be fully
 * opaque, and only a decode would tell; the ark route lets the endpoint say
 * so for free (image.ts `isNoTransparentPixelError`) rather than decoding here.
 */
export function mayBeTransparentPng(dataUrl: string): boolean {
  if (!/^data:image\/png[;,]/i.test(dataUrl)) return false;
  return inputImageHeader(dataUrl)?.alpha === true;
}

/**
 * Pick the declared size closest to the requested aspect ratio.
 *
 * Returns undefined when the model declares no sizes — that is the signal to
 * omit the parameter entirely, which several endpoints (xAI, some relays)
 * require: they reject `size` outright rather than ignoring it.
 */
export function sizeForAspect(
  /** "3:4" and friends. Typed loosely because it also arrives from a proposal,
   *  where it survived a round-trip through JSON as a plain string. */
  aspect: ImageAspect | string,
  sizes: string[] | undefined,
): string | undefined {
  if (!sizes?.length) return undefined;
  const [aw, ah] = aspect.split(":").map(Number);
  const target = aw / ah;
  let best: string | undefined;
  let bestDelta = Infinity;
  for (const size of sizes) {
    // "x" is the app's convention, "*" is DashScope's, "×" is a human's.
    const [w, h] = size.toLowerCase().split(/[x*×]/).map(Number);
    if (!w || !h) continue;
    const delta = Math.abs(w / h - target);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = size;
    }
  }
  return best ?? sizes[0];
}

/**
 * 记一次出图运行。
 *
 * 走的是全应用唯一的写入口（`lib/ai/usageRow.recordUsage`），所以出图和
 * 对话的账进同一张表、用同一份算式，并且同样一式两份（项目 + 总体）。
 *
 * 出图端点常按**规格**计价（同一个模型 1K 一个价、2K 另一个价），所以这里
 * 把请求的尺寸 / 质量一并交上去——计费组按张计价时拿它去档位表里匹配，
 * 按 token 计价时（gpt-image 那一类）它只是行上的一条记录。
 * `inputImages` 是发出去的参考图张数：编辑 / 垫图在多数端点上另收。
 */
export async function recordImageUsage(
  /** Null before a project is open — 总体那份照记，项目那份跳过。 */
  projectPath: string | null,
  model: Model,
  task: string,
  images: number,
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number },
  spec: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
  inputImages = 0,
  requestId?: string,
  evidence?: ImageEvidence,
): Promise<void> {
  // `model.id`，不是 `model.modelId`：别的写入方记的都是配置里的内部 id，
  // 这里曾经记供应商的模型串，于是同一列里混了两套标识空间，用量卷不出
  // 这笔账算在哪个模型头上。老行还是老样子，读那一侧两种都认。
  await recordUsage(projectPath, {
    model,
    task,
    requestId,
    promptTokens: usage?.inputTokens,
    completionTokens: usage?.outputTokens,
    cachedTokens: usage?.cachedTokens,
    outputUnits: evidence?.generatedImages ?? images,
    spec: evidence?.spec ?? spec,
    inputImages,
    // 出图不走四个对话适配器，没有上游报价。
    reportedCost: evidence?.reportedCost ?? null,
    ...(evidence ? { usageEvidence: { outcome: evidence.outcome, source: evidence.rawUsage ? "reported" as const : "unreported" as const,
      fields: { ...usage, ...evidence.usage, reportedCost: evidence.reportedCost }, media: evidence },
      requests: evidence.requests ?? (evidence.outcome === "complete" ? 1 : 0) } : {}),
  });
}

/** One receipt before materialization, with structured multi-image output kept together. */
export async function settleImageResult(projectPath: string | null, model: Model, task: string, inputs: number, result: ImageResult): Promise<void> {
  await recordImageUsage(projectPath, model, task, result.images.length, result.usage,
    result.evidence?.spec, inputs, result.requestId, result.evidence);
  if (projectPath && result.images.length && (model.caps?.options?.seedreamMode === "group" || result.images.some(i => i.layer))) {
    const manifest = await saveImageBundle(projectPath, result);
    result.text = [result.text, manifest].filter(Boolean).join("\n");
  }
}
