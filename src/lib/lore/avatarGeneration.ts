import { resolveConn, type ResolvedModelGroup } from "../ai/conn";
import { isGroupSelection, type ModelGroup } from "../ai/modelGroups";
import { runModelGroup } from "../ai/modelGroupRun";
import type { Model, Provider } from "../ai/configDb";
import { generateImage, imageConnOf, imageModelFallbackFailure, MINIMAX_IMAGE_PROMPT_LIMIT, type ImageResult } from "../ai/image";
import { imageOutputSpec, imageSelection } from "../ai/imageDialects";
import { withImageFamily } from "../ai/imageFamily";
import { effectiveImageRoute } from "../ai/imageRoute";
import { providerFor } from "../ai/routes";
import { analyzeComfyWorkflow, parseComfyWorkflow } from "../comfy/workflow";
import { distributionAllows } from "../distribution";
import { MAX_IMAGE_BYTES, readImageBytes } from "../fs/images";
import { imageRequestParams, inputImageSize, recordImageUsage } from "../image";
import { imageForModel } from "../image/normalize";
import { loadApiKey } from "../keyStore";
import {
  avatarAddress, avatarDraftChanged, clearAvatarDraft, findAvatarCandidate, readAvatarDraft, readAvatarSettings,
  subscribeToAvatarDraft, withAvatarDraftWrite, withAvatarOperation, writeAvatarSettings,
  type AvatarAddress, type AvatarBatch, type AvatarBatchRecord, type AvatarDraftSettings, type LoreAvatarDraft,
} from "./avatarDraft";
import {
  AvatarInstructionTooLong, avatarPrompt, readAvatarSources, requireAvatarEntry, selectLoreReferenceImages,
  type LoreAvatarSources, type LoreAvatarTarget,
} from "./avatarSources";
import { setEntityAvatar } from "./gallery";
import { writeLoreImageBatch } from "./loreImageBatch";

export type { AvatarBatch, AvatarCandidate, AvatarCount, AvatarDraftSettings, LoreAvatarDraft } from "./avatarDraft";
export type { LoreAvatarSources, LoreAvatarTarget } from "./avatarSources";
export { AvatarInstructionTooLong } from "./avatarSources";

export interface LoreAvatarModelSettings {
  models: readonly Model[];
  providers: readonly Provider[];
  preferredModelId?: string | null;
  modelGroups?: readonly ModelGroup[];
}

type ReferenceStatus = "supported" | "text-only" | "unknown";

export function configuredLoreImageModels(settings: LoreAvatarModelSettings, purpose: AvatarAddress["purpose"]) {
  return settings.models.flatMap(stored => {
    if (stored.type !== "image" || !stored.enabled) return [];
    const model = withImageFamily(stored);
    const provider = providerFor(model, settings.providers);
    if (!provider) return [];
    const route = effectiveImageRoute(provider.apiStandard, model.caps);
    // This proxy returns a grid and has no single-image selection route.
    if (route === "midjourney" && purpose === "avatar") return [];
    if (route === "comfyui" && !distributionAllows("comfyui")) return [];
    const workflow = route === "comfyui" ? parseComfyWorkflow(model.caps?.comfy?.workflow ?? "") : undefined;
    const comfySlots = workflow && "graph" in workflow ? analyzeComfyWorkflow(workflow.graph).loadImageNodes.length : undefined;
    // MiniMax's adapter accepts one character image. When a configured model
    // declares support without a limit, send just one until the limit is known.
    const referenceStatus: ReferenceStatus = route === "midjourney" ? "text-only"
      : comfySlots !== undefined ? (comfySlots > 0 ? "supported" : "text-only")
      : model.caps?.edit === true ? "supported"
      : model.caps?.edit === false ? "text-only" : "unknown";
    const referenceLimit = referenceStatus === "supported" ? (route === "minimax" ? 1 : comfySlots ?? model.caps?.maxRefs ?? 1) : 0;
    return [{ model, provider, route, referenceStatus, referenceLimit, comfySlots }];
  }).sort((a, b) => Number(b.model.id === settings.preferredModelId) - Number(a.model.id === settings.preferredModelId));
}

export function configuredLoreImageModel(settings: LoreAvatarModelSettings, modelId: string | null, purpose: AvatarAddress["purpose"]) {
  const models = configuredLoreImageModels(settings, purpose);
  if (modelId === null) return models[0];
  const group = configuredLoreImageGroup(settings, modelId, purpose);
  const selected = group?.candidates[0]?.model.id ?? modelId;
  return models.find(configured => configured.model.id === selected);
}

export function configuredLoreImageGroup(
  settings: LoreAvatarModelSettings,
  selection: string | null,
  purpose: AvatarAddress["purpose"],
  eligible?: (candidate: ReturnType<typeof configuredLoreImageModels>[number]) => boolean,
): ResolvedModelGroup | undefined {
  if (!isGroupSelection(selection)) return undefined;
  const models = configuredLoreImageModels(settings, purpose).filter((candidate) => eligible?.(candidate) ?? true);
  const resolved = resolveConn(models.map(({ model }) => model), [...settings.providers], selection, settings.modelGroups);
  return resolved.ok ? resolved.modelGroup : undefined;
}

