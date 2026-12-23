import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compileModelRegistry,
  isModelPackFileName,
  modelRegistryVersion,
  resetModelRegistryForTest,
  setUserModelPackTextsForTest,
  subscribeModelRegistry,
  validateModelPackText,
} from "../modelCatalog";

afterEach(() => {
  resetModelRegistryForTest();
});

const validPack = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    pack: {
      id: "acme-llm",
      vendor: "Acme",
      name: "Acme LLM",
      version: "1.0.0",
    },
    models: [
      { id: "acme-1", type: "multimodal", limits: { contextSize: 128_000, maxOutput: 16_384 } },
    ],
    ...overrides,
  });

describe("validateModelPackText", () => {
  it("accepts a well-formed pack with zero problems", () => {
    const res = validateModelPackText(validPack(), "acme-llm.json");
    expect(res.problems).toEqual([]);
    expect(res.pack?.pack.id).toBe("acme-llm");
    expect(res.pack?.models).toHaveLength(1);
  });

  it("reports fatal errors for invalid JSON, schemaVersion, pack meta, pack id, and missing models", () => {
    expect(validateModelPackText("{bad", "bad.json").problems[0]).toMatchObject({ code: "invalid-json", fatal: true });
    expect(validateModelPackText(JSON.stringify({ schemaVersion: 2 }), "v2.json").problems[0]).toMatchObject({
      code: "unsupported-schema", fatal: true,
    });
    expect(validateModelPackText(JSON.stringify({ schemaVersion: 1, models: [] }), "no-meta.json").problems[0]).toMatchObject({
      code: "missing-pack-meta", fatal: true,
    });
    expect(
      validateModelPackText(validPack({ pack: { id: "../evil", vendor: "X", name: "X", version: "1" } }), "evil.json").problems[0],
    ).toMatchObject({ code: "invalid-pack-id", fatal: true });
    expect(
      validateModelPackText(validPack({ pack: { id: "ok", vendor: "", name: "X", version: "1" } }), "empty-vendor.json").problems[0],
    ).toMatchObject({ code: "missing-pack-meta", fatal: true });
    expect(
      validateModelPackText(validPack({ models: "not-array" }), "bad-models.json").problems[0],
    ).toMatchObject({ code: "missing-models", fatal: true });
  });

  it("degrades gracefully on invalid optional fields, enums, limits, empty matchers, and duplicates", () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      pack: { id: "degrade", vendor: "V", name: "D", version: "1" },
      models: [
        "not-an-object",
        { id: "" },
        {
          id: "m1",
          type: "invalid-type",
          modalities: { input: ["text", "hologram"] },
          limits: { contextSize: -1, maxOutput: 4096.5, readTimeoutMs: 5000 },
          thinking: {
            effortFamily: "openai",
            levels: ["off", "ultra"],
            offSpelling: "bogus",
            wireMap: { bogus: "X", high: "" },
          },
          tools: { strictJsonSchema: "yes", serverTools: ["web_search", "teleport"] },
          sampling: { temperature: 1 },
          image: { dialect: "unknown-dialect", route: "magic", maxRefs: 0, thinkingLevels: ["low", "extreme"] },
          match: { exact: [] },
        },
        { id: "m1", type: "text" },
      ],
    });
    const res = validateModelPackText(raw, "degrade.json");
    expect(res.pack).not.toBeNull();
    expect(res.pack?.models).toHaveLength(1);
    const codes = new Set(res.problems.map((p) => p.code));
    expect(codes.has("invalid-model-entry")).toBe(true);
    expect(codes.has("invalid-enum")).toBe(true);
    expect(codes.has("invalid-limit")).toBe(true);
    expect(codes.has("invalid-field")).toBe(true);
    expect(codes.has("empty-match")).toBe(true);
    expect(codes.has("duplicate-model-id")).toBe(true);
    expect(res.pack?.models[0]).toMatchObject({
      id: "m1",
      modalities: { input: ["text"] },
      limits: { readTimeoutMs: 5000 },
      thinking: { effortFamily: "openai", levels: ["off"] },
      tools: { serverTools: ["web_search"] },
      image: { thinkingLevels: ["low"] },
    });
  });

  it("ignores dotfiles and reserved files in scan filter", () => {
    expect(isModelPackFileName("openai-gpt.json")).toBe(true);
    expect(isModelPackFileName("index.json")).toBe(false);
    expect(isModelPackFileName("schema.json")).toBe(false);
    expect(isModelPackFileName(".catalog-installed.json")).toBe(false);
    expect(isModelPackFileName("notes.md")).toBe(false);
  });
});

