/**
 * Every provider / model / prompt field survives the whole trip:
 *
 *   row write (`*Upsert`) → row read (`list*`) → bundle JSON → `parseConfigBundle`
 *
 * Each of those four steps names its fields by hand, so a field one of them
 * forgets is not rejected — it is silently dropped, and the loss only shows as a
 * request behaving differently on the restored machine. `configTransferModels`
 * and `configTransferPrompts` pin particular fields; this one pins *all* of them.
 *
 * The fixtures are typed `Required<…>`, so adding a field to `Provider`, `Model`
 * or `Prompt` fails `tsc` here until the fixture carries it — and then this test
 * fails until every step does. Values are chosen to survive each parser as-is
 * (no degradation, no clamping, no normalization), so `toEqual` means "nothing
 * was lost", not "something plausible came back".
 */
import { describe, expect, it, vi } from "vitest";
import type { SqlStatement } from "../../sqlTx";
import { isApiStandard, type ApiStandard, type ProtocolFamily } from "../types";

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.0.0-test" }));
vi.mock("../../project", () => ({
  getGlobalDb: async () => ({ execute: async () => {}, select: async () => [] }),
  getGlobalDbPath: async () => "/app-data/config.db",
}));
vi.mock("../../keyStore", () => ({ saveApiKey: async () => {}, loadApiKey: async () => null }));
vi.mock("../../fs/transfer", () => ({
  openTextFileDialog: async () => null,
  saveTextFileDialog: async () => null,
}));

const { listModels, listPrompts, listProviders, modelUpsert, promptUpsert, providerUpsert } =
  await import("../configDb");
const { parseConfigBundle, CONFIG_BACKUP_KIND } = await import("../configTransfer");
const { feeGroupUpsert } = await import("../feeGroupDb");
const { listModelGroups, modelGroupUpsert } = await import("../modelGroupDb");
const { groupSelectionId } = await import("../modelGroups");
type FeeGroup = import("../feeGroup").FeeGroup;
type Provider = import("../configDb").Provider;
type Model = import("../configDb").Model;
type Prompt = import("../configDb").Prompt;
type ImageCaps = import("../configDb").ImageCaps;

/** The row an upsert would store: its column list zipped with its values. */
function rowOf({ sql, values }: SqlStatement): Record<string, unknown> {
  const cols = /\(([^)]*)\)\s*VALUES/i.exec(sql)?.[1].split(",").map((c) => c.trim());
  if (!cols || cols.length !== values.length) {
    throw new Error(`column list and values disagree in: ${sql}`);
  }
  return Object.fromEntries(cols.map((c, i) => [c, values[i]]));
}

/** A db whose every select answers with the rows currently staged. */
const fakeDb = { select: async () => h.rows, execute: async () => {} } as never;

const relayBase = "https://relay.example/custom";
const standardRoutes = {
  openai: ["openai", "https://api.openai.com/v1", true],
  openai_compat: ["openai", relayBase, false],
  openai_responses: ["responses", "https://api.openai.com/v1", true],
  openai_responses_compat: ["responses", relayBase, false],
  gemini: ["gemini", "https://generativelanguage.googleapis.com/v1beta", true],
  gemini_compat: ["gemini", relayBase, false],
  gemini_interactions: ["gemini_interactions", "https://generativelanguage.googleapis.com/v1beta", true],
  gemini_interactions_compat: ["gemini_interactions", relayBase, false],
  anthropic: ["anthropic", "https://api.anthropic.com/v1", true],
  anthropic_compat: ["anthropic", relayBase, false],
  dashscope_compat: ["dashscope", relayBase, false],
} as const satisfies Record<ApiStandard, readonly [ProtocolFamily, string, boolean]>;

function providerRow(apiStandard: unknown, baseUrl: string) {
  return { id: "protocol", name: "Protocol", api_standard: apiStandard, base_url: baseUrl, created_at: 1 };
}