export function listLoreAvatarModels(settings: LoreAvatarModelSettings) {
  return configuredLoreImageModels(settings, "avatar").map(({ model, referenceStatus, referenceLimit }) => ({
    id: model.id, name: model.name, referenceStatus, referenceLimit,
  }));
}

function avatarReferenceSelection(
  sources: LoreAvatarSources, settings: LoreAvatarModelSettings, modelId: string | null, files: readonly string[] | null,
) {
  if (!isGroupSelection(modelId)) {
    const configured = configuredLoreImageModel(settings, modelId, "avatar");
    const referenceLimit = configured?.referenceLimit ?? 0;
    return { configured, referenceLimit, references: selectLoreReferenceImages(sources.images, files, referenceLimit) };
  }

  const available = configuredLoreImageGroup(settings, modelId, "avatar", ({ comfySlots }) =>
    comfySlots === undefined || comfySlots <= sources.images.length);
  const members = available?.candidates ?? [];
  const modelsById = new Map(configuredLoreImageModels(settings, "avatar").map(candidate => [candidate.model.id, candidate]));
  const configured = modelsById.get(members[0]?.model.id ?? "");
  // Keep the default member's automatic selection, while letting an explicit
  // selection use the capacity of any member that can run for this entry.
  const referenceLimit = Math.max(0, ...members.map(({ model }) => modelsById.get(model.id)?.referenceLimit ?? 0));
  const limit = files === null ? configured?.referenceLimit ?? 0 : referenceLimit;
  return { configured, referenceLimit, references: selectLoreReferenceImages(sources.images, files, limit) };
}

export async function previewLoreAvatarSources(
  target: LoreAvatarTarget,
  modelId: string | null,
  settings: LoreAvatarModelSettings,
  facetFiles?: readonly string[] | null,
) {
  const sources = await readAvatarSources(avatarAddress(target), facetFiles ?? undefined);
  const { configured, referenceLimit, references } = avatarReferenceSelection(sources, settings, modelId, null);
  return {
    sources, references, referenceLimit,
    referenceStatus: referenceLimit > 0 ? "supported" as const : configured?.referenceStatus ?? "unconfigured" as const,
  };
}

export function subscribeLoreAvatarDraft(target: LoreAvatarTarget, listener: () => void): () => void {
  return subscribeToAvatarDraft(avatarAddress(target), listener);
}

export async function readLoreAvatarDraft(target: LoreAvatarTarget): Promise<LoreAvatarDraft> {
  const address = avatarAddress(target);
  return withAvatarDraftWrite(address, () => readAvatarDraft(address));
}

function settingsWithPatch(current: AvatarDraftSettings, patch: Partial<AvatarDraftSettings>): AvatarDraftSettings {
  const next = { ...current, ...patch };
  if (!Number.isInteger(next.count) || next.count < 1 || next.count > 4) {
    throw new Error("Choose between one and four avatar images");
  }
  return next;
}

export async function updateLoreAvatarDraft(target: LoreAvatarTarget, patch: Partial<AvatarDraftSettings>): Promise<AvatarDraftSettings> {
  const address = avatarAddress(target);
  const saved = await withAvatarDraftWrite(address, async () => {
    const current = await readAvatarSettings(address);
    const next = settingsWithPatch(current, patch);
    if (patch.selectedId != null && !await findAvatarCandidate(address, patch.selectedId)) {
      // Another window may have applied and cleared the draft after this
      // click. Keep other edits and resolve to the current valid selection.
      next.selectedId = patch.selectedId === current.selectedId ? null : current.selectedId;
    }
    const changed = next.modelId !== current.modelId || next.instruction !== current.instruction
      || next.count !== current.count || next.selectedId !== current.selectedId
      || JSON.stringify(next.referenceFiles) !== JSON.stringify(current.referenceFiles)
      || JSON.stringify(next.facetFiles) !== JSON.stringify(current.facetFiles);
    if (changed) await writeAvatarSettings(address, next);
    return next;
  });
  avatarDraftChanged(address);
  return saved;
}

