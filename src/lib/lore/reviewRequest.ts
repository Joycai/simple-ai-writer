import { chatModels, canSeeImages, type Model, type Provider } from "../ai/configDb";
import { resolveConn, connOptions, type ConnResolution } from "../ai/conn";
import { runStructuredTask, type StructuredTaskArgs } from "../agent/structured";
import { loadApiKey } from "../keyStore";
import type { AttachedItem } from "./aiTask";

export function resolveLoreModel(
  models: Model[], providers: Provider[], modelId: string,
  groups: Parameters<typeof resolveConn>[3], attachments?: readonly AttachedItem[],
) {
  const hasImages = attachments?.some((item) => item.kind === "image");
  return resolveConn(models, providers, modelId, groups, (model) =>
    chatModels([model]).length > 0
    && (!attachments || canSeeImages(model) || (!hasImages && model.type === "text")));
}

export interface ReviewRequest extends Pick<StructuredTaskArgs, "signal" | "onText" | "onReasoning"> {
  resolved: Extract<ConnResolution, { ok: true }>;
  projectPath: string | null;
}

type ReviewPrompt = Pick<StructuredTaskArgs, "systemPrompt" | "userContent" | "outputTool" | "toolInstruction" | "jsonInstruction">;

/** Drafts only. runStructuredTask owns both forced output and JSON fallback. */
export async function runReview(
  { resolved, signal, onText, onReasoning }: ReviewRequest, prompt: ReviewPrompt,
) {
  signal?.throwIfAborted();
  const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
  signal?.throwIfAborted();
  return runStructuredTask({
    ...connOptions({ ...resolved, apiKey }),
    ...prompt,
    signal, onText, onReasoning,
  });
}