describe("compileModelRegistry", () => {
  it("merges defaults into entries with explicit false/array overrides", () => {
    const reg = compileModelRegistry([{
      fileName: "vendor-a.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "vendor-a", vendor: "VendorA", name: "Vendor A", version: "1" },
        defaults: {
          type: "multimodal",
          limits: { contextSize: 200_000, maxOutput: 32_768 },
          tools: { strictJsonSchema: true, serverTools: ["web_search"] },
          thinking: { effortFamily: "openai", levels: ["low", "high"], canDisable: false },
        },
        models: [
          { id: "a-pro" },
          {
            id: "a-lite",
            limits: { maxOutput: 8_192 },
            tools: { strictJsonSchema: false, serverTools: [] },
            thinking: { levels: ["off", "low"], canDisable: true },
          },
        ],
      }),
    }]);

    expect(reg.findPreset("a-pro")).toMatchObject({
      id: "a-pro", vendor: "VendorA", type: "multimodal", contextSize: 200_000, maxOutput: 32_768,
    });
    expect(reg.catalogFact("strictSchemaModel", "a-pro")).toBe(true);
    expect(reg.catalogFact("reasoningOff", "a-pro")).toBe(false);

    expect(reg.catalogFact("maxOutput", "a-lite")).toBe(8_192);
    expect(reg.catalogFact("contextSize", "a-lite")).toBe(200_000);
    expect(reg.catalogFact("strictSchemaModel", "a-lite")).toBeUndefined();
    expect(reg.catalogFact("reasoningOff", "a-lite")).toBeUndefined();
    expect(reg.catalogFact("effortProfile", "a-lite")?.levels).toEqual(["off", "low"]);
  });

  it("enforces safe matcher specificity ordering (exact > boundaryPrefix > prefix > contains)", () => {
    const reg = compileModelRegistry([{
      fileName: "match-test.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "match-test", vendor: "Test", name: "Match Test", version: "1" },
        models: [
          { id: "exact-hit", type: "text", match: { exact: ["gemma-4-special"] }, limits: { maxOutput: 99_999 } },
          { id: "gemma-4-31b", type: "multimodal", match: { prefix: ["gemma-4-31b"] }, limits: { contextSize: 262_144 } },
        ],
        familyFallback: [
          {
            id: "gemma-4-fb",
            match: { boundaryPrefix: ["gemma-4", "gemma4"] },
            limits: { maxOutput: 32_768 },
            thinking: { effortFamily: "gemini", levels: ["off", "high"], offSpelling: "disable" },
          },
          {
            id: "gemma-40-other",
            match: { prefix: ["gemma"] },
            limits: { maxOutput: 8_192 },
          },
          {
            id: "non-reasoning",
            match: { contains: ["non-reasoning"] },
            thinking: { encryptableReasoning: false },
          },
        ],
      }),
    }]);

    expect(reg.catalogFact("maxOutput", "gemma-4-special")).toBe(99_999);
    expect(reg.catalogFact("contextSize", "gemma-4-31b-it")).toBe(262_144);
    expect(reg.catalogFact("maxOutput", "gemma-4-31b-it")).toBe(32_768);
    expect(reg.catalogFact("maxOutput", "gemma4:31b")).toBe(32_768);
    expect(reg.catalogFact("effortProfile", "gemma-40-it")).toBeUndefined();
    expect(reg.catalogFact("maxOutput", "gemma-40-it")).toBe(8_192);
    expect(reg.catalogFact("reasons", "grok-4-fast-non-reasoning")).toBe(false);
    expect(reg.catalogFact("reasons", "grok-4")).toBeUndefined();
  });

  it("supports user pack superseding built-in pack and user model overriding built-in model", () => {
    const builtin = [
      {
        fileName: "pack-a.json",
        text: JSON.stringify({
          schemaVersion: 1,
          pack: { id: "pack-a", vendor: "VA", name: "Pack A", version: "1.0" },
          models: [
            { id: "m-a1", type: "text", limits: { maxOutput: 4_096 } },
            { id: "m-a2", type: "text", limits: { maxOutput: 4_096 } },
          ],
        }),
      },
      {
        fileName: "pack-b.json",
        text: JSON.stringify({
          schemaVersion: 1,
          pack: { id: "pack-b", vendor: "VB", name: "Pack B", version: "1.0" },
          models: [
            { id: "m-b1", type: "text", limits: { contextSize: 64_000, maxOutput: 8_192 } },
          ],
        }),
      },
    ];
    const user = [
      {
        fileName: "pack-a.json",
        text: JSON.stringify({
          schemaVersion: 1,
          pack: { id: "pack-a", vendor: "VA", name: "Pack A User", version: "2.0" },
          models: [
            { id: "m-a1", type: "multimodal", limits: { maxOutput: 16_384 } },
          ],
        }),
      },
      {
        fileName: "custom.json",
        text: JSON.stringify({
          schemaVersion: 1,
          pack: { id: "custom", vendor: "CustomVendor", name: "Custom", version: "1.0" },
          models: [
            { id: "m-b1", type: "multimodal", limits: { contextSize: 256_000, maxOutput: 32_768 } },
            { id: "m-c1", type: "text", limits: { contextSize: 32_000 } },
          ],
        }),
      },
      {
        fileName: "broken.json",
        text: "{not json",
      },
    ];

    const reg = compileModelRegistry(builtin, user);
    // Built-in presets remain untouched.
    expect(reg.builtinPresets.map((p) => p.id)).toEqual(["m-a1", "m-a2", "m-b1"]);
    // Merged presets preserve built-in slot order, with new user models appended.
    expect(reg.presets.map((p) => p.id)).toEqual(["m-a1", "m-b1", "m-c1"]);
    // Pack-level override replaced pack-a entirely.
    expect(reg.findPreset("m-a1")).toMatchObject({ type: "multimodal", maxOutput: 16_384, source: "user", overridesBuiltin: true });
    expect(reg.findPreset("m-a2")).toBeUndefined();
    expect(reg.packs.find((p) => p.id === "pack-a" && p.source === "builtin")?.supersededByUser).toBe(true);
    expect(reg.packs.find((p) => p.id === "pack-a" && p.source === "user")?.overridesBuiltin).toBe(true);
    // Model-level override replaced m-b1 from pack-b and added m-c1.
    expect(reg.findPreset("m-b1")).toMatchObject({
      vendor: "CustomVendor", contextSize: 256_000, maxOutput: 32_768, source: "user", overridesBuiltin: true,
    });
    expect(reg.catalogFact("maxOutput", "m-b1")).toBe(32_768);
    expect(reg.findPreset("m-c1")).toMatchObject({ vendor: "CustomVendor", source: "user" });
    expect(reg.packs.find((p) => p.id === "custom")?.overridesBuiltin).toBe(true);
    // Broken user pack is surfaced in packs + problems without breaking valid packs.
    expect(reg.packs.find((p) => p.fileName === "broken.json")?.failed).toBe(true);
    expect(reg.problems.some((p) => p.fileName === "broken.json" && p.code === "invalid-json")).toBe(true);
  });

  it("supports prefillOnly limits without leaking catalog facts", () => {
    const reg = compileModelRegistry([{
      fileName: "prefill.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "prefill", vendor: "V", name: "P", version: "1" },
        models: [
          { id: "both-po", type: "text", limits: { contextSize: 100_000, maxOutput: 10_000, prefillOnly: true } },
          { id: "ctx-po", type: "text", limits: { contextSize: 100_000, maxOutput: 10_000, prefillOnly: ["contextSize"] } },
        ],
      }),
    }]);
    expect(reg.findPreset("both-po")).toMatchObject({ contextSize: 100_000, maxOutput: 10_000 });
    expect(reg.catalogFact("contextSize", "both-po")).toBeUndefined();
    expect(reg.catalogFact("maxOutput", "both-po")).toBeUndefined();
    expect(reg.findPreset("ctx-po")).toMatchObject({ contextSize: 100_000, maxOutput: 10_000 });
    expect(reg.catalogFact("contextSize", "ctx-po")).toBeUndefined();
    expect(reg.catalogFact("maxOutput", "ctx-po")).toBe(10_000);
  });

  it("notifies subscribers when user packs change via store seam", () => {
    const listener = vi.fn();
    const unsub = subscribeModelRegistry(listener);
    const v0 = modelRegistryVersion();
    const reg = setUserModelPackTextsForTest([{ fileName: "acme-llm.json", text: validPack() }]);
    expect(modelRegistryVersion()).toBeGreaterThan(v0);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(reg.findPreset("acme-1")?.vendor).toBe("Acme");
    unsub();
    resetModelRegistryForTest();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("marks duplicate user pack.id files failed and not overriding built-ins", () => {
    const builtin = [{
      fileName: "pack-a.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "pack-a", vendor: "VA", name: "Pack A", version: "1.0" },
        models: [{ id: "m-a1", type: "text" }],
      }),
    }];
    const user = [
      {
        fileName: "a-first.json",
        text: JSON.stringify({
          schemaVersion: 1,
          pack: { id: "pack-a", vendor: "VA", name: "First", version: "2.0" },
          models: [{ id: "m-a1", type: "multimodal" }],
        }),
      },
      {
        fileName: "a-second.json",
        text: JSON.stringify({
          schemaVersion: 1,
          pack: { id: "pack-a", vendor: "VA", name: "Second", version: "3.0" },
          models: [{ id: "m-a1", type: "vision" }],
        }),
      },
    ];
    const reg = compileModelRegistry(builtin, user);
    expect(reg.findPreset("m-a1")?.type).toBe("multimodal");
    expect(reg.packs.find((p) => p.fileName === "a-first.json")).toMatchObject({ overridesBuiltin: true, failed: false });
    expect(reg.packs.find((p) => p.fileName === "a-second.json")).toMatchObject({ overridesBuiltin: false, failed: true });
    expect(reg.problems.some((p) => p.fileName === "a-second.json" && p.code === "duplicate-model-id")).toBe(true);
  });

  it("gives exact IDs precedence over aliases and user aliases precedence over built-in aliases", () => {
    const builtin = [{
      fileName: "builtin.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "builtin", vendor: "VB", name: "Builtin", version: "1.0" },
        models: [
          { id: "b-one", type: "text", aliases: ["shared-alias", "b-exact-clash"] },
        ],
      }),
    }];
    const user = [{
      fileName: "user.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "user", vendor: "VU", name: "User", version: "1.0" },
        models: [
          { id: "u-one", type: "text", aliases: ["shared-alias"] },
          { id: "b-exact-clash", type: "multimodal" },
          { id: "u-other", type: "text", aliases: ["b-exact-clash"] },
        ],
      }),
    }];
    const reg = compileModelRegistry(builtin, user);
    expect(reg.findPreset("shared-alias")?.id).toBe("u-one");
    expect(reg.findPreset("b-exact-clash")?.id).toBe("b-exact-clash");
    expect(reg.findPreset("b-exact-clash")?.source).toBe("user");
  });

  it("merges byProtocol thinking.category into preset thinkingCategoryByProtocol", () => {
    const reg = compileModelRegistry([{
      fileName: "proto.json",
      text: JSON.stringify({
        schemaVersion: 1,
        pack: { id: "proto", vendor: "VP", name: "Proto", version: "1.0" },
        models: [{
          id: "proto-m1",
          type: "text",
          thinking: { categoryByProtocol: { openai: "deepseek", anthropic: "claude-budget" } },
          byProtocol: {
            anthropic: { thinking: { category: "claude-adaptive" } },
            responses: { thinking: { category: "responses-effort" } },
          },
        }],
      }),
    }]);
    expect(reg.findPreset("proto-m1")?.thinkingCategoryByProtocol).toEqual({
      openai: "deepseek",
      anthropic: "claude-adaptive",
      responses: "responses-effort",
    });
  });
});
