import { isGroupSelection, selectedModelGroup } from "../ai/modelGroups";
import { retryableModelFailure, runModelGroup } from "../ai/modelGroupRun";
import { embeddingLimits, RetrievalError } from "../ai/retrieval";
import { ProviderHttpError, ProviderTaskFailedError } from "../ai/types";
import { resolveIndexConnection, retrievalCandidates } from "./semanticIndex";
import type { SemanticRequest } from "./semanticLore";

function canSwitch(error: unknown) {
  if (!(error instanceof RetrievalError)) return retryableModelFailure(error);
  if (error.providerFailure) return error.providerFailure !== "request";
  if (error.code === "network") return true;
  if (error.code === "http" && error.status) return retryableModelFailure(new ProviderHttpError(error.status, error.message));
  return error.code === "response";
}

async function boundedAttempt<T>(signal: AbortSignal, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("Retrieval attempt timed out")), timeoutMs);
  let onAbort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([run(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", onAbort);
  }
}

/** A grouped embedding attempt owns the complete index/query pair. A reranker
 *  chooses its own member independently and only sees the completed shortlist. */
export async function runSemanticSelection<T>(
  args: SemanticRequest,
  id: string,
  signal: AbortSignal,
  ranking: boolean,
  purpose: "kb" | "document",
  run: (connection: Awaited<ReturnType<typeof resolveIndexConnection>>, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!isGroupSelection(id)) return run(await resolveIndexConnection(args, id, signal, ranking, purpose), signal);
  const group = selectedModelGroup(id, args.modelGroups ?? []);
  const candidates = retrievalCandidates(args, id, ranking);
  if (!group || !candidates.length) throw new RetrievalError("model");

  let lastFailure: unknown;
  try {
    return await runModelGroup({ id: group.id, name: group.name, memberIds: group.memberIds, candidates }, async ({ model, provider }) => {
      try {
        const timeoutMs = ranking ? 20_000 : embeddingLimits({
          baseUrl: provider.baseUrl, modelId: model.modelId, retrieval: model.retrieval, apiKey: "",
        }).timeoutMs;
        return await boundedAttempt(signal, timeoutMs, async (attemptSignal) => {
          const connection = await resolveIndexConnection(args, model.id, attemptSignal, ranking, purpose, true);
          return run(connection, attemptSignal);
        });
      } catch (error) {
        lastFailure = error;
        if (!signal.aborted && canSwitch(error)) {
          // Keep the detailed provider body private; the retrieval report has
          // always surfaced only a structured code and optional HTTP status.
          const refusal = error instanceof RetrievalError && (error.providerFailure === "refused" || error.providerFailure === "blocked")
            ? error.providerFailure : undefined;
          throw new ProviderTaskFailedError(refusal ?? (error instanceof Error ? error.message : String(error)));
        }
        throw error;
      }
    }, {
      signal,
      onAttempt: args.onModelGroupAttempt,
    });
  } catch (error) {
    throw signal.aborted ? error : lastFailure ?? error;
  }
}
