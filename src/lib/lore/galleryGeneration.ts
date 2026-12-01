import { resolveVisionConn } from "../agent/subagentModel";
import { canAutoSelectAsChat, imageCostFor, type ImageCaps } from "../ai/configDb";
import { connOptions, resolveConn } from "../ai/conn";
import { generateImage, imageConnOf, imageModelFallbackFailure, isEditUnsupportedError, MINIMAX_IMAGE_PROMPT_LIMIT, type ImageResult } from "../ai/image";
import { runModelGroup } from "../ai/modelGroupRun";
import { isGroupSelection } from "../ai/modelGroups";
import { imageOutputSpec, imageSelection, type ImageParamSelection } from "../ai/imageDialects";
import { isComfyUiEnabled } from "../comfy/flag";
import { statPath } from "../fs/fileio";
import { MAX_IMAGE_BYTES, readImageBytes } from "../fs/images";
import { generateImagePrompt, imageRequestParams, imageSelectedSpec, inputImageSize, settleImageResult, specToPrompt } from "../image";
import { buildImageChecklist, reviewImageAgainstChecklist, runCalibration } from "../image/calibrate";
import { imageForModel } from "../image/normalize";
import { recordGeneration } from "../image/session";
import { loadApiKey } from "../keyStore";
import {
  avatarAddress, avatarDraftChanged, findAvatarCandidate, readAvatarBatch, readAvatarDraft, readGallerySettings,
  subscribeToAvatarDraft, withAvatarDraftWrite, withAvatarOperation, withLoreImageDestination, writeAvatarBatch, writeAvatarSettings,
  type AvatarAddress, type AvatarBatch, type AvatarBatchRecord, type AvatarCandidate, type AvatarCount, type AvatarDraftSettings,
} from "./avatarDraft";
import { configuredLoreImageModel, configuredLoreImageModels, configuredLoreImageGroup, type LoreAvatarModelSettings } from "./avatarGeneration";
import { readAvatarSources, requireAvatarEntry, withoutResourceUrls, AvatarInstructionTooLong, type LoreAvatarSources, type LoreAvatarTarget } from "./avatarSources";
import { addGeneratedLoreImage, AVATAR_EXTS, fillGeneratedLoreDescription, readGeneratedGallery, writeEntityAvatar } from "./gallery";
import { writeLoreImageBatch } from "./loreImageBatch";
import { describeLoreImage } from "./vision";

export interface GalleryDraftSettings extends AvatarDraftSettings {
  facetFiles: string[];
  /** Null follows the current model's default reference selection. */
  referenceFiles: string[] | null;
  promptModelId: string | null;
  prompt: string;
  style: string;
  negative: string;
  note: string;
  output: ImageParamSelection;
  edits: Record<string, string>;
  descriptions: Record<string, string>;
}

type SourceSelection = Pick<GalleryDraftSettings, "facetFiles" | "referenceFiles">;
type Edit = { candidateId: string; instruction: string };
type Review = { passCount: number; total: number; failed: string[] };
interface GalleryBatchMetadata {
  origin?: Edit & { degraded: boolean };
  note?: string;
  review?: Review;
  prompt: string;
  rootPrompt: string;
  editChain: string[];
  modelName: string;
  size?: string;
  aspect?: string;
  costUsd: number;
  outputCount: number;
}

type GalleryBatchRecord = AvatarBatchRecord & Partial<GalleryBatchMetadata>;
interface GalleryCandidate extends AvatarCandidate {
  savedFile?: string;
}
export interface GalleryBatch extends AvatarBatch, Partial<GalleryBatchMetadata> {
  candidates: GalleryCandidate[];
}
interface LoreGalleryDraft {
  settings: GalleryDraftSettings;
  batches: GalleryBatch[];
  busy: boolean;
}

function defaultGallerySettings(): GalleryDraftSettings {
  return {
    modelId: null, count: 1, instruction: "", selectedId: null, facetFiles: [], referenceFiles: null,
    promptModelId: null, prompt: "", style: "", negative: "", note: "", output: {}, edits: {}, descriptions: {},
  };
}

function galleryAddress(target: LoreAvatarTarget) {
  return avatarAddress(target, "gallery");
}

function savedName(candidateId: string): string {
  return `ai-${candidateId.replace("/", "-")}`;
}

type ConfiguredModel = NonNullable<ReturnType<typeof configuredLoreImageModel>>;