describe("stored provider protocols", () => {
  it.each(Object.entries(standardRoutes))("round-trips %s through the database and backup", async (apiStandard, [family, baseUrl, official]) => {
    expect(isApiStandard(apiStandard)).toBe(true);
    h.rows = [providerRow(apiStandard, baseUrl)];
    const [stored] = await listProviders(fakeDb);
    expect(stored).toMatchObject({ apiStandard, baseUrl, endpoints: [{ family, official }] });
    expect(await throughDb(providerUpsert(stored), listProviders)).toEqual(stored);
    const bundle = parseConfigBundle(JSON.parse(JSON.stringify({
      kind: CONFIG_BACKUP_KIND, version: 4, providers: [stored],
    })), []);
    expect(bundle.providers).toEqual([stored]);
  });

  it.each([["openai", "openai_compat"], ["openai_responses", "openai_responses_compat"],
    ["gemini", "gemini_compat"], ["gemini_interactions", "gemini_interactions_compat"],
    ["anthropic", "anthropic_compat"]])("preserves a relay URL stored under the old %s standard", async (legacy, migrated) => {
    h.rows = [providerRow(legacy, relayBase)];
    const [stored] = await listProviders(fakeDb);
    const bundle = parseConfigBundle({
      kind: CONFIG_BACKUP_KIND, version: 1,
      providers: [{ id: "protocol", name: "Protocol", apiStandard: legacy, baseUrl: relayBase, createdAt: 1 }],
    }, []);
    expect(stored).toMatchObject({ apiStandard: migrated, baseUrl: relayBase });
    expect(bundle.providers).toEqual([stored]);
  });

  it.each(["future_protocol", "constructor", null, 5])("falls back on a database value of %s and skips it in a backup", async (unknown) => {
    expect(isApiStandard(unknown)).toBe(false);
    h.rows = [providerRow(unknown, relayBase)];
    const [stored] = await listProviders(fakeDb);
    expect(stored).toMatchObject({ apiStandard: "openai_compat", baseUrl: relayBase });
    const bundle = parseConfigBundle({
      kind: CONFIG_BACKUP_KIND, version: 4,
      providers: [stored, { ...stored, id: "unknown", apiStandard: unknown }],
    }, []);
    expect(bundle.providers).toEqual([stored]);
  });
});

async function throughDb<T>(stmt: SqlStatement, read: (db: never) => Promise<T[]>): Promise<T> {
  h.rows = [rowOf(stmt)];
  const out = await read(fakeDb);
  return out[0];
}

// Normalized already (flat fields = the primary route's), so `toEqual` means
// nothing was lost rather than something was re-derived. Two routes, one with
// an overridden path and one on the platform's convention (no `path`).
const provider: Required<Provider> = {
  id: "p1",
  defaultFeeGroupId: "fg1",
  name: "Relay",
  baseUrl: "https://relay.example/gemini-v1beta",
  apiStandard: "gemini_compat",
  safetySettings: { HARM_CATEGORY_HARASSMENT: "BLOCK_NONE" },
  authMode: "bearer",
  sortOrder: 3,
  // Not what the address would infer (custom): the stored value must survive.
  platform: "newapi",
  host: "https://relay.example",
  endpoints: [
    {
      family: "gemini", official: false, path: "/gemini-v1beta", authMode: "bearer",
      safetySettings: { HARM_CATEGORY_HARASSMENT: "BLOCK_NONE" },
    },
    { family: "anthropic", official: false, authMode: "both" },
  ],
  upstreamPrefixes: [{ prefix: "[CC量]", upstream: "cc" }, { prefix: "[正向AWSb量]", upstream: "bedrock" }],
  createdAt: 1_700_000_000_000,
};

const caps: Required<ImageCaps> = {
  overrides: { qualities: ["high"], modes: ["ratio", "exact"], pixels: { step: 64 } },
  defaults: { aspect: "3:2", quality: "high", sizingMode: "ratio" },
  options: { stream: true, webSearch: true, responsesModel: "driver", seedreamMode: "group" },
  edit: true,
  dialect: "qwen-image",
  sizes: ["1024x1024", "1328x1328"],
  maxRefs: 3,
  route: "comfyui",
  asyncTask: true,
  comfy: { workflow: '{"3":{"class_type":"KSampler","inputs":{}}}' },
};

