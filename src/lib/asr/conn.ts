/**
 * 绑定的转写模型 + 它的端点 + 凭据，或者说清为什么没有。
 *
 * 设置由调用方传入（store 直接给，`transcribe_audio` 工具经 `ToolContext.appState`）：
 * `lib/` 不反向依赖 `stores/`（docs/feature/code-structure-plan.md P3）。
 *
 * 模型行通过 `asrFormat` 决定请求协议。组按待转写文件筛选后，沿用第一位可用
 * 成员的传输方式和结果类型，审批卡列出本次允许发送的模型。
 */

import { isAsrOnly, unitRateFor, type AsrFormat, type Model, type Provider } from "../ai/configDb";
import { isGroupSelection, resolveModelSelection, selectedModelGroup } from "../ai/modelGroups";
import { loadApiKey } from "../keyStore";
import { subAgentModel, type AiSettingsSnapshot } from "../agent/subagentModel";
import type { AsrConn } from "./client";
import { asrIdMismatch, looksLikeFiletransModel, syncRefusal, syncRefusalText } from "./formats";
import { providerFor } from "../ai/routes";

export interface ResolvedAsr extends AsrConn {
  provider: Provider;
  model: Model;
  format: AsrFormat;
  modelGroup?: {
    id: string;
    name: string;
    memberIds: readonly string[];
    candidates: ResolvedAsr[];
  };
}

export interface AsrGroupApproval {
  id: string;
  name: string;
  format: AsrFormat;
  candidates: { id: string; name: string }[];
}

interface AsrFileInfo {
  ext: string;
  bytes: number;
  seconds: number | null;
}

/** The estimate allows for every authorized attempt incurring a charge. */
export function asrSelectionRate(conn: ResolvedAsr, seconds: number | null): number | undefined {
  const candidates = conn.modelGroup?.candidates ?? [conn];
  const rates = candidates.map(({ model }) => unitRateFor(model, { seconds: seconds ?? undefined }));
  if (rates.some((rate) => rate === undefined)) return undefined;
  return rates.reduce<number>((total, rate) => total + (rate ?? 0), 0);
}

export function asrGroupApproval(conn: ResolvedAsr): AsrGroupApproval | undefined {
  const group = conn.modelGroup;
  return group && {
    id: group.id, name: group.name, format: conn.format,
    candidates: group.candidates.map(({ model }) => ({ id: model.id, name: model.name })),
  };
}

/** 为什么用不了，给作者看的（i18n 在 UI 层做，这里是给模型 / 日志的英文）。 */
export type AsrUnavailable =
  | { reason: "unbound"; error: string }
  | { reason: "provider-gone"; error: string }
  | { reason: "no-key"; error: string }
  | { reason: "not-filetrans"; error: string }
  | { reason: "not-sync"; error: string }
  | { reason: "group-changed" | "file-incompatible"; error: string };

export { looksLikeFiletransModel };

export async function resolveAsrConn(
  { models, providers, subAgents, modelGroups = [] }: AiSettingsSnapshot,
  file?: AsrFileInfo,
  approved?: AsrGroupApproval,
): Promise<ResolvedAsr | AsrUnavailable> {
  const selection = subAgents.asr?.enabled ? subAgents.asr.modelId : null;
  const group = selectedModelGroup(selection, modelGroups);
  if (approved && group?.id !== approved.id) {
    return {
      reason: "group-changed",
      error: "The approved transcription model group changed. Review a new transcription before sending this file.",
    };
  }
  if (!isGroupSelection(selection)) {
    const model = subAgentModel("asr", models, subAgents);
    return model ? resolveOne(model, providers) : unboundAsr();
  }
  if (!group) return unboundAsr();

  const orderedModels = resolveModelSelection(selection, models, modelGroups, isAsrOnly);
  const byId = new Map(orderedModels.map((model) => [model.id, model]));
  const candidates = approved
    ? approved.candidates.flatMap(({ id }) => byId.get(id) ?? [])
    : orderedModels;
  const available: ResolvedAsr[] = [];
  let firstError: AsrUnavailable | undefined;
  let format = approved?.format;
  for (const model of candidates) {
    const modelFormat = model.asrFormat ?? "dashscope-filetrans";
    if (format && modelFormat !== format) continue;
    const refusal = modelFormat === "dashscope-sync" && file ? syncRefusal(file.ext, file.bytes, file.seconds) : null;
    if (refusal) {
      firstError ??= { reason: "file-incompatible", error: `The file ${syncRefusalText(refusal)}.` };
      continue;
    }
    const resolved = await resolveOne(model, providers);
    if (isAsrUnavailable(resolved)) {
      firstError ??= resolved;
      continue;
    }
    // After the first compatible endpoint is determined, every candidate must
    // match the approval's upload path and output features.
    format ??= resolved.format;
    available.push(resolved);
  }
  const memberIds = approved?.candidates.map(({ id }) => id) ?? group.memberIds;
  return available.length
    ? { ...available[0], modelGroup: { id: group.id, name: group.name, memberIds, candidates: available } }
    : firstError ?? unboundAsr();
}

function unboundAsr(): AsrUnavailable {
  return {
    reason: "unbound",
    error:
      "the transcription subagent is not usable. Tell the author to enable it in Settings → 子代理 " +
      "and bind a model whose 转写模型格式 is set (Settings → 渠道与模型).",
  };
}

async function resolveOne(model: Model, providers: Provider[]): Promise<ResolvedAsr | AsrUnavailable> {
  // `normalizeAsrIdentity` fills the format on every row read; the fallback is
  // for a row constructed in memory without one.
  const format: AsrFormat = model.asrFormat ?? "dashscope-filetrans";
  const mismatch = asrIdMismatch(format, model.modelId);
  if (mismatch === "not-filetrans") {
    return {
      reason: "not-filetrans",
      error:
        `the bound transcription model's id "${model.modelId}" is not a *-filetrans model, and the file-transcription ` +
        `endpoint rejects every other id. Tell the author to set the model row's id to e.g. qwen-audio-3.0-asr-flash-filetrans ` +
        `(Settings → 渠道与模型).`,
    };
  }
  if (mismatch === "not-sync") {
    return {
      reason: "not-sync",
      error:
        `the bound transcription model's id "${model.modelId}" is not a synchronous ASR model, but its row uses the ` +
        `synchronous endpoint. Only the qwen3-asr-flash family answers there (qwen-audio-3.0-asr-flash and fun-asr-flash ` +
        `return "format is empty"; *-filetrans and *-realtime ids are other endpoints'). Tell the author to set the id to ` +
        `qwen3-asr-flash, or switch the row's 转写接口 to file transcription (Settings → 渠道与模型).`,
    };
  }
  const provider = providerFor(model, providers);
  if (!provider) {
    return { reason: "provider-gone", error: `the provider serving "${model.name}" is gone. Tell the author to re-add it.` };
  }
  // 和翻译模型不同，这条路只通向 DashScope，没有 key 的本地端点不存在——空 key
  // 在这里是配置错误，报出来比让上传接口回一个 401 更早、更准。
  const apiKey = (await loadApiKey(provider.id)) ?? "";
  if (!apiKey) {
    return { reason: "no-key", error: `the provider serving "${model.name}" has no API key. Tell the author to set one.` };
  }
  return { provider, model, format, apiKey, baseUrl: provider.baseUrl, modelId: model.modelId, providerId: provider.id };
}

export function isAsrUnavailable(r: ResolvedAsr | AsrUnavailable): r is AsrUnavailable {
  return "reason" in r;
}
