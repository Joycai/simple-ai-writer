import { afterEach, describe, expect, it, vi } from "vitest";
import { connOptions, resolveConn, type ResolvedModelGroup } from "../conn";
import type { Model, Provider } from "../configDb";
import { streamCompletion } from "../index";
import { groupSelectionId } from "../modelGroups";
import type { ModelGroupAttempt, StreamChunk, StreamOptions } from "../types";

const evidence = vi.hoisted(() => ({
  loadKey: vi.fn(async (id: string) => `key-${id}`),
  recordUsage: vi.fn(async () => {}),
}));
vi.mock("../../keyStore", () => ({ loadApiKey: evidence.loadKey }));
vi.mock("../usageRow", () => ({ recordUsage: evidence.recordUsage }));
vi.mock("../modelHealth", () => ({ recordRunOutcome: vi.fn() }));

const providers = [
  { id: "one", name: "One", baseUrl: "https://one.example/v1", apiStandard: "openai_compat" },
  { id: "two", name: "Two", baseUrl: "https://two.example/v1", apiStandard: "openai_compat" },
  { id: "three", name: "Three", baseUrl: "https://three.example/v1", apiStandard: "openai_compat" },
] as Provider[];
const models = providers.map(({ id, name }, index) => ({
  providerId: id, id, name, modelId: `test-${id}`, enabled: true, type: index === 2 ? "multimodal" : "text",
})) as Model[];
const group = { id: "writing", name: "Writing", memberIds: ["one", "two", "three"] };
const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const complete = (text: string) => new Response(data({ choices: [{ delta: { content: text }, finish_reason: "stop" }] }) +
  data({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } }) + "data: [DONE]\n\n");
function options(signal?: AbortSignal) {
  const connection = resolveConn(models, providers, groupSelectionId(group.id), [group]);
  if (!connection.ok) throw new Error(connection.error);
  const chunks: StreamChunk[] = [];
  const attempts: ModelGroupAttempt[] = [];
  const opts: StreamOptions = {
    ...connOptions({ ...connection, apiKey: "key-one" }),
    messages: [{ role: "user", content: "Write a sentence" }],
    accounting: { projectPath: "/sample", model: models[0], task: "chat" },
    signal,
    onChunk: (chunk) => chunks.push(chunk),
    onModelGroupAttempt: (attempt) => attempts.push(attempt),
  };
  return { opts, chunks, attempts };
}

afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe("model-group streaming", () => {
  it.each([
    { type: "error", code: "rate_limit_exceeded", message: "Rate limit reached" },
    { error: { code: "rate_limit_exceeded", message: "Rate limit reached" } },
    { error: { code: "blocked", message: "Request declined" } },
  ])("switches after a Responses in-band failure carrying $code", async (failure) => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string;
      requested.push(model);
      return model === "test-one" ? new Response(data(failure)) : complete("ok");
    }));
    const { opts, chunks } = options();
    await streamCompletion({ ...opts, standard: "openai_responses_compat" });
    expect(requested).toEqual(["test-one", "test-two"]);
    expect(chunks.filter((chunk) => "text" in chunk)).toEqual([{ text: "ok" }]);
  });

  it.each([
    ["gemini_compat", data({ error: { code: 503, status: "UNAVAILABLE", message: "Service unavailable" } })],
    ["gemini_interactions_compat", data({ error: { code: 503, status: "UNAVAILABLE", message: "Service unavailable" } })],
    ["dashscope_compat", ""],
  ] as const)("switches after an unavailable or interrupted %s stream", async (standard, firstStream) => {
    const requested: Array<[string, string | null]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const host = new URL(url).hostname;
      const headers = new Headers(init.headers);
      requested.push([host, headers.get("authorization") ?? headers.get("x-goog-api-key")]);
      return host === "two.example" ? complete("ok") : new Response(firstStream);
    }));
    const { opts, chunks } = options();
    const modelGroup = { ...opts.modelGroup!, candidates: opts.modelGroup!.candidates.slice(0, 2) };
    await streamCompletion({ ...opts, standard, modelGroup });
    expect(requested).toEqual([["one.example", expect.stringMatching(/^(?:Bearer )?key-one$/)], ["two.example", "Bearer key-two"]]);
    expect(chunks.filter((chunk) => "text" in chunk)).toEqual([{ text: "ok" }]);
    expect(chunks.filter((chunk) => "done" in chunk)).toHaveLength(1);
    expect(evidence.recordUsage.mock.calls.map(([, row]: unknown[]) => (row as { model: Model }).model.id)).toEqual(["one", "two"]);
  });

  it("preserves the transport status, numeric code, and upstream status of an Interactions error", async () => {
    const fetch = vi.fn(async () => new Response(data({
      error: { code: 503, status: "UNAVAILABLE", message: "Service unavailable" },
    })));
    vi.stubGlobal("fetch", fetch);
    const { opts } = options();
    await expect(streamCompletion({ ...opts, standard: "gemini_interactions_compat", modelGroup: undefined }))
      .rejects.toMatchObject({ status: 200, upstreamCode: 503, providerCode: "UNAVAILABLE" });
  });

  it.each([
    { code: 400, status: "INVALID_ARGUMENT", message: "Invalid request" },
    { code: 401, status: "UNAUTHENTICATED", message: "Invalid API key" },
    { code: 1001, status: "UNAUTHENTICATED", message: "Invalid API key" },
  ])("stops on a non-retryable Interactions error carrying $code", async (error) => {
    const fetch = vi.fn(async () => new Response(data({ error })));
    vi.stubGlobal("fetch", fetch);
    const { opts } = options();
    await expect(streamCompletion({ ...opts, standard: "gemini_interactions_compat" }))
      .rejects.toMatchObject({ message: `Gemini Interactions: ${error.message}`, upstreamCode: error.code });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("switches after a MiniMax rate-limit response and stops on an invalid key", async () => {
    let statusCode = 1002;
    const requested: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string;
      requested.push(model);
      return model === "test-one" ? new Response(data({ base_resp: {
        status_code: statusCode, status_msg: statusCode === 1002 ? "Rate limit reached" : "Invalid API key",
      } })) : complete("ok");
    }));
    const { opts } = options();
    await streamCompletion(opts);
    expect(requested).toEqual(["test-one", "test-two"]);
    statusCode = 1004;
    requested.length = 0;
    await expect(streamCompletion(opts)).rejects.toThrow("Invalid API key");
    expect(requested).toEqual(["test-one"]);
  });

  it("delivers exactly one result after refusal and block, with each request using its own key and ledger model", async () => {
    const requests: Array<{ url: string; authorization: string | null; model: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push({ url, authorization: new Headers(init.headers).get("authorization"), model: body.model });
      const usage = data({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 1 } });
      if (body.model === "test-one") return new Response(usage + data({ choices: [{ delta: { refusal: "refused" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      if (body.model === "test-two") return new Response(usage + data({ choices: [{ delta: {}, finish_reason: "content_filter" }] }));
      return complete("written");
    }));
    const { opts, chunks, attempts } = options();
    const selectedConnections: Array<{ modelId: string; apiKey: string }> = [];
    await streamCompletion({ ...opts, onModelGroupConnection: ({ model, apiKey }) => {
      selectedConnections.push({ modelId: model.id, apiKey });
    } });
    expect(requests.map(({ model, authorization }) => ({ model, authorization }))).toEqual([
      { model: "test-one", authorization: "Bearer key-one" },
      { model: "test-two", authorization: "Bearer key-two" },
      { model: "test-three", authorization: "Bearer key-three" },
    ]);
    expect(attempts.map(({ modelName, state }) => `${modelName} ${state}`)).toEqual([
      "One trying", "One failed", "Two trying", "Two failed", "Three trying", "Three completed",
    ]);
    expect(chunks.filter((chunk) => "text" in chunk)).toEqual([{ text: "written" }]);
    expect(selectedConnections).toEqual([
      { modelId: "one", apiKey: "key-one" },
      { modelId: "two", apiKey: "key-two" },
      { modelId: "three", apiKey: "key-three" },
    ]);
    expect(evidence.recordUsage.mock.calls.map(([path, row]: unknown[]) => ({ path, id: (row as { model: Model }).model.id })))
      .toEqual([{ path: "/sample", id: "one" }, { path: "/sample", id: "two" }, { path: "/sample", id: "three" }]);
  });

  it("restarts from the chosen candidate for subsequent rounds and from the head for a new run", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string;
      requested.push(model);
      return model === "test-one" ? new Response("rate limited", { status: 429 }) : complete("ok");
    }));
    const { opts } = options();
    const modelGroupCursor = { index: 0 };
    await streamCompletion({ ...opts, modelGroupCursor });
    await streamCompletion({ ...opts, modelGroupCursor });
    await streamCompletion(opts);
    expect(requested).toEqual(["test-one", "test-two", "test-two", "test-one", "test-two"]);
  });

  it("stops on a request-wide 400 and keeps a partial reply on interrupted streams", async () => {
    const fetch = vi.fn(async () => new Response("invalid request", { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    const { opts, chunks } = options();
    await expect(streamCompletion(opts)).rejects.toThrow(/400/);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockReset().mockImplementation(async () => new Response(data({ choices: [{ delta: { content: "partial" } }] })));
    await expect(streamCompletion(opts)).rejects.toThrow(/interrupted/i);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(chunks).toContainEqual({ text: "partial" });
  });

  it("keeps a partial DashScope reply without switching after an interrupted stream", async () => {
    const fetch = vi.fn(async () => new Response(data({ output: { choices: [{ message: { content: "partial" } }] } })));
    vi.stubGlobal("fetch", fetch);
    const { opts, chunks } = options();
    await expect(streamCompletion({ ...opts, standard: "dashscope_compat" }))
      .rejects.toMatchObject({ name: "StreamInterruptedError" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(chunks).toContainEqual({ text: "partial" });
  });

  it("does not switch after a server tool call has been delivered and the stream closes", async () => {
    const fetch = vi.fn(async () => new Response(data({
      type: "response.output_item.added", output_index: 0,
      item: { id: "ws_1", type: "web_search_call", status: "in_progress" },
    })));
    vi.stubGlobal("fetch", fetch);
    const { opts, chunks } = options();
    await expect(streamCompletion({ ...opts, standard: "openai_responses_compat" })).rejects.toThrow(/interrupted/i);
    expect(chunks).toContainEqual(expect.objectContaining({ serverTool: expect.objectContaining({ phase: "call", id: "ws_1" }) }));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("skips models unable to see this request's attachment", async () => {
    const fetch = vi.fn(async () => complete("described"));
    vi.stubGlobal("fetch", fetch);
    const { opts, attempts } = options();
    opts.messages = [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }];
    await streamCompletion(opts);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(attempts.map(({ position, state }) => [position, state])).toEqual([
      [1, "skipped"], [2, "skipped"], [3, "trying"], [3, "completed"],
    ]);
  });

  it("stops the queue on cancellation and reports every member when exhausted", async () => {
    const fetch = vi.fn(async () => new Response("busy", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const { opts } = options(controller.signal);
    const modelGroup: ResolvedModelGroup = opts.modelGroup!;
    await expect(streamCompletion({
      ...opts, onModelGroupAttempt: ({ state }) => { if (state === "failed") controller.abort(); },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear();
    const { opts: fresh, attempts } = options();
    await expect(streamCompletion({ ...fresh, modelGroup })).rejects.toThrow();
    expect(attempts.filter(({ state }) => state === "failed").map(({ modelName }) => modelName)).toEqual(["One", "Two", "Three"]);
  });
});
