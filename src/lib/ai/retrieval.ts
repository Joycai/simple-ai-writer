/** Dedicated retrieval protocols. No conversational prompts or tool loop. */
import { fetch as privacyFetch } from "../http";
const fetch: typeof globalThis.fetch = (input, init) => privacyFetch(input, init, "retrieval");
import type { ConnOptions } from "./conn";
import { retryableModelFailure } from "./modelGroupRun";
import { refusalText } from "./refusal";
import { validRetrievalPath } from "./retrievalConfig";
import { ProviderHttpError } from "./types";

export type RetrievalConnection = Pick<ConnOptions, "baseUrl" | "apiKey" | "modelId" | "retrieval">;
interface RetrievalUsage { promptTokens?: number; searchUnits?: number; outcome?: "failed" }
export type RetrievalUsageListener = (usage: RetrievalUsage) => void;

export function retrievalUrl(conn: RetrievalConnection): string {
  if (!conn.retrieval || !validRetrievalPath(conn.retrieval.path)) throw new Error("Invalid retrieval path");
  const base = new URL(conn.baseUrl);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password) throw new Error("Invalid retrieval host");
  let path = conn.retrieval.path;
  // The generic OpenAI default follows the channel's API prefix (Ark, relays,
  // etc.). An explicit non-default path remains relative to the host root.
  if (conn.retrieval.format === "openai-embedding" && path === "/v1/embeddings") {
    const prefix = base.pathname.replace(/\/+(?:chat\/completions|responses|embeddings)\/?$/, "").replace(/\/+$/, "");
    if (prefix) path = `${prefix}/embeddings`;
  }
  return new URL(path, base.origin).href;
}
/** Documented/measured limits: protocol or endpoint + model, never names across providers. */
export function embeddingLimits(conn: RetrievalConnection): { batchSize: number; timeoutMs: number } {
  if (conn.retrieval?.format === "dashscope-multimodal-embedding") return { batchSize: 20, timeoutMs: 20_000 };
  const url = new URL(retrievalUrl(conn));
  const qwenText = conn.retrieval?.format === "openai-embedding"
    && url.hostname === "maas.qianwenaiapi.com"
    && url.pathname === "/compatible-mode/v1/embeddings"
    && ["qwen3.7-text-embedding", "qwen3.7-text-embedding-flash"].includes(conn.modelId);
  if (qwenText) return { batchSize: 20, timeoutMs: 20_000 };
  const arkPlan = conn.retrieval?.format === "openai-embedding"
    && url.hostname === "ark.cn-beijing.volces.com"
    && url.pathname === "/api/plan/v3/embeddings";
  return arkPlan ? { batchSize: 10, timeoutMs: 60_000 } : { batchSize: 32, timeoutMs: 20_000 };
}
export class RetrievalError extends Error {
  constructor(
    public readonly code: "http" | "network" | "response" | "model" | "keyring",
    public readonly status?: number,
    /** A sanitized reason for group routing. Raw error bodies stay private. */
    public readonly providerFailure?: "refused" | "blocked" | "retryable" | "request",
  ) {
    super(`Retrieval ${code}${status ? ` (${status})` : ""}`);
  }
}
function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RetrievalError("response");
  return raw as Record<string, unknown>;
}
function count(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}
function classifyRetrievalFailure(body: string, status: number): NonNullable<RetrievalError["providerFailure"]> {
  const text = refusalText(body);
  const refusal = /^(refused|blocked)\s*:|"(?:code|status|type)"\s*:\s*"(refused|blocked)"/i.exec(text);
  if (refusal) return (refusal[1] ?? refusal[2]).toLowerCase() === "blocked" ? "blocked" : "refused";
  return retryableModelFailure(new ProviderHttpError(status, text)) ? "retryable" : "request";
}
function retrievalUsage(conn: RetrievalConnection, data: Record<string, unknown>): RetrievalUsage {
  const usage = data.usage as Record<string, unknown> | undefined;
  const meta = data.meta as { billed_units?: { search_units?: unknown } } | undefined;
  return {
    promptTokens: count(usage?.prompt_tokens) ?? count(usage?.input_tokens) ?? count(usage?.total_tokens)
      ?? count(data.prompt_eval_count),
    searchUnits: conn.retrieval?.format === "cohere-rerank" ? count(meta?.billed_units?.search_units) : undefined,
  };
}
function recordFailedRetrieval(conn: RetrievalConnection, data: Record<string, unknown>, onUsage?: RetrievalUsageListener): void {
  if (!onUsage) return;
  const recorded = retrievalUsage(conn, data);
  if (recorded.promptTokens !== undefined || recorded.searchUnits !== undefined) {
    onUsage({ ...recorded, outcome: "failed" });
  }
}
async function request(conn: RetrievalConnection, body: object, signal: AbortSignal, onUsage?: RetrievalUsageListener) {
  const url = retrievalUrl(conn);
  const response = await fetch(url, {
    method: "POST", signal, redirect: "error",
    headers: { "Content-Type": "application/json", ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}) },
    body: JSON.stringify({ model: conn.modelId, ...body }),
  }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    throw new RetrievalError("network");
  });
  if (!response.ok) {
    const raw = await response.text().catch(() => "");
    let errorData: Record<string, unknown> | undefined;
    try { errorData = object(JSON.parse(raw)); } catch { /* Non-JSON errors have no structured usage. */ }
    if (errorData) recordFailedRetrieval(conn, errorData, onUsage);
    throw new RetrievalError("http", response.status, classifyRetrievalFailure(raw, response.status));
  }
  let data: Record<string, unknown>;
  try { data = object(await response.json()); }
  catch { throw new RetrievalError("response"); }
  if (data.error || /^(?:refused|blocked|content[_ -]?filter|prompt[_ -]?blocked)$/i.test(String(data.code ?? data.type ?? data.status))) {
    recordFailedRetrieval(conn, data, onUsage);
    throw new RetrievalError("response", undefined, classifyRetrievalFailure(JSON.stringify(data), response.status));
  }
  // Record successful billed requests even if their vectors/scores are malformed.
  onUsage?.(retrievalUsage(conn, data));
  return data;
}
function vector(raw: unknown): number[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 65536
    || !raw.every((x) => typeof x === "number" && Number.isFinite(x))
    || !raw.some((x) => x !== 0)) throw new RetrievalError("response");
  return raw as number[];
}
export async function embed(conn: RetrievalConnection, input: string[], signal: AbortSignal, onUsage?: RetrievalUsageListener): Promise<number[][]> {
  const native = conn.retrieval?.format === "ollama-embedding";
  const dashscope = conn.retrieval?.format === "dashscope-multimodal-embedding";
  // Independent text embeddings: never fuse a catalog batch into one vector.
  const body = dashscope
    ? { input: { contents: input.map((text) => ({ text })) } }
    : { input, ...(native ? { truncate: false } : { encoding_format: "float" }) };
  const data = await request(conn, body, signal, onUsage);
  let result: number[][];
  if (native) {
    if (!Array.isArray(data.embeddings)) throw new RetrievalError("response");
    result = data.embeddings.map(vector);
  } else {
    const rows = dashscope ? object(data.output).embeddings : data.data;
    if (!Array.isArray(rows)) throw new RetrievalError("response");
    const indexed = new Map<number, number[]>();
    for (const raw of rows) {
      const row = object(raw);
      const i = row.index;
      if (!Number.isInteger(i) || Number(i) < 0 || Number(i) >= input.length || indexed.has(Number(i))) throw new RetrievalError("response");
      indexed.set(Number(i), vector(row.embedding));
    }
    result = input.map((_, i) => { const v = indexed.get(i); if (!v) throw new RetrievalError("response"); return v; });
  }
  if (result.length !== input.length || result.some((v) => v.length !== result[0]?.length)) throw new RetrievalError("response");
  return result;
}
export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error("Embedding dimensions changed");
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  const score = dot / Math.sqrt(aa * bb);
  if (!Number.isFinite(score)) throw new Error("Invalid embedding similarity");
  return score;
}
export async function rerank(conn: RetrievalConnection, query: string, documents: string[], signal: AbortSignal, onUsage?: RetrievalUsageListener): Promise<{ index: number; score: number }[]> {
  const native = conn.retrieval?.format === "dashscope-rerank";
  const body = native
    ? { input: { query, documents }, parameters: { top_n: documents.length } }
    : { query, documents, top_n: documents.length };
  const data = await request(conn, body, signal, onUsage);
  const results = native ? object(data.output).results : data.results;
  if (!Array.isArray(results)) throw new RetrievalError("response");
  const seen = new Set<number>();
  return results.map((raw) => {
    const r = object(raw), index = Number(r.index), score = r.relevance_score;
    if (typeof r.index !== "number" || !Number.isInteger(index) || index < 0 || index >= documents.length || seen.has(index)
      || typeof score !== "number" || !Number.isFinite(score)) throw new RetrievalError("response");
    seen.add(index);
    return { index, score };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
}
