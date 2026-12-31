import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Model, Provider } from "../../ai/configDb";
import { USAGE_INSERT_COLUMNS } from "../../ai/usageSchema";
import type { LoreEntity } from "../model";
import { draftDictionary } from "../reviewDictionary";
import { draftMetadata } from "../reviewMetadata";
import { draftFacet } from "../reviewFacet";
import type { ReviewRequest } from "../reviewRequest";

// Drive the real structured task, stream, usage builder and outbox. Only the
// network, Tauri filesystem, credential lookup and database sinks are fakes.
const sink = vi.hoisted(() => ({
  project: vi.fn(async (_sql: string, _values: unknown[]) => {}),
  global: vi.fn(async (_sql: string, _values: unknown[]) => {}),
  open: vi.fn((_project: string) => {}),
}));
vi.mock("../../project", () => ({
  getDb: async (path: string) => { sink.open(path); return { execute: sink.project }; },
  getGlobalDb: async () => ({ execute: sink.global }),
}));
vi.mock("../../keyStore", () => ({ loadApiKey: async () => "" }));
vi.mock("@tauri-apps/api/path", () => ({ appDataDir: async () => "/mock" }));
vi.mock("../../fs/fileio", async (original) => ({
  ...await original<typeof import("../../fs/fileio")>(),
  fileExists: async () => true, makeDir: async () => {}, readDir: async () => [],
  readFile: async () => "body", renamePath: async () => {}, writeFile: async () => {},
  removeFile: async () => {},
}));

const provider: Provider = {
  id: "p", name: "Fixture", baseUrl: "https://fixture.invalid/v1", apiStandard: "openai_compat", createdAt: 0,
};
const model: Model = {
  id: "selected", name: "Example", providerId: provider.id, modelId: "model",
  type: "text", enabled: true, priceIn: 0, priceCachedIn: 0, priceOut: 0,
};
const entity: LoreEntity = {
  id: "a", category: "characters", dirPath: "/p/.ai-writer/lore/characters/a",
  name: "A", summary: "summary", aliases: [], collections: [],
  avatarPath: null, mdFiles: ["index.md"], images: [], facets: [],
};