function layerMode(model: ConfiguredModel): boolean {
  return model.route === "ark" && model.model.caps?.options?.seedreamMode === "layers";
}

function canEdit(configured: ConfiguredModel): boolean {
  return configured.route !== "midjourney" && configured.route !== "minimax"
    && configured.model.caps?.edit !== false && configured.comfySlots !== 0;
}

function maxCount(model: ConfiguredModel): AvatarCount {
  return model.route === "midjourney" || layerMode(model) ? 1 : 4;
}

export function galleryOutputSelection(caps: ImageCaps | undefined, selection: ImageParamSelection): ImageParamSelection {
  const output = imageSelection(caps, selection);
  if (output.sizingMode === "ratio" && output.aspect === undefined && imageOutputSpec(caps).aspects.includes("3:4")) {
    return { ...output, aspect: "3:4" };
  }
  return output;
}

export function listLoreGalleryModels(settings: LoreAvatarModelSettings) {
  return configuredLoreImageModels(settings, "gallery").map(configured => ({
    id: configured.model.id, name: configured.model.name, referenceStatus: configured.referenceStatus,
    referenceLimit: layerMode(configured) ? 1 : configured.referenceLimit,
    model: configured.model, route: configured.route, canEdit: canEdit(configured), maxCount: maxCount(configured),
  }));
}

function selectedReferences(sources: LoreAvatarSources, configured: ConfiguredModel | undefined, files: string[] | null) {
  if (!configured) return [];
  const limit = layerMode(configured) ? 1 : configured.referenceLimit;
  return sources.images.filter(image => !files || files.includes(image.file)).slice(0, limit);
}

export async function previewLoreGallerySources(
  target: LoreAvatarTarget, modelId: string | null, settings: LoreAvatarModelSettings, selection: SourceSelection,
) {
  const sources = await readAvatarSources(galleryAddress(target), selection.facetFiles);
  const configured = configuredLoreImageModel(settings, modelId, "gallery");
  return {
    sources,
    references: selectedReferences(sources, configured, selection.referenceFiles),
    referenceStatus: configured?.referenceStatus ?? "unconfigured" as const,
  };
}

export function subscribeLoreGalleryDraft(target: LoreAvatarTarget, listener: () => void): () => void {
  return subscribeToAvatarDraft(galleryAddress(target), listener);
}

async function readDraft(address: AvatarAddress): Promise<LoreGalleryDraft> {
  const draft = await readAvatarDraft(address);
  const settings = { ...defaultGallerySettings(), ...draft.settings };
  const listed = draft.batches.some(batch => batch.candidates.length > 0)
    ? new Set((await readGeneratedGallery(address.entryDir, address.projectPath)).map(image => image.file))
    : new Set<string>();
  const batches: GalleryBatch[] = await Promise.all(draft.batches.map(async batch => ({
    ...batch,
    candidates: await Promise.all(batch.candidates.map(async candidate => {
      const file = savedName(candidate.id);
      const info = listed.has(file) ? await statPath(`${address.entryDir}/${file}`, address.projectPath) : null;
      return info && !info.isDir ? { ...candidate, savedFile: file } : candidate;
    })),
  })));
  return { ...draft, settings, batches };
}

export async function readLoreGalleryDraft(target: LoreAvatarTarget): Promise<LoreGalleryDraft> {
  const address = galleryAddress(target);
  return withAvatarDraftWrite(address, () => readDraft(address));
}

async function patchSettings(address: AvatarAddress, patch: Partial<GalleryDraftSettings>) {
  const current = await readGallerySettings(address, defaultGallerySettings());
  const next = {
    ...current,
    ...patch,
    edits: { ...current.edits, ...patch.edits },
    descriptions: { ...current.descriptions, ...patch.descriptions },
  };
  if (!Number.isInteger(next.count) || next.count < 1 || next.count > 4) {
    throw new Error("Choose between one and four gallery images");
  }
  if (patch.selectedId != null && !await findAvatarCandidate(address, patch.selectedId)) {
    next.selectedId = patch.selectedId === current.selectedId ? null : current.selectedId;
  }
  if (JSON.stringify(next) !== JSON.stringify(current)) await writeAvatarSettings(address, next);
  return next;
}

