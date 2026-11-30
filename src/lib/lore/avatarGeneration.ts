import type { Model, Provider } from "../ai/configDb";
import { generateImage, imageConnOf, MINIMAX_IMAGE_PROMPT_LIMIT, type ImageResult } from "../ai/image";
import { imageOutputSpec, imageSelection } from "../ai/imageDialects";
import { withImageFamily } from "../ai/imageFamily";
import { effectiveImageRoute } from "../ai/imageRoute";
import { providerFor } from "../ai/routes";
import { analyzeComfyWorkflow, parseComfyWorkflow } from "../comfy/workflow";
import { distributionAllows } from "../distribution";
import { dataUrlToBytes, MAX_IMAGE_BYTES, readImageBytes } from "../fs/images";
import { imageRequestParams, inputImageSize, recordImageUsage } from "../image";
import { imageForModel } from "../image/normalize";
import { loadApiKey } from "../keyStore";
import {
  avatarAddress, avatarDraftChanged, clearAvatarDraft, findAvatarCandidate, readAvatarDraft, readAvatarSettings, setAvatarBatchRunning,
  subscribeToAvatarDraft, withAvatarDraftWrite, withAvatarOperation, writeAvatarBatch, writeAvatarCandidate, writeAvatarSettings,
  type AvatarBatch, type AvatarBatchRecord, type AvatarDraftSettings, type LoreAvatarDraft,
} from "./avatarDraft";
import { avatarPrompt, readAvatarSources, requireAvatarEntry, type LoreAvatarTarget } from "./avatarSources";
import { AVATAR_EXTS, setEntityAvatar } from "./gallery";

export type { AvatarBatch, AvatarCandidate, AvatarCount, AvatarDraftSettings, LoreAvatarDraft } from "./avatarDraft";
export type { LoreAvatarSources, LoreAvatarTarget } from "./avatarSources";
export { AvatarInstructionTooLong } from "./avatarSources";

interface LoreAvatarModelSettings {
  models: readonly Model[];
  providers: readonly Provider[];
  preferredModelId?: string | null;
}

type ReferenceStatus = "supported" | "text-only" | "unknown";

function configuredModels(settings: LoreAvatarModelSettings) {
  return settings.models.flatMap(stored => {
    if (stored.type !== "image" || !stored.enabled) return [];
    const model = withImageFamily(stored);
    const provider = providerFor(model, settings.providers);
    if (!provider) return [];
    const route = effectiveImageRoute(provider.apiStandard, model.caps);
    // This proxy returns a grid and has no single-image selection route.
    if (route === "midjourney") return [];
    if (route === "comfyui" && !distributionAllows("comfyui")) return [];
    const workflow = route === "comfyui" ? parseComfyWorkflow(model.caps?.comfy?.workflow ?? "") : undefined;
    const comfySlots = workflow && "graph" in workflow ? analyzeComfyWorkflow(workflow.graph).loadImageNodes.length : undefined;
    // MiniMax's adapter accepts one character image. When a configured model
    // declares support without a limit, send just one until the limit is known.
    const referenceStatus: ReferenceStatus = comfySlots !== undefined ? (comfySlots > 0 ? "supported" : "text-only")
      : model.caps?.edit === true ? "supported"
      : model.caps?.edit === false ? "text-only" : "unknown";
    const referenceLimit = referenceStatus === "supported" ? (route === "minimax" ? 1 : comfySlots ?? model.caps?.maxRefs ?? 1) : 0;
    return [{ model, provider, route, referenceStatus, referenceLimit, comfySlots }];
  }).sort((a, b) => Number(b.model.id === settings.preferredModelId) - Number(a.model.id === settings.preferredModelId));
}

function avatarModel(settings: LoreAvatarModelSettings, modelId: string | null) {
  const models = configuredModels(settings);
  return modelId === null ? models[0] : models.find(configured => configured.model.id === modelId);
}

export function listLoreAvatarModels(settings: LoreAvatarModelSettings) {
  return configuredModels(settings).map(({ model, referenceStatus, referenceLimit }) => ({
    id: model.id, name: model.name, referenceStatus, referenceLimit,
  }));
}

export async function previewLoreAvatarSources(target: LoreAvatarTarget, modelId: string | null, settings: LoreAvatarModelSettings) {
  const sources = await readAvatarSources(avatarAddress(target));
  const configured = avatarModel(settings, modelId);
  return {
    sources,
    references: sources.images.slice(0, configured?.referenceLimit ?? 0),
    referenceStatus: configured?.referenceStatus ?? "unconfigured" as const,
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
      || next.count !== current.count || next.selectedId !== current.selectedId;
    if (changed) await writeAvatarSettings(address, next);
    return next;
  });
  avatarDraftChanged(address);
  return saved;
}