/**
 * `fee` 不在这里：它不是一列，是 `listModels` 读出来时按 `feeGroupId` 解析
 * 挂上去的（`attachFees`）。它**不该**跨机器带过去——另一台机器上那个组
 * 可能已经改了价，而这一行的价该由那台机器的组说了算。所以这份夹具只
 * 覆盖真正落库的字段，`fee` 的缺席是断言的一部分。
 */
const model: Required<Omit<Model, "fee">> = {
  retrieval: { format: "openai-embedding", path: "/v1/embeddings" },
  id: "m1",
  feeGroupId: "fg1",
  providerId: "p1",
  modelId: "qwen3.8-max",
  name: "Qwen",
  // Retrieval identity takes precedence for this all-fields persistence fixture.
  type: "embedding",
  priceIn: 1.5,
  priceCachedIn: 0.3,
  priceOut: 6,
  enabled: false,
  prefix: "Be terse.",
  contextSize: 131_072,
  maxOutput: 8192,
  temperature: 0.4,
  probedAt: 1_700_000_000_500,
  probedContextSize: 128_000,
  probedMaxOutput: 16_384,
  reasoningEffort: "high",
  thinkingCategory: "qwen-budget",
  thinkingBudget: 4000,
  serverTools: ["web_search", "web_extractor"],
  structuredOutput: "json_schema",
  pdfInput: true,
  vlHighResolution: true,
  videoInput: true,
  videoFps: 0.5,
  textVerbosity: "low",
  translateFormat: "sakura",
  asrFormat: "dashscope-sync",
  pricePerSecond: 0.00022,
  pricePerImage: 0.04,
  relayUpstream: "anti",
  caps,
  activeRoute: "gemini",
  routes: {
    anthropic: {
      maxOutput: 4096, temperature: 1, reasoningEffort: "low", thinkingCategory: "claude-adaptive",
      thinkingBudget: 2048, structuredOutput: "off", textVerbosity: "high",
      vlHighResolution: true, probedAt: 1_700_000_000_900, probedContextSize: 200_000, probedMaxOutput: 64_000,
    },
  },
};

/** 计费组：整行都要跨机器带过去，价才不会在新机器上变成 0。 */
const feeGroup: Required<FeeGroup> = {
  imageTokenPrices: { input: 10, cache: null, output: 30 },
  id: "fg1",
  name: "即梦 4.0 · 按张",
  vendor: "字节 · 火山方舟",
  billingMode: "spec",
  inputPrice: 5,
  // 0 而不是 null：null 是「没填」，它序列化成 JSON 之后还是 null，而这份
  // 夹具要的是「每个字段都带着一个能被认出来的值」。null 的那一支由
  // feeGroupDb.test.ts 钉。
  cacheInputPrice: 0.5,
  outputPrice: 40,
  requestPrice: 0.04,
  outputUnit: "image",
  outputRates: [{ size: "1K", price: 0.04 }, { size: "2K", quality: "high", seconds: 8, price: 0.1 }],
  inputUnitPrice: 0.01,
  inputFreeUnits: 1,
  sortOrder: 2,
  createdAt: 1_700_000_000_000,
};

const prompt: Required<Prompt> = {
  id: "s1",
  name: "Opening line",
  content: "Start in the middle of the action.",
  scene: "snippet",
  group: "开头",
  useCount: 7,
  lastUsedAt: 1_700_000_001_000,
};