export async function updateLoreGalleryDraft(target: LoreAvatarTarget, patch: Partial<GalleryDraftSettings>): Promise<GalleryDraftSettings> {
  const address = galleryAddress(target);
  const settings = await withAvatarDraftWrite(address, () => patchSettings(address, patch));
  avatarDraftChanged(address);
  return settings;
}

function sourceText(sources: LoreAvatarSources): string {
  return withoutResourceUrls(sources.texts.map(source => `${source.title}\n${source.text}`).join("\n\n"));
}

function sourceDescriptions(sources: LoreAvatarSources): string[] {
  return sources.images.map(image => withoutResourceUrls(image.description).trim()).filter(Boolean);
}

interface PromptArgs {
  promptModelId: string;
  instruction: string;
  facetFiles: string[];
  language: string;
  subjectKind?: string;
  signal?: AbortSignal;
}

async function promptConnection(settings: LoreAvatarModelSettings, id: string) {
  const resolved = resolveConn([...settings.models], [...settings.providers], id || null, settings.modelGroups, canAutoSelectAsChat);
  if (!resolved.ok) throw new Error(resolved.error);
  const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
  return connOptions({ ...resolved, apiKey });
}

export async function draftLoreGalleryPrompt(target: LoreAvatarTarget, settings: LoreAvatarModelSettings, input: PromptArgs) {
  const sources = await readAvatarSources(galleryAddress(target), input.facetFiles);
  return generateImagePrompt({
    ...await promptConnection(settings, input.promptModelId),
    subject: sources.name,
    subjectKind: input.subjectKind,
    material: sourceText(sources),
    references: sourceDescriptions(sources),
    instruction: withoutResourceUrls(input.instruction),
    promptLanguage: input.language.startsWith("zh") ? "zh" : "en",
    language: input.language,
    signal: input.signal,
  });
}

function galleryPrompt(sources: LoreAvatarSources, draft: GalleryDraftSettings, configured: ConfiguredModel, selection: ImageParamSelection, applyProviderLimit = true): string {
  const style = withoutResourceUrls(draft.style).trim();
  const negative = withoutResourceUrls(draft.negative).trim();
  const format = (prompt: string) => configured.route === "comfyui" ? [prompt, style].filter(Boolean).join("\n")
    : specToPrompt({ prompt, style, negative, aspect: selection.aspect ?? "", note: "" });
  const limit = applyProviderLimit && configured.route === "minimax" ? MINIMAX_IMAGE_PROMPT_LIMIT : Infinity;
  const authored = withoutResourceUrls(draft.prompt).trim();
  if (authored) {
    const prompt = format(authored);
    if (prompt.length > limit) throw new AvatarInstructionTooLong();
    return prompt;
  }
  const header = `Create an illustration of ${withoutResourceUrls(sources.name)}. Use the following reference material to depict relevant visual details.`;
  const direction = withoutResourceUrls(draft.instruction).trim();
  const closing = direction ? `\n\nAuthor's visual direction:\n${direction}` : "";
  const remaining = limit - format(header + closing).length;
  if (remaining < 0) throw new AvatarInstructionTooLong();
  const context = ["", sourceText(sources), ...sourceDescriptions(sources)].join("\n\n");
  return format(header + context.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + closing);
}

interface GalleryRun {
  draft: GalleryDraftSettings;
  edit?: Edit;
  revisedPrompt?: string;
  signal?: AbortSignal;
}

