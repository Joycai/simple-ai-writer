import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockFetch = vi.hoisted(() => vi.fn());
const mockFs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: [] as string[],
  renames: [] as [string, string][],
  removes: [] as string[],
}));

vi.mock("../../http", () => ({ fetch: mockFetch }));
vi.mock("@tauri-apps/api/path", () => ({ appDataDir: async () => "/appdata" }));
vi.mock("../../fs/fileio", () => ({
  fileExists: async (p: string) => p === "/appdata/models" || mockFs.files.has(p),
  makeDir: async () => {},
  readDir: async (dir: string) => {
    const out: { name: string; path: string; isDirectory: boolean }[] = [];
    for (const key of mockFs.files.keys()) {
      if (!key.startsWith(`${dir}/`)) continue;
      const name = key.slice(dir.length + 1);
      if (name.includes("/")) continue;
      out.push({ name, path: key, isDirectory: false });
    }
    return out;
  },
  readFile: async (p: string) => {
    const v = mockFs.files.get(p);
    if (v === undefined) throw new Error(`ENOENT: ${p}`);
    return v;
  },
  writeFile: async (p: string, content: string) => {
    mockFs.writes.push(p);
    mockFs.files.set(p, content);
  },
  renamePath: async (from: string, to: string) => {
    mockFs.renames.push([from, to]);
    const v = mockFs.files.get(from);
    if (v === undefined) throw new Error(`ENOENT: ${from}`);
    mockFs.files.set(to, v);
    mockFs.files.delete(from);
  },
  removeFile: async (p: string) => {
    mockFs.removes.push(p);
    mockFs.files.delete(p);
  },
}));

import {
  MODEL_CATALOG_RECORD_FILE,
  ModelCatalogError,
  classifyModelPackStatus,
  clearModelCatalogCache,
  currentModelRegistry,
  exportModelPackTemplate,
  fetchModelCatalog,
  installCatalogModelPack,
  parseModelCatalogIndex,
  removeCatalogModelPack,
  resetModelRegistryForTest,
  resetModelsDirCacheForTest,
  sha256Hex,
  type CatalogModelPack,
} from "../modelCatalog";

const encoder = new TextEncoder();

async function makePackItem(id: string, text: string, version = "2.0.0"): Promise<CatalogModelPack> {
  const bytes = encoder.encode(text);
  return {
    id,
    file: `${id}.json`,
    vendor: "Acme",
    name: `Pack ${id}`,
    version,
    modelCount: 1,
    size: bytes.length,
    sha256: await sha256Hex(bytes),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  mockFs.files.clear();
  mockFs.writes = [];
  mockFs.renames = [];
  mockFs.removes = [];
  mockFetch.mockReset();
  clearModelCatalogCache();
  resetModelsDirCacheForTest();
  resetModelRegistryForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetModelRegistryForTest();
});

describe("classifyModelPackStatus (5 states)", () => {
  const remote = { sha256: "a".repeat(64) };
  const other = "b".repeat(64);

  it("handles builtin-current, available, installed, update, and modified", () => {
    expect(classifyModelPackStatus(remote, undefined, remote.sha256, undefined)).toBe("builtin-current");
    expect(classifyModelPackStatus(remote, undefined, other, undefined)).toBe("update");
    expect(classifyModelPackStatus(remote, undefined, undefined, undefined)).toBe("available");
    expect(classifyModelPackStatus(remote, remote.sha256, other, undefined)).toBe("installed");
    expect(classifyModelPackStatus(remote, other, undefined, { sha256: other })).toBe("update");
    expect(classifyModelPackStatus(remote, other, undefined, undefined)).toBe("modified");
    expect(classifyModelPackStatus(remote, other, undefined, { sha256: "c".repeat(64) })).toBe("modified");
  });
});

describe("parseModelCatalogIndex", () => {
  it("allows built-in pack IDs and drops unsafe or malformed entries", () => {
    const validSha = "0".repeat(64);
    const parsed = parseModelCatalogIndex({
      schemaVersion: 1,
      packs: [
        { id: "openai-gpt", file: "openai-gpt.json", vendor: "OpenAI", name: "GPT", version: "2.0.0", modelCount: 10, size: 123, sha256: validSha.toUpperCase() },
        { id: "../evil", file: "../evil.json", vendor: "X", name: "X", version: "1", modelCount: 1, size: 10, sha256: validSha },
        { id: "mismatch", file: "other.json", vendor: "X", name: "X", version: "1", modelCount: 1, size: 10, sha256: validSha },
        { id: "bad-sha", file: "bad-sha.json", vendor: "X", name: "X", version: "1", modelCount: 1, size: 10, sha256: "xyz" },
      ],
    });
    expect(parsed.packs).toHaveLength(1);
    expect(parsed.packs[0].id).toBe("openai-gpt");
    expect(parsed.packs[0].sha256).toBe(validSha);
  });
});

