import type { ImageResult } from "../ai/image";
import { dataUrlToBytes, isImagePath } from "../fs/images";
import {
  avatarDraftChanged, setAvatarBatchRunning, writeAvatarBatch, writeAvatarCandidate,
  type AvatarAddress, type AvatarBatchRecord,
} from "./avatarDraft";
import { AVATAR_EXTS } from "./gallery";

interface BatchPlan {
  perRequest: number;
  /** Layer decomposition can return more layers than the one requested result. */
  allOutputs?: boolean;
  signal?: AbortSignal;
  stopOnRequestError?: boolean;
  request: (count: number) => Promise<ImageResult>;
}

/** Materialize each returned group before asking for the next one. */
export async function writeLoreImageBatch(address: AvatarAddress, record: AvatarBatchRecord, plan: BatchPlan): Promise<void> {
  let written = 0;
  setAvatarBatchRunning(address, record.id, true);
  try {
    await writeAvatarBatch(address, record);
    avatarDraftChanged(address);
    for (let offset = 0; offset < record.requested && !plan.signal?.aborted; offset += plan.perRequest) {
      let result: ImageResult;
      try {
        result = await plan.request(Math.min(plan.perRequest, record.requested - offset));
      } catch {
        record.issue ??= "request";
        if (plan.stopOnRequestError) break;
        continue;
      }
      for (const generated of result.images.slice(0, plan.allOutputs ? 999 : plan.perRequest)) {
        const { bytes, ext } = dataUrlToBytes(generated.dataUrl);
        const file = `${written + 1}.${ext}`;
        const supported = address.purpose === "avatar"
          ? !generated.layer && AVATAR_EXTS.some(allowed => allowed === ext)
          : isImagePath(file);
        if (!supported) {
          record.issue ??= "output";
          continue;
        }
        try {
          await writeAvatarCandidate(address, record.id, file, bytes);
        } catch (error) {
          record.issue = "storage";
          record.status = written ? "partial" : "failed";
          await writeAvatarBatch(address, record).catch(() => {});
          throw error;
        }
        if (generated.layer) (record.layers ??= {})[file] = generated.layer;
        written++;
      }
      await writeAvatarBatch(address, record);
      avatarDraftChanged(address);
    }
    record.status = written >= record.requested && !record.issue ? "complete" : written ? "partial" : "failed";
    if (written < record.requested) record.issue ??= "output";
    await writeAvatarBatch(address, record);
  } finally {
    setAvatarBatchRunning(address, record.id, false);
  }
}