async function runGalleryBatch(
  address: AvatarAddress, settings: LoreAvatarModelSettings, { draft, edit, revisedPrompt, signal }: GalleryRun,
): Promise<GalleryBatch> {
  const grouped = isGroupSelection(draft.modelId);
  const primary = configuredLoreImageModel(settings, draft.modelId, "gallery");
  const configuredModels = configuredLoreImageModels(settings, "gallery");
  const groupEdit = edit && primary && !canEdit(primary)
    ? configuredLoreImageGroup(settings, draft.modelId, "gallery", canEdit)?.candidates[0]?.model.id : undefined;
  const configured = configuredModels.find(({ model }) => model.id === groupEdit) ?? primary;
  if (!configured) throw new Error("No configured gallery image model was selected");
  if (edit && grouped && !canEdit(configured)) {
    throw new Error("No member of the selected model group supports editing this image");
  }
  const { model, route } = configured;
  const source = edit ? await findAvatarCandidate(address, edit.candidateId) : undefined;
  const parent = source ? await readAvatarBatch<GalleryBatchRecord>(address, source.id.split("/")[0]) : undefined;
  const instruction = edit ? withoutResourceUrls(edit.instruction).trim() : "";
  if (edit && (!source || !parent || !instruction)) throw new Error("The selected image or edit instruction is missing");
  const sources = edit ? undefined : await readAvatarSources(address, draft.facetFiles);
  const output = galleryOutputSelection(model.caps, draft.output);
  const originalPrompt = revisedPrompt ?? (sources && !grouped ? galleryPrompt(sources, draft, configured, output) : "");
  const rootPrompt = parent?.rootPrompt ?? parent?.prompt ?? originalPrompt;
  const editChain = [...parent?.editChain ?? [], ...(edit ? [instruction] : [])];
  const accumulated = [rootPrompt, ...editChain].join("\n\n");
  const references = sources ? selectedReferences(sources, configured, draft.referenceFiles) : [];
  const editing = Boolean(source && canEdit(configured));
  const paths = editing && source ? [source.path] : references.map(image => image.path);
  const images = await Promise.all(paths.map(async path => {
    const image = await imageForModel(path, address.projectPath);
    if (image.bytes.length > MAX_IMAGE_BYTES) throw new Error("A gallery reference image exceeds the upload limit");
    return image.dataUrl;
  }));
  if (layerMode(configured) && images.length !== 1) {
    throw new Error("Select exactly one reference image for Seedream layer decomposition");
  }
  const group = configuredLoreImageGroup(settings, draft.modelId, "gallery", (candidate) =>
    layerMode(candidate) === layerMode(configured)
    && (!editing || canEdit(candidate))
    && (editing || candidate.referenceLimit >= images.length)
    && (candidate.comfySlots === undefined || candidate.comfySlots === images.length),
  );
  if (grouped && !group) throw new Error("No member of the selected model group supports this image request");
  const keys = new Map<string, string>();
  const requested = edit || revisedPrompt !== undefined ? 1 : Math.min(draft.count, maxCount(configured)) as AvatarCount;
  const prompt = edit ? editing && route !== "comfyui" ? instruction : accumulated : originalPrompt;
  const record: GalleryBatchRecord = {
    id: crypto.randomUUID(), startedAt: Date.now(), modelId: model.id, instruction: edit ? instruction : draft.instruction,
    requested, referenceFiles: references.map(image => image.file), status: "running",
    ...(edit ? { origin: { candidateId: edit.candidateId, instruction, degraded: !editing } } : {}),
    note: edit ? parent?.note : draft.note,
    prompt, rootPrompt, editChain, modelName: model.modelId, aspect: output.aspect,
  };
  const single = route === "chat" || route === "responses" || route === "gemini" || route === "midjourney"
    || route === "ark" && model.caps?.options?.seedreamMode !== "group";
  const request = async (candidate: ConfiguredModel, count: number, allowRegeneration: boolean) => {
    const { model, provider, route } = candidate;
    const output = galleryOutputSelection(model.caps, draft.output);
    const apiKey = keys.get(provider.id) ?? (await loadApiKey(provider.id)) ?? "";
    keys.set(provider.id, apiKey);
    const send = async (text: string, attachments: string[], trueEdit: boolean) => {
      if (route === "minimax" && text.length > MINIMAX_IMAGE_PROMPT_LIMIT) throw new AvatarInstructionTooLong();
      const params = imageRequestParams(model.caps, output, attachments.length
        ? { edit: true, inputSize: inputImageSize(attachments[0]) } : undefined);
      const settle = async (result: ImageResult) => {
        const evidence = result.evidence?.spec ?? imageSelectedSpec(model.caps, output);
        if (result.images.length) {
          record.modelId = model.id;
          record.modelName = model.modelId;
          record.prompt = text;
          record.aspect = output.aspect;
          record.size = typeof evidence.size === "string" ? evidence.size : params.size ?? params.imageSize;
        }
        await settleImageResult(address.projectPath, model, trueEdit ? "image-edit" : "image-gen", attachments.length, result);
        record.outputCount = (record.outputCount ?? 0) + result.images.length;
        record.costUsd = (record.costUsd ?? 0) + (result.evidence?.reportedCost
          ?? imageCostFor(model, result.evidence?.generatedImages ?? result.images.length, result.usage, evidence, attachments.length));
      };
      return generateImage(imageConnOf(model, provider, apiKey), {
        prompt: text, n: count, ...params, signal,
        ...(attachments.length ? { images: attachments, ...(!trueEdit ? { referenceOnly: true } : {}) } : {}),
        ...(route === "comfyui" && draft.negative.trim() ? { negative: withoutResourceUrls(draft.negative).trim() } : {}),
        onSettled: settle,
      });
    };
    const candidatePrompt = edit ? editing && route !== "comfyui" ? instruction : accumulated
      : revisedPrompt ?? (sources ? galleryPrompt(sources, draft, candidate, output) : "");
    try {
      const result = await send(candidatePrompt, images, editing);
      if (!edit) record.rootPrompt = candidatePrompt;
      return result;
    } catch (error) {
      if (!allowRegeneration || !editing || !record.origin || layerMode(candidate) || !isEditUnsupportedError(error) || signal?.aborted) throw error;
      record.origin.degraded = true;
      return send(accumulated, [], false);
    }
  };
  const cursor = { index: 0 };
  await writeLoreImageBatch(address, record, {
    perRequest: group || single ? 1 : requested,
    allOutputs: layerMode(configured),
    stopOnRequestError: Boolean(group),
    signal,
    request: (count) => group ? runModelGroup(group, (candidate, _index, markDelivered) => {
      if (record.outputCount) markDelivered();
      const configured = configuredModels.find(({ model }) => model.id === candidate.model.id)!;
      return request(configured, count, false);
    }, {
      cursor, signal,
      shouldRetry: (error) => error instanceof AvatarInstructionTooLong || imageModelFallbackFailure(error, images.length > 0),
    }) : request(configured, count, true),
  });
  const batch = (await withAvatarDraftWrite(address, () => readDraft(address))).batches.find(batch => batch.id === record.id);
  if (!batch) throw new Error("The gallery batch could not be restored");
  return batch;
}

