/** Shared indexing path for on-demand retrieval and explicit preparation. */
import { isRerankFormat } from "../ai/retrievalConfig";
import type { Model, Provider } from "../ai/configDb";
import { isGroupSelection, resolveModelSelection, selectedModelGroup, type ModelGroup } from "../ai/modelGroups";
import type { ConnPair } from "../ai/conn";
import { providerFor } from "../ai/routes";
import { retryableModelFailure, runModelGroup } from "../ai/modelGroupRun";
import { ProviderHttpError, ProviderTaskFailedError, type ModelGroupAttempt } from "../ai/types";
import { embed, embeddingLimits, retrievalUrl, RetrievalError, type RetrievalConnection, type RetrievalUsageListener } from "../ai/retrieval";
import { recordUsage } from "../ai/usageRow";
import { withAiActivity } from "../aiActivity";
import { loadApiKey } from "../keyStore";
import { inScope, type LoreEntity, type LoreIndex, type LoreScope } from "../lore";
import { digest, readEmbeddings, writeEmbeddings, pruneEmbeddings, invalidateEmbeddings, removeEmbeddings } from "./embeddingCache";

interface IndexConfig { projectPath: string; models: readonly Model[]; providers: Provider[]; modelGroups?: readonly ModelGroup[]; onModelGroupAttempt?: (attempt: ModelGroupAttempt) => void }
type IndexConnection = RetrievalConnection & { indexMemberId?: string };
export interface IndexProgress { ready: number; total: number }
export function catalogText(e: LoreEntity): string {
  return [e.name, ...(e.aliases ?? []), e.summary, ...e.facets.filter((f) => f.mode !== "manual").map((f) => `${f.title}: ${f.keys.join(", ")}`)]
    .filter(Boolean).join("\n");
}
function retrievalCandidates(args: IndexConfig, id: string, ranking: boolean): ConnPair[] {
  return resolveModelSelection(id, args.models, args.modelGroups ?? [], (model) =>
    Boolean(model.retrieval && isRerankFormat(model.retrieval.format) === ranking),
  ).flatMap((model) => {
    const provider = providerFor(model, args.providers);
    return provider ? [{ model, provider }] : [];
  });
}
function indexConnection(args: IndexConfig, id: string, ranking = false, grouped = isGroupSelection(id)) {
  const pair = retrievalCandidates(args, id, ranking)[0];
  if (!pair) throw new RetrievalError("model");
  const { model, provider } = pair;
  const conn: IndexConnection = { baseUrl: provider.baseUrl, modelId: model.modelId, retrieval: model.retrieval, apiKey: "" };
  if (grouped) conn.indexMemberId = model.id;
  return { model, provider, conn };
}
export async function resolveIndexConnection(
  args: IndexConfig, id: string, signal: AbortSignal, ranking = false, purpose: "kb" | "document" = "kb",
  grouped = isGroupSelection(id),
) {
  const { model, provider, conn } = indexConnection(args, id, ranking, grouped);
  conn.apiKey = await loadApiKey(provider.id) ?? "";
  signal.throwIfAborted();
  const usage: RetrievalUsageListener = ({ promptTokens, searchUnits, outcome }) => {
    // These text-only requests return vectors or scores, without generated or cache-read tokens.
    void recordUsage(args.projectPath, {
      model, task: `${purpose}-${ranking ? "rerank" : "embedding"}`, reportedCost: null,
      searchUnits, outputUnits: searchUnits,
      inputImages: 0,
      usageEvidence: {
        outcome: outcome ?? "complete",
        source: promptTokens !== undefined || searchUnits !== undefined ? "reported" : "unreported",
        fields: { inputTokens: promptTokens, cachedTokens: 0, outputTokens: 0 },
        modalities: { image: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 } },
      },
    });
  };
  return { conn, usage };
}
const indexEntries = (index: LoreIndex, scope: LoreScope) => Object.values(index).flat()
  .filter((e) => inScope(e, scope)).sort((a, b) => a.dirPath.localeCompare(b.dirPath));