const request = (): ReviewRequest => ({ projectPath: "/project", resolved: { ok: true, model, provider } });
const line = (v: unknown) => "data: " + JSON.stringify(v) + "\n\n";
const report = line({ usage: { prompt_tokens: 10, completion_tokens: 5 } });
function response(name: string, value: object) {
  const call = { index: 0, type: "function", id: "call-id", function: { name, arguments: JSON.stringify(value) } };
  return new Response(line({ choices: [{ delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] })
    + report + report + "data: [DONE]\n\n");
}
const fetchStub = vi.fn<() => Promise<Response>>();
beforeEach(() => {
  vi.clearAllMocks();
  fetchStub.mockReset();
  vi.stubGlobal("fetch", fetchStub);
});
afterEach(() => vi.unstubAllGlobals());

function row(values: unknown[]) {
  return Object.fromEntries(USAGE_INSERT_COLUMNS.map((key, index) => [key, values[index]]));
}
function verifyAttempt(task: string) {
  expect(fetchStub).toHaveBeenCalledOnce();
  expect(sink.project).toHaveBeenCalledOnce();
  expect(sink.open).toHaveBeenCalledWith("/project");
  expect(sink.global).toHaveBeenCalledOnce();
  const values = sink.project.mock.calls[0][1];
  expect(sink.global.mock.calls[0][1]).toEqual([...values, "/project"]);
  expect(row(values)).toMatchObject({
    task, model_id: "selected", request_id: expect.any(String), request_count: 1,
    prompt_tokens: 10, completion_tokens: 5,
  });
}

it("settles a dictionary review once in its original project even after a switch", async () => {
  const input = request();
  fetchStub.mockImplementationOnce(async () => {
    input.projectPath = "/other";
    return response("submit_dict_entries", { entries: [{ src: "山", dst: "mountain" }] });
  });
  expect(await draftDictionary(input, "山 mountain")).toContain("mountain");
  verifyAttempt("lore-dictionary");
});

it("meters the metadata proposal before review and keeps missing fields", async () => {
  fetchStub.mockResolvedValueOnce(response("update_lore_metadata", { name: " revised " }));
  expect(await draftMetadata(request(), entity, "body", "")).toMatchObject({
    name: "revised", aliases: [], category: "characters", summary: "summary",
  });
  verifyAttempt("lore-metadata");
});

it("records one facet request and normalizes its output", async () => {
  fetchStub.mockResolvedValueOnce(response("draft_lore_facet", { title: " draft ", mode: "unknown", keys: ["key", 1] }));
  const value = await draftFacet(request(), entity, "", false, { images: [], loreRefs: [], textRefs: [] });
  expect(value).toMatchObject({ title: "draft", mode: "auto", keys: "key" });
  verifyAttempt("lore-facet");
});

it("without a project, only the global ledger receives a receipt", async () => {
  fetchStub.mockResolvedValueOnce(response("submit_dict_entries", { entries: [] }));
  await draftDictionary({ ...request(), projectPath: null }, "text");
  expect(sink.project).not.toHaveBeenCalled();
  expect(sink.global).toHaveBeenCalledOnce();
  expect(sink.global.mock.calls[0][1][USAGE_INSERT_COLUMNS.length]).toBeNull();
});

it("cancelling before dispatch produces no request and no receipt", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(draftDictionary({ ...request(), signal: controller.signal }, "a")).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchStub).not.toHaveBeenCalled();
  expect(sink.project).not.toHaveBeenCalled();
  expect(sink.global).not.toHaveBeenCalled();
});

it("settles one interrupted attempt when cancellation arrives after dispatch", async () => {
  const controller = new AbortController();
  fetchStub.mockImplementationOnce(async () => {
    controller.abort();
    throw new DOMException("Aborted", "AbortError");
  });
  await expect(draftDictionary({ ...request(), signal: controller.signal }, "a")).rejects.toThrow();
  expect(fetchStub).toHaveBeenCalledOnce();
  expect(sink.global).toHaveBeenCalledOnce();
  expect(sink.project).toHaveBeenCalledOnce();
  expect(row(sink.project.mock.calls[0][1])).toMatchObject({ request_count: 0, task: "lore-dictionary" });
});

it("settles each wire attempt once when a missing tool call requires JSON fallback", async () => {
  const json = line({ choices: [{ delta: { content: '{"entries":[]}' }, finish_reason: "stop" }] });
  fetchStub.mockResolvedValueOnce(new Response(report + "data: [DONE]\n\n"))
    .mockResolvedValueOnce(new Response(json + report + "data: [DONE]\n\n"));
  await draftDictionary(request(), "text");
  expect(fetchStub).toHaveBeenCalledTimes(2);
  expect(sink.global).toHaveBeenCalledTimes(2);
  expect(sink.project).toHaveBeenCalledTimes(2);
  const ids = sink.project.mock.calls.map(([, values]) => row(values).request_id);
  expect(new Set(ids).size).toBe(2);
});

it("a transport failure and a deliberate retry have distinct attempt IDs", async () => {
  fetchStub.mockResolvedValueOnce(new Response(report))
    .mockResolvedValueOnce(response("submit_dict_entries", { entries: [] }));
  await expect(draftDictionary(request(), "text")).rejects.toThrow();
  await draftDictionary(request(), "text");
  expect(sink.global).toHaveBeenCalledTimes(2);
  const rows = sink.project.mock.calls.map(([, values]) => row(values));
  expect(rows.map((r) => r.request_count)).toEqual([0, 1]);
  expect(rows[0].request_id).not.toEqual(rows[1].request_id);
});