export async function generateLoreGalleryBatch(
  target: LoreAvatarTarget, settings: LoreAvatarModelSettings, patch: Partial<GalleryDraftSettings> = {}, edit?: Edit,
): Promise<GalleryBatch> {
  const address = galleryAddress(target);
  return withAvatarOperation(address, async () => {
    const draft = await updateLoreGalleryDraft(target, patch);
    return runGalleryBatch(address, settings, { draft, edit });
  });
}

type VisionInputs = {
  activeModelId: string | null;
  subAgents: Parameters<typeof resolveVisionConn>[3];
  language: string;
};

function galleryVision(settings: LoreAvatarModelSettings, input: VisionInputs) {
  return resolveVisionConn([...settings.models], [...settings.providers], input.activeModelId, input.subAgents, loadApiKey, settings.modelGroups);
}

interface CalibrationInputs extends VisionInputs {
  promptModelId: string;
  subjectKind?: string;
  maxRounds: number;
  signal?: AbortSignal;
}

export async function calibrateLoreGallery(target: LoreAvatarTarget, settings: LoreAvatarModelSettings, input: CalibrationInputs): Promise<void> {
  if (!isComfyUiEnabled()) return;
  const address = galleryAddress(target);
  await withAvatarOperation(address, async () => {
    const maxRounds = Math.min(5, Math.max(1, Math.trunc(input.maxRounds) || 1));
    const draft = await withAvatarDraftWrite(address, () => readGallerySettings(address, defaultGallerySettings()));
    const configured = configuredLoreImageModel(settings, draft.modelId, "gallery");
    if (!configured) throw new Error("No configured gallery image model was selected");
    const sources = await readAvatarSources(address, draft.facetFiles);
    const vision = await galleryVision(settings, input);
    if ("error" in vision) throw new Error(vision.error);
    const checklist = await buildImageChecklist({
      ...await promptConnection(settings, input.promptModelId),
      subject: sources.name, subjectKind: input.subjectKind, material: sourceText(sources),
      language: input.language, signal: input.signal,
    });
    const completed: GalleryBatch[] = [];
    const run = await runCalibration({
      basePrompt: galleryPrompt(sources, draft, configured, galleryOutputSelection(configured.model.caps, draft.output), !isGroupSelection(draft.modelId)),
      maxRounds,
      signal: input.signal,
      generate: async (prompt) => {
        const batch = await runGalleryBatch(address, settings, { draft, revisedPrompt: prompt, signal: input.signal });
        completed.push(batch);
        return batch.candidates[0]?.path ?? null;
      },
      review: async (path, prompt) => {
        const { dataUrl } = await imageForModel(path, address.projectPath);
        const verdict = await reviewImageAgainstChecklist({
          ...connOptions(vision), dataUrl, checklist, prompt, language: input.language, signal: input.signal,
        });
        const batch = completed[completed.length - 1];
        const failed = verdict.results.filter(result => !result.pass).map(result => result.criterion);
        const persisted = await readAvatarBatch<GalleryBatchRecord>(address, batch.id);
        if (persisted) {
          persisted.review = { total: verdict.results.length, passCount: verdict.results.length - failed.length, failed };
          await writeAvatarBatch(address, persisted);
          avatarDraftChanged(address);
        }
        return verdict;
      },
    });
    const best = run.rounds[run.bestIndex];
    const candidate = best && completed[best.round]?.candidates[0];
    if (candidate && !input.signal?.aborted) await updateLoreGalleryDraft(target, { selectedId: candidate.id });
  });
}