const entryKey = (project: string, e: LoreEntity) => e.dirPath.startsWith(project + "/") ? e.dirPath.slice(project.length + 1) : e.dirPath;
export async function indexIdentity(conn: IndexConnection): Promise<string> {
  const identity = [retrievalUrl(conn), conn.modelId, conn.retrieval];
  return digest(JSON.stringify(conn.indexMemberId ? [2, ...identity, conn.indexMemberId] : [1, ...identity]));
}
async function descriptions(project: string, conn: RetrievalConnection, entries: LoreEntity[]) {
  return Promise.all(entries.map(async (e) => {
    const text = (conn.retrieval?.documentPrefix ?? "") + catalogText(e).slice(0, 1600);
    return { entry: entryKey(project, e), hash: await digest(text), text };
  }));
}
export async function indexStatus(args: IndexConfig, id: string, index: LoreIndex, scope: LoreScope): Promise<IndexProgress> {
  const candidates = retrievalCandidates(args, id, false);
  if (!candidates.length) throw new RetrievalError("model");
  const statuses = await Promise.all(candidates.map(async ({ model }) => {
    const { conn } = indexConnection(args, model.id, false, isGroupSelection(id));
    const rows = await descriptions(args.projectPath, conn, indexEntries(index, scope));
    const cache = await readEmbeddings(args.projectPath, await indexIdentity(conn));
    return { ready: rows.filter((r) => cache.get(r.entry)?.hash === r.hash).length, total: rows.length };
  }));
  return statuses.reduce((best, status) => status.ready > best.ready ? status : best);
}
// Serialize this installation's preparation and retrieval for a project/model.
// A waiting cancelled operation checks its signal before any billed work.
const locks = new Map<string, Promise<unknown>>();
async function embedBatch(conn: RetrievalConnection, texts: string[], signal: AbortSignal,
  usage: RetrievalUsageListener) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(() => controller.abort(new Error("Embedding request timed out")), embeddingLimits(conn).timeoutMs);
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(controller.signal.reason);
    if (controller.signal.aborted) stop(); else controller.signal.addEventListener("abort", stop, { once: true });
  });
  try { return await Promise.race([embed(conn, texts, controller.signal, usage), stopped]); }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", stop); }
}
export async function indexedVectors(
  args: IndexConfig, conn: IndexConnection, entries: LoreEntity[], index: LoreIndex,
  signal: AbortSignal, usage: RetrievalUsageListener,
  onProgress?: (p: IndexProgress) => void, rebuild = false,
): Promise<number[][]> {
  const namespace = await indexIdentity(conn);
  const lockKey = args.projectPath + namespace;
  const previous = locks.get(lockKey) ?? Promise.resolve();
  const job = previous.catch(() => {}).then(async () => {
    signal.throwIfAborted();
    await pruneEmbeddings(args.projectPath, Object.values(index).flat().map((e) => entryKey(args.projectPath, e)));
    const rows = await descriptions(args.projectPath, conn, entries);
    signal.throwIfAborted();
    if (rebuild) await removeEmbeddings(args.projectPath, namespace, rows.map((r) => r.entry));
    const cache = await readEmbeddings(args.projectPath, namespace);
    const missing = rows.filter((r) => cache.get(r.entry)?.hash !== r.hash);
    let ready = rows.length - missing.length;
    onProgress?.({ ready, total: rows.length });
    const { batchSize } = embeddingLimits(conn);
    if (missing.length) {
      await withAiActivity(signal, async () => {
        for (let start = 0; start < missing.length; start += batchSize) {
          signal.throwIfAborted();
          const batch = missing.slice(start, start + batchSize);
          const output = await embedBatch(conn, batch.map((r) => r.text), signal, usage);
          signal.throwIfAborted();
          const saved = batch.map((r, i) => ({ entry: r.entry, hash: r.hash, vector: output[i] }));
          await writeEmbeddings(args.projectPath, namespace, saved);
          saved.forEach((r) => cache.set(r.entry, r));
          ready += saved.length;
          onProgress?.({ ready, total: rows.length });
        }
      });
    }
    signal.throwIfAborted();
    const result = rows.map((r) => cache.get(r.entry)!.vector);
    if (result.some((v) => v.length !== result[0]?.length)) {
      await invalidateEmbeddings(args.projectPath, namespace);
      throw new RetrievalError("response");
    }
    return result;
  });
  locks.set(lockKey, job);
  try { return await job; }
  finally { if (locks.get(lockKey) === job) locks.delete(lockKey); }
}
export async function prepareIndex(
  args: IndexConfig, id: string, index: LoreIndex, scope: LoreScope,
  signal: AbortSignal, onProgress: (p: IndexProgress) => void, rebuild = false,
): Promise<void> {
  await runSemanticSelection(args, id, signal, false, "kb", async ({ conn, usage }, attemptSignal) => {
    await indexedVectors(args, conn, indexEntries(index, scope), index, attemptSignal, usage, (progress) => {
      if (!attemptSignal.aborted) onProgress(progress);
    }, rebuild);
  }, { boundAttempt: false });
}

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
  args: IndexConfig,
  id: string,
  signal: AbortSignal,
  ranking: boolean,
  purpose: "kb" | "document",
  run: (connection: Awaited<ReturnType<typeof resolveIndexConnection>>, signal: AbortSignal) => Promise<T>,
  options: { boundAttempt?: boolean } = {},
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
        const request = async (attemptSignal: AbortSignal) => {
          const connection = await resolveIndexConnection(args, model.id, attemptSignal, ranking, purpose, true);
          return run(connection, attemptSignal);
        };
        // Explicit preparation bounds each embedding call through embedBatch.
        // Its full catalog can take longer than an on-demand retrieval turn.
        return await (options.boundAttempt === false ? request(signal) : boundedAttempt(signal, timeoutMs, request));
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