describe("config backup · every field round-trips", () => {
  it("keeps Vertex's official Gemini route after reread and excludes backup API keys", async () => {
    const baseUrl = "https://aiplatform.googleapis.com/v1/projects/writing-cloud/locations/global/publishers/google";
    const vertex: Provider = {
      id: "vertex", name: "Vertex AI", baseUrl, platform: "vertex-service-account", host: "",
      apiStandard: "gemini", createdAt: 1,
      endpoints: [{ family: "gemini", official: true, path: baseUrl }],
    };
    const saved = await throughDb(providerUpsert(vertex), listProviders);
    expect(saved).toMatchObject(vertex);
    h.rows = [{ ...rowOf(providerUpsert(vertex)), platform: "vertex" }];
    const [preview] = await listProviders(fakeDb);
    expect(preview).toMatchObject(vertex);
    const bundle = parseConfigBundle({
      kind: CONFIG_BACKUP_KIND, version: 3,
      providers: [{ ...saved, platform: "vertex", apiKey: "ignored" }],
    }, []);
    expect(bundle.providers[0]).toMatchObject(vertex);
    expect(bundle.providers[0]).not.toHaveProperty("apiKey");
  });

  it("keeps Express on its single official route in the DB and backup without moving a credential", async () => {
    const baseUrl = "https://aiplatform.googleapis.com/v1/publishers/google";
    const express: Provider = {
      id: "express", name: "Vertex Express", baseUrl, platform: "vertex-express", host: "",
      apiStandard: "gemini", createdAt: 1,
      endpoints: [{ family: "gemini", official: true, path: baseUrl }],
    };
    const saved = await throughDb(providerUpsert(express), listProviders);
    expect(saved).toMatchObject(express);
    const bundle = parseConfigBundle({
      kind: CONFIG_BACKUP_KIND, version: 4,
      providers: [{ ...saved, apiKey: "ignored", endpoints: [
        { family: "gemini_interactions", official: true },
        { family: "gemini", official: true, path: "https://wrong.example" },
      ] }],
    }, []);
    expect(bundle.providers[0]).toMatchObject(express);
    expect(bundle.providers[0]).not.toHaveProperty("apiKey");
  });

  it("through the config database and back out", async () => {
    expect(await throughDb(providerUpsert(provider), listProviders)).toEqual(provider);
    expect(await throughDb(modelUpsert(model, "restored"), (db) => listModels(db))).toEqual(model);
    expect(await throughDb(promptUpsert(prompt), listPrompts)).toEqual(prompt);
  });

  it("through a backup bundle and its parser", async () => {
    const fromDb = {
      provider: await throughDb(providerUpsert(provider), listProviders),
      model: await throughDb(modelUpsert(model, "restored"), (db) => listModels(db)),
      prompt: await throughDb(promptUpsert(prompt), listPrompts),
    };
    // Serialized, because that is what the file and the envelope both carry:
    // a field that only exists as `undefined` never reaches the other machine.
    const wire = JSON.parse(JSON.stringify({
      kind: CONFIG_BACKUP_KIND,
      version: 3,
      providers: [fromDb.provider],
      models: [fromDb.model],
      prompts: [fromDb.prompt],
      feeGroups: [feeGroup],
      prefs: [],
    }));
    const parsed = parseConfigBundle(wire, []);

    expect(parsed.providers).toEqual([provider]);
    expect(parsed.models).toEqual([model]);
    expect(parsed.prompts).toEqual([prompt]);
    expect(parsed.feeGroups).toEqual([feeGroup]);
  });

  it("keeps grouped selections and ordered member IDs across a v4 backup", async () => {
    const group = { id: "g1", name: "Writing", memberIds: ["missing", model.id, "backup"] };
    const prefs = [["ai:activeModelId", groupSelectionId(group.id)]];
    const stored = await throughDb(modelGroupUpsert(group), listModelGroups);
    expect(stored).toEqual(group);

    const parsed = parseConfigBundle(JSON.parse(JSON.stringify({
      kind: CONFIG_BACKUP_KIND, version: 4, modelGroups: [stored], prefs,
    })), []);

    expect(parsed.modelGroups).toEqual([group]);
    expect(parsed.prefs).toEqual(prefs);
    expect(parsed.legacyPrices).toBe(false);
    expect(parseConfigBundle({ kind: CONFIG_BACKUP_KIND, version: 3, prefs }, []).modelGroups).toEqual([]);
  });

  it.each(["openai-embedding", "ollama-embedding", "dashscope-multimodal-embedding", "cohere-rerank", "dashscope-rerank"] as const)("upgrades legacy %s through both DB and backup readers", async (format) => {
    const legacy = { ...model, type: "text" as const, asrFormat: undefined,
      retrieval: { format, path: "/custom", queryPrefix: "query: " } };
    const expected = { ...legacy, type: (format === "cohere-rerank" || format === "dashscope-rerank") ? "rerank" : "embedding" };
    expect(await throughDb(modelUpsert(legacy, "restored"), (db) => listModels(db))).toEqual(expected);
    const parsed = parseConfigBundle(JSON.parse(JSON.stringify({
      kind: CONFIG_BACKUP_KIND, version: 3, providers: [provider], models: [legacy], prompts: [], feeGroups: [feeGroup],
    })), []);
    expect(parsed.models).toEqual([expected]);
  });

  it("writes back the same rows the restore read", async () => {
    // Closing the loop on the restore side: what `applyConfigImport` hands to
    // the transaction is the same statement the original row came from.
    const parsed = parseConfigBundle(JSON.parse(JSON.stringify({
      kind: CONFIG_BACKUP_KIND,
      version: 3,
      providers: [provider],
      models: [model],
      prompts: [prompt],
      feeGroups: [feeGroup],
    })), []);
    expect(providerUpsert(parsed.providers[0])).toEqual(providerUpsert(provider));
    expect(modelUpsert(parsed.models[0], "restored")).toEqual(modelUpsert(model, "restored"));
    expect(promptUpsert(parsed.prompts[0])).toEqual(promptUpsert(prompt));
    expect(feeGroupUpsert(parsed.feeGroups[0])).toEqual(feeGroupUpsert(feeGroup));
  });
});

