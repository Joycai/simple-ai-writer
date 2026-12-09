/**
 * Media admission: which kinds of media a request on this route, to this
 * model, may carry (docs/feature/video-input.md §「历史里的媒体按请求放行」).
 *
 * The one answer. The request plan holds it (`RequestPlan.media`) and
 * `streamCompletion` projects every message through it before an adapter
 * sees the request; the gates that decide whether a part is built at all —
 * the composer's clip gate (`canReadVideo`) and the PDF subagent's
 * eligibility (`readsPdf`) — and the settings page's 将发送 summary ask the
 * same function. Before, the
 * attach gates asked the tables on their own and nothing asked again at send
 * time — so a clip attached under one model stayed in the history and went
 * out, every turn, to whatever model the author switched to next.
 *
 * Three layers:
 *   - **the protocol** — whether this family's adapter has a spelling for the
 *     part at all (`spelledMedia`). A protocol fact, always applied: it is what
 *     keeps a part from reaching an adapter's backstop throw.
 *   - **the model's declaration** — what the author said the model reads: its
 *     type (does it see pictures at all), `videoInput`, `pdfInput`. No probe
 *     can ask without spending a real payload.
 *   - **the platform** — whether this route, for this id behind this upstream,
 *     was seen to read it (the `videoInput` / `pdfInput` capability cells).
 *     Asked only about a declaration: a request that declares nothing — a live
 *     probe measuring whether a platform reads a clip — sends what the protocol
 *     can spell, or the probe would measure the table instead of the platform.
 */

import type { ModelType } from "../configDb";
import type { MediaKind } from "../mediaParts";
import type { Wire } from "../platforms";
import { familyOf, type ProtocolFamily } from "../types";
import { hasCapability, type CapabilityModel } from "./resolve";
import { SEES_IMAGES } from "./rules";

/** Per kind, whether this request may carry it. */
export type MediaAdmission = Readonly<Record<MediaKind, boolean>>;

/**
 * What this request does to an admitted clip's `fps` field: write this value,
 * remove the field (`"none"`: the route ignores it, or no fps is declared), or
 * leave each clip as its caller built it (`"as-built"`: a hand-built request
 * that declares nothing — a live probe measuring whether a platform reads the
 * field, which a table-bound answer would only ever send the table's guess).
 */
export type ClipFps = number | "none" | "as-built";

/**
 * What the model row declares about media. `connOptions()` fills all three
 * from the row; each is absent only in a hand-built bag (a probe, a live test,
 * a unit test), whose parts are the caller's own — there only the protocol
 * layer applies.
 */
interface MediaDeclaration {
  modelType?: ModelType;
  videoInput?: boolean;
  pdfInput?: boolean;
  /** The frame rate the row declares for a clip's `fps`; absent = none declared. */
  videoFps?: number;
}

/**
 * A model row's declarations as a request carries them: the booleans as
 * `false` rather than absent, since absent means a hand-built bag. The one
 * mapping `connOptions()`, `admittedMediaOf` and the 将发送 summary share.
 */
export function mediaDeclarationOf(
  m: { type?: ModelType; videoInput?: boolean; pdfInput?: boolean; videoFps?: number },
): MediaDeclaration {
  return { modelType: m.type, videoInput: !!m.videoInput, pdfInput: !!m.pdfInput, videoFps: m.videoFps };
}

/**
 * 这个模型能不能看图 —— 请求里能不能放 base64 图片、读图工具能不能在场、看图
 * 子代理能不能绑它，问的都是这一个问题（媒体放行里模型的那一半；configDb 再导出）。
 *
 * 两个类型都算：「多模态」是会看图的通用对话模型（qwen3.8-flash、deepseek-flash），
 * 「视觉理解」是专门看图的模型（qwen3-vl-*、qwen-vl-ocr）。两者在线上完全一样
 * （同一个 `image_url` 片段，docs/api/landscape.md §6），区别只在 app 里：视觉
 * 理解模型不当写手（`subAgentModel` 的 writer 分支）。一个有名字的判据而不是散在
 * 二十处的 `type === "multimodal"`，因为漏改一处就是一个看得见图却被当成纯文本
 * 的模型，而且什么都不报。
 */
export function canSeeImages(m: { type?: ModelType }): boolean {
  return m.type !== undefined && SEES_IMAGES.includes(m.type);
}

/**
 * Which media each protocol's adapter can spell: a picture everywhere; a clip
 * only as Chat Completions' `video_url` (Gemini's inline video and the native
 * `{video}` are unmeasured, docs/feature/video-input.md §4); a PDF as Chat's
 * `file`, Responses' `input_file`, Gemini's `inlineData` and Anthropic's
 * `document` block, never on the native route. A `Record`, so a new family
 * does not compile until it says.
 */
const SPELLED: Readonly<Record<ProtocolFamily, MediaAdmission>> = {
  openai: { image: true, video: true, pdf: true },
  responses: { image: true, video: false, pdf: true },
  gemini: { image: true, video: false, pdf: true },
  gemini_interactions: { image: true, video: false, pdf: true },
  anthropic: { image: true, video: false, pdf: true },
  dashscope: { image: true, video: false, pdf: false },
};

/** The protocol layer alone: what this wire's adapter has a spelling for. */
export function spelledMedia(wire: Wire): MediaAdmission {
  return SPELLED[familyOf(wire.standard)];
}

/**
 * The one answer: which media kinds this route × this model admits.
 *
 * `model` is the plan's capability model (id, relay upstream); its `type` is
 * taken from the declaration, so the tables' `modelTypes` rules see it.
 */
export function admittedMedia(wire: Wire, model: CapabilityModel, declared: MediaDeclaration): MediaAdmission {
  const spelled = spelledMedia(wire);
  const typed = typedModel(model, declared);
  const reads = (declaration: boolean | undefined, id: "videoInput" | "pdfInput") =>
    declaration === undefined || (declaration && hasCapability(id, wire, typed));
  return {
    image: spelled.image && (declared.modelType === undefined || canSeeImages({ type: declared.modelType })),
    video: spelled.video && reads(declared.videoInput, "videoInput"),
    pdf: spelled.pdf && reads(declared.pdfInput, "pdfInput"),
  };
}

/** The capability model with the declared type, so the tables' `modelTypes` rules see it. */
function typedModel(model: CapabilityModel, declared: MediaDeclaration): CapabilityModel {
  return declared.modelType === undefined ? model : { ...model, type: declared.modelType };
}

/**
 * The `fps` every admitted clip on this request carries — decided here, per
 * request, and written onto the clips by the projection (`admitMedia`), never
 * baked into the history: the history outlives the model, and a clip attached
 * under 智谱 (which ignores the field) must still go out at the frame rate a
 * DashScope model declares once the author switches to it, and back.
 *
 * The declared value where the route reads DashScope's knob for this model
 * (the `videoFps` cell, asked with the type and relay upstream like
 * `videoInput`), else none. A request that declares nothing is left as built.
 */
export function clipFps(wire: Wire, model: CapabilityModel, declared: MediaDeclaration, admission: MediaAdmission): ClipFps {
  if (declared.videoInput === undefined) return "as-built";
  if (!admission.video || declared.videoFps === undefined) return "none";
  return hasCapability("videoFps", wire, typedModel(model, declared)) ? declared.videoFps : "none";
}