interface ApplyGalleryInput extends VisionInputs {
  asAvatar: boolean;
  description?: string;
  models: LoreAvatarModelSettings["models"];
  providers: LoreAvatarModelSettings["providers"];
  modelGroups?: LoreAvatarModelSettings["modelGroups"];
  onDescriptionSaved?: () => void;
}

async function autoDescribe(address: AvatarAddress, input: ApplyGalleryInput, file: string, initial: string) {
  try {
    const vision = await galleryVision(input, input);
    if ("error" in vision) return;
    const [sources, image] = await Promise.all([
      readAvatarSources(address, []),
      imageForModel(`${address.entryDir}/${file}`, address.projectPath),
    ]);
    const desc = await describeLoreImage({
      ...connOptions(vision), dataUrl: image.dataUrl, entityName: sources.name, entitySummary: sources.summary, language: input.language,
    });
    const updated = await withLoreImageDestination(address,
      () => fillGeneratedLoreDescription(address.entryDir, address.projectPath, file, initial, desc));
    if (updated) input.onDescriptionSaved?.();
  } catch (error) {
    console.warn("[lore gallery] automatic description failed", error);
  }
}

export async function applyLoreGalleryCandidate(
  target: LoreAvatarTarget, candidateId: string, input: ApplyGalleryInput,
): Promise<{ file: string; avatarChanged: boolean }> {
  const address = galleryAddress(target);
  return withAvatarOperation(address, async () => {
    await requireAvatarEntry(address);
    const candidate = await findAvatarCandidate(address, candidateId);
    if (!candidate) throw new Error("The selected gallery candidate no longer exists");
    const { bytes, ext } = await readImageBytes(candidate.path, address.projectPath);
    if (input.asAvatar && !AVATAR_EXTS.some(allowed => allowed === ext)) throw new Error("This image format cannot be used as an avatar");
    const file = savedName(candidate.id);
    const record = await readAvatarBatch<GalleryBatchRecord>(address, candidate.id.split("/")[0]);
    const draft = await withAvatarDraftWrite(address, () => readGallerySettings(address, defaultGallerySettings()));
    const desc = (input.description ?? draft.descriptions[candidateId])?.trim() ?? "";
    const initial = desc || record?.note?.trim() || "";
    return withLoreImageDestination(address, async () => {
      const inserted = await addGeneratedLoreImage(address.entryDir, address.projectPath, file, bytes, initial);
      await recordGeneration(address.projectPath, {
        path: `${address.entryDir}/${file}`,
        prompt: record?.rootPrompt ?? record?.prompt ?? "",
        edits: record?.editChain ?? [],
        model: record?.modelName ?? record?.modelId ?? "",
        size: record?.size, aspect: record?.aspect, degraded: record?.origin?.degraded || undefined,
        createdAt: Date.now(), costUsd: (record?.costUsd ?? 0) / Math.max(1, record?.outputCount ?? record?.requested ?? 1),
      }, { oncePerPath: true });
      if (inserted) {
        if (!desc) void autoDescribe(address, input, file, initial);
        avatarDraftChanged(address);
      }
      if (input.asAvatar) await writeEntityAvatar(address.entryDir, bytes, ext);
      return { file, avatarChanged: input.asAvatar };
    });
  });
}