export async function generateLoreAvatarBatch(
  target: LoreAvatarTarget,
  settings: LoreAvatarModelSettings,
  input: Partial<Pick<AvatarDraftSettings, "modelId" | "count" | "instruction" | "facetFiles">> = {},
): Promise<AvatarBatch> {
  const address = avatarAddress(target);
  return withAvatarOperation(address, async () => {
    const draft = await withAvatarDraftWrite(address, async () => {
      const next = settingsWithPatch(await readAvatarSettings(address), input);
      await writeAvatarSettings(address, next);
      return next;
    });
    avatarDraftChanged(address);

    const sources = await readAvatarSources(address, draft.facetFiles ?? undefined);
    const { configured, references } = avatarReferenceSelection(sources, settings, draft.modelId, draft.referenceFiles);
    if (!configured) throw new Error("No configured avatar image model was selected");
    const grouped = isGroupSelection(draft.modelId);
    const group = configuredLoreImageGroup(settings, draft.modelId, "avatar", candidate =>
      candidate.referenceLimit >= references.length && (candidate.comfySlots === undefined || candidate.comfySlots === references.length),
    );
    if (grouped && !group) throw new Error("No member of the selected model group supports this reference selection");
    // Unfilled graph slots would load the workflow's saved source images.
    if (!grouped && configured.comfySlots !== undefined && configured.comfySlots !== references.length) {
      throw new Error(`This workflow requires ${configured.comfySlots} local reference image(s), but ${references.length} were selected`);
    }
    const { model, provider } = group?.candidates[0] ?? configured;
    const route = effectiveImageRoute(provider.apiStandard, model.caps);
    const singlePrompt = grouped ? undefined
      : avatarPrompt(sources, draft.instruction, route === "minimax" ? MINIMAX_IMAGE_PROMPT_LIMIT : undefined);
    const images: string[] = [];
    const referenceFiles: string[] = [];
    for (const reference of references) {
      const image = await imageForModel(reference.path, address.projectPath);
      if (image.bytes.length > MAX_IMAGE_BYTES) throw new Error("An avatar reference image exceeds the upload limit");
      images.push(image.dataUrl);
      referenceFiles.push(reference.file);
    }
    const record: AvatarBatchRecord = {
      id: crypto.randomUUID(), startedAt: Date.now(), modelId: model.id, instruction: draft.instruction,
      requested: draft.count, referenceFiles, status: "running",
    };
    const cursor = { index: 0 };
    let produced = false;
    const keyCache = new Map<string, string>();
    async function request(candidate: { model: Model; provider: Provider }, count: number): Promise<ImageResult> {
      const { model, provider } = candidate;
      const apiKey = keyCache.get(provider.id) ?? (await loadApiKey(provider.id)) ?? "";
      keyCache.set(provider.id, apiKey);
      const conn = imageConnOf(model, provider, apiKey);
      const route = effectiveImageRoute(provider.apiStandard, model.caps);
      if (route === "ark" && conn.options) {
        conn.options = { ...conn.options, seedreamMode: "single", webSearch: false };
      }
      const output = imageOutputSpec(model.caps);
      const defaults = imageSelection(model.caps, {});
      const selection = defaults.sizingMode === "ratio" && output.aspects.includes("1:1")
        ? { ...defaults, aspect: "1:1" } : defaults;
      const params = imageRequestParams(model.caps, selection, images.length
        ? { edit: true, inputSize: inputImageSize(images[0]) } : undefined);
      const candidatePrompt = singlePrompt
        ?? avatarPrompt(sources, draft.instruction, route === "minimax" ? MINIMAX_IMAGE_PROMPT_LIMIT : undefined);
      const result = await generateImage(conn, {
        prompt: candidatePrompt, n: count, ...params,
        ...(images.length ? { images, referenceOnly: true } : {}),
        onSettled: (result) => recordImageUsage(address.projectPath, model, "image-gen",
          result.images.length, result.usage, result.evidence?.spec, referenceFiles.length, result.requestId, result.evidence),
      });
      record.modelId = model.id;
      produced = true;
      return result;
    }
    const single = route === "chat" || route === "responses" || route === "gemini" || route === "ark" || route === "comfyui";
    await writeLoreImageBatch(address, record, {
      perRequest: group || single ? 1 : record.requested,
      stopOnRequestError: Boolean(group),
      request: (n) => group ? runModelGroup(group, (candidate, _index, markDelivered) => {
        if (produced) markDelivered();
        return request(candidate, n);
      }, {
        cursor, shouldRetry: (error) => error instanceof AvatarInstructionTooLong || imageModelFallbackFailure(error, images.length > 0),
      }) : request({ model, provider }, n),
    });
    const snapshot = await withAvatarDraftWrite(address, () => readAvatarDraft(address));
    return snapshot.batches.find(batch => batch.id === record.id)!;
  });
}

export async function applyLoreAvatarCandidate(target: LoreAvatarTarget, candidateId?: string): Promise<void> {
  const address = avatarAddress(target);
  await withAvatarOperation(address, () => withAvatarDraftWrite(address, async () => {
    const selectedId = candidateId ?? (await readAvatarSettings(address)).selectedId;
    const candidate = await findAvatarCandidate(address, selectedId);
    if (!candidate) throw new Error("The selected avatar candidate no longer exists");
    await requireAvatarEntry(address);
    const { bytes, ext } = await readImageBytes(candidate.path, address.projectPath);
    await setEntityAvatar(address.entryDir, bytes, ext);
    await clearAvatarDraft(address);
  }));
}