/**
 * `fee_migrated` 不在 `Model` 上，上面的往返测试看不见它——而它正是会被悄悄
 * 写丢的那一列：`INSERT OR REPLACE` 删了旧行再插，列清单里没有的列回到默认值
 * （这一列没有默认值，就是 NULL），下次启动迁移就按旧价重新归组。
 */
describe("modelUpsert · fee_migrated", () => {
  const valuesOf = (sql: string) => sql.slice(sql.indexOf("VALUES"));

  it.each(["local", "restored", "legacy"] as const)("%s：列清单、占位符、values 三者等长", (pricing) => {
    for (const m of [model, { ...model, feeGroupId: undefined }]) {
      const { sql, values } = modelUpsert(m, pricing);
      expect(valuesOf(sql).match(/\?/g)).toHaveLength(values.length);
      expect(Object.keys(rowOf({ sql, values }))).toHaveLength(values.length);
    }
  });

  it("v3 还原的盖章，v2 还原的强制留 NULL", () => {
    expect(rowOf(modelUpsert(model, "restored")).fee_migrated).toBe(1);
    expect(rowOf(modelUpsert(model, "legacy")).fee_migrated).toBeNull();
    expect(valuesOf(modelUpsert(model, "legacy").sql)).not.toMatch(/SELECT/);
  });

  it("v3 还原里主动不绑组的模型也盖章——否则迁移会按旧价把它绑回去", () => {
    const stmt = modelUpsert({ ...model, feeGroupId: undefined }, "restored");
    expect(rowOf(stmt)).toMatchObject({ fee_group_id: null, fee_migrated: 1 });
    expect(valuesOf(stmt.sql)).not.toMatch(/SELECT/);
  });

  it("本机保存一个绑了组的模型：盖章", () => {
    expect(rowOf(modelUpsert(model, "local")).fee_migrated).toBe(1);
  });

  it("本机保存一个没绑组的模型：沿用这一行原来的标记，不替没跑完的迁移盖章", () => {
    const stmt = modelUpsert({ ...model, feeGroupId: undefined }, "local");
    // 最后一个值是子查询要的 id，不是一个标记。
    expect(valuesOf(stmt.sql)).toMatch(/\(SELECT fee_migrated FROM models WHERE id = \?\)\)\s*$/);
    expect(stmt.values[stmt.values.length - 1]).toBe(model.id);
  });
});