describe("remote model catalog sync", () => {
  it("falls back across mirrors and uses privacy purpose 'models'", async () => {
    const validSha = "0".repeat(64);
    const body = JSON.stringify({
      schemaVersion: 1,
      packs: [{ id: "acme", file: "acme.json", vendor: "Acme", name: "Acme", version: "1.0.0", modelCount: 1, size: 100, sha256: validSha }],
    });
    mockFetch
      .mockResolvedValueOnce(new Response("err", { status: 502 }))
      .mockResolvedValueOnce(new Response(body, { status: 200 }));
    const index = await fetchModelCatalog();
    expect(index.packs).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][2]).toBe("models");
  });

  it("propagates privacy consent rejection as ModelCatalogError('privacy')", async () => {
    mockFetch.mockRejectedValueOnce(new Error("PRIVACY_CONSENT_REQUIRED: blocked"));
    await expect(fetchModelCatalog()).rejects.toMatchObject({ name: "ModelCatalogError", code: "privacy" });
  });

  it("rejects integrity mismatches (size or sha256)", async () => {
    const text = JSON.stringify({
      schemaVersion: 1,
      pack: { id: "acme", vendor: "Acme", name: "Acme", version: "1.0.0" },
      models: [{ id: "acme-1", type: "text" }],
    });
    const item = await makePackItem("acme", text);
    mockFetch.mockImplementation(async () => new Response(text + " ", { status: 200 }));
    await expect(installCatalogModelPack(item)).rejects.toMatchObject({ code: "integrity" });
    expect(mockFs.renames).toHaveLength(0);
  });

  it("rejects schema-invalid or mismatched pack.id even when sha256 matches", async () => {
    const badText = JSON.stringify({
      schemaVersion: 1,
      pack: { id: "wrong-id", vendor: "Acme", name: "Acme", version: "1.0.0" },
      models: [{ id: "acme-1", type: "text" }],
    });
    const item = await makePackItem("acme", badText);
    mockFetch.mockResolvedValueOnce(new Response(badText, { status: 200 }));
    await expect(installCatalogModelPack(item)).rejects.toBeInstanceOf(ModelCatalogError);
    expect(mockFs.files.size).toBe(0);
  });

  it("writes atomically via .part + rename, updates record, refreshes registry, and restores built-in on remove", async () => {
    const overrideText = JSON.stringify({
      schemaVersion: 1,
      pack: { id: "google-gemma", vendor: "Google", name: "Gemma 4 Override", version: "9.9.9" },
      models: [{ id: "gemma-4-31b-it", type: "multimodal", limits: { contextSize: 524_288, maxOutput: 65_536 } }],
    });
    const item = await makePackItem("google-gemma", overrideText, "9.9.9");
    mockFetch.mockResolvedValueOnce(new Response(overrideText, { status: 200 }));

    await installCatalogModelPack(item);
    expect(mockFs.writes.some((p) => p.endsWith(".part"))).toBe(true);
    expect(mockFs.renames.some(([, to]) => to === "/appdata/models/google-gemma.json")).toBe(true);
    const records = JSON.parse(mockFs.files.get(`/appdata/models/${MODEL_CATALOG_RECORD_FILE}`)!);
    expect(records["google-gemma"].version).toBe("9.9.9");
    expect(currentModelRegistry().findPreset("gemma-4-31b-it")?.contextSize).toBe(524_288);

    await removeCatalogModelPack("google-gemma");
    expect(mockFs.files.has("/appdata/models/google-gemma.json")).toBe(false);
    expect(currentModelRegistry().findPreset("gemma-4-31b-it")?.contextSize).toBe(262_144);
  });

  it("exports either a built-in pack or a valid starter template", () => {
    const starter = exportModelPackTemplate();
    expect(JSON.parse(starter).schemaVersion).toBe(1);
    const builtin = exportModelPackTemplate("google-gemma");
    expect(JSON.parse(builtin).pack.id).toBe("google-gemma");
  });
});
