import i18n from "../../i18n";
import type { ConnPair, ResolvedModelGroup } from "./conn";
import { ContextSizeError, ProviderHttpError, ProviderRefusalError, ProviderTaskFailedError, StreamInterruptedError, StreamStallError, type ModelGroupAttempt } from "./types";

const contextLimit = /context_length_exceeded|max(?:imum)? context length|context window (?:is|of|exceeded)|prompt(?:_tokens)? (?:is )?too (?:large|long)|input tokens exceed/i;
const structuredRefusal = /content[_ -]?filter|responsibleai|prohibited_content|prompt_blocked|safety[_ -]?(?:filter|block)|sensitive[_ -]?content|data[_ -]?inspection[_ -]?failed|(?:code|type)"?\s*[:=]\s*"?(?:refused|blocked)\b/i;

export function retryableModelFailure(error: unknown): boolean {
  if (error instanceof ContextSizeError || error instanceof StreamStallError || error instanceof StreamInterruptedError || error instanceof ProviderRefusalError || error instanceof ProviderTaskFailedError) return true;
  if (error instanceof ProviderHttpError) {
    const upstream = error.upstreamCode;
    const status = upstream !== undefined && Number.isInteger(upstream) && upstream >= 400 && upstream <= 599
      ? upstream
      : error.status;
    return [408, 425, 429].includes(status) || status >= 500
      || structuredRefusal.test(error.message)
      || /^(?:refused|blocked|content_filter)$/i.test(error.providerCode ?? "")
      || structuredRefusal.test(error.providerCode ?? "")
      || /^(?:429|rate_limit(?:_exceeded|_error)?|resource_exhausted|overloaded(?:_error)?|server_error|service_unavailable|internal(?:_server)?_error|throttling(?:\.\w+)?)$/i.test(error.providerCode ?? "")
      || /(?:^|:\s+|—\s+)(?:refused|blocked):/i.test(error.message)
      || (status === 400 && contextLimit.test(error.message))
      || (status === 404 && /model_not_found|model.*(?:not found|unavailable)/i.test(error.message));
  }
  const message = error instanceof Error ? error.message : String(error);
  return /failed to fetch|fetch failed|load failed|network[_ ]?error|stream interrupted|network request failed|connection (?:refused|reset|timed out)|error sending request|timed? ?out|connection closed|(?:ECONNRESET|ECONNREFUSED|ENETUNREACH)/i.test(message);
}

export async function runModelGroup<T>(
  group: ResolvedModelGroup,
  run: (candidate: ConnPair, index: number, markDelivered: () => void) => Promise<T>,
  options: {
    signal?: AbortSignal;
    cursor?: { index: number };
    onAttempt?: (attempt: ModelGroupAttempt) => void;
    skipReason?: (candidate: ConnPair) => string | undefined;
    shouldRetry?: (error: unknown) => boolean;
  } = {},
): Promise<T> {
  const unsuccessful: string[] = [];
  for (let index = options.cursor?.index ?? 0; index < group.candidates.length; index++) {
    if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const candidate = group.candidates[index];
    const modelName = candidate.model.name || candidate.model.modelId;
    const position = group.memberIds?.indexOf(candidate.model.id) ?? -1;
    const update = (state: ModelGroupAttempt["state"], reason?: string) => options.onAttempt?.({
      groupName: group.name, modelName, modelId: candidate.model.id, position: position < 0 ? index + 1 : position + 1, state, reason,
    });
    const skipped = options.skipReason?.(candidate);
    if (skipped) {
      update("skipped", skipped);
      unsuccessful.push(`${modelName}: ${skipped}`);
      continue;
    }
    update("trying");
    let delivered = false;
    try {
      const result = await run(candidate, index, () => { delivered = true; });
      if (options.cursor) options.cursor.index = index;
      update("completed");
      return result;
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      update("failed", reason);
      if (delivered || !(options.shouldRetry ?? retryableModelFailure)(error)) throw error;
      unsuccessful.push(`${modelName}: ${reason}`);
    }
  }
  throw new Error(i18n.t("ai.modelGroupFailed", { name: group.name, details: unsuccessful.join("\n") }));
}