export async function generateLoreAvatarBatch(
  target: LoreAvatarTarget,
  settings: LoreAvatarModelSettings,
  input: Partial<Pick<AvatarDraftSettings, "modelId" | "count" | "instruction">> = {},
): Promise<AvatarBatch> {
  const address = avatarAddress(target);
  return withAvatarOperation(address, async () => {
    const draft = await withAvatarDraftWrite(address, async () => {
      const next = settingsWithPatch(await readAvatarSettings(address), input);
      await writeAvatarSettings(address, next);
      return next;
    });
    avatarDraftChanged(address);

    const configured = avatarModel(settings, draft.modelId);
    if (!configured) throw new Error("No configured avatar image model was selected");
    const { model, provider, route, referenceLimit, comfySlots } = configured;
    const sources = await readAvatarSources(address);
    const prompt = avatarPrompt(sources, draft.instruction, route === "minimax" ? MINIMAX_IMAGE_PROMPT_LIMIT : undefined);
    const images: string[] = [];
    const referenceFiles: string[] = [];
    for (const reference of sources.images) {
      if (images.length >= referenceLimit) break;
      const image = await imageForModel(reference.path, address.projectPath);
      if (image.bytes.length > MAX_IMAGE_BYTES) throw new Error("An avatar reference image exceeds the upload limit");
      images.push(image.dataUrl);
      referenceFiles.push(reference.file);
    }
    // Unfilled graph slots would load the workflow's saved source images.
    if (comfySlots !== undefined && comfySlots !== images.length) {
      throw new Error(`This workflow requires ${comfySlots} local reference image(s), but the entry has ${images.length}`);
    }

    const conn = imageConnOf(model, provider, (await loadApiKey(provider.id)) ?? "");
    if (route === "ark" && conn.options) {
      // An avatar is a standalone picture and all references are entry-local.
      conn.options = { ...conn.options, seedreamMode: "single", webSearch: false };
    }
    const output = imageOutputSpec(model.caps);
    const defaults = imageSelection(model.caps, {});
    const selection = defaults.sizingMode === "ratio" && output.aspects.includes("1:1")
      ? { ...defaults, aspect: "1:1" } : defaults;
    const params = imageRequestParams(model.caps, selection, images.length
      ? { edit: true, inputSize: inputImageSize(images[0]) } : undefined);

    const record: AvatarBatchRecord = {
      id: crypto.randomUUID(), startedAt: Date.now(), modelId: model.id, instruction: draft.instruction,
      requested: draft.count, referenceFiles, status: "running",
    };
    const settle = (result: ImageResult) => recordImageUsage(address.projectPath, model, "image-gen",
      result.images.length, result.usage, result.evidence?.spec, referenceFiles.length, result.requestId, result.evidence);

    // Ark's normal candidate mode also fans out, so do it here to settle each
    // request separately and save each arrival before starting the next.
    const single = route === "chat" || route === "responses" || route === "gemini" || route === "ark" || route === "comfyui";
    const perRequest = single ? 1 : record.requested;
    let written = 0;
    setAvatarBatchRunning(address, record.id, true);
    try {
      await writeAvatarBatch(address, record);
      avatarDraftChanged(address);
      for (let offset = 0; offset < record.requested; offset += perRequest) {
        let result: ImageResult;
        try {
          result = await generateImage(conn, {
            prompt, n: perRequest, ...params,
            ...(images.length ? { images, referenceOnly: true } : {}),
            onSettled: settle,
          });
        } catch {
          record.issue ??= "request";
          continue;
        }
        for (const generated of result.images.slice(0, perRequest)) {
          const { bytes, ext } = dataUrlToBytes(generated.dataUrl);
          if (generated.layer || !AVATAR_EXTS.some(supported => supported === ext)) {
            record.issue ??= "output";
            continue;
          }
          try {
            await writeAvatarCandidate(address, record.id, `${written + 1}.${ext}`, bytes);
          } catch (error) {
            record.issue = "storage";
            record.status = written ? "partial" : "failed";
            await writeAvatarBatch(address, record).catch(() => {});
            throw error;
          }
          written++;
        }
        avatarDraftChanged(address);
      }
      record.status = written === record.requested ? "complete" : written ? "partial" : "failed";
      if (written < record.requested) record.issue ??= "output";
      await writeAvatarBatch(address, record);
      const snapshot = await withAvatarDraftWrite(address, () => readAvatarDraft(address));
      return snapshot.batches.find(batch => batch.id === record.id)!;
    } finally {
      setAvatarBatchRunning(address, record.id, false);
    }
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
