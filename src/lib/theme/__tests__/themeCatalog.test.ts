import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_RECORD_FILE,
  ThemeCatalogError,
  classifyThemeStatus,
  clearCatalogCache,
  fetchThemeCatalog,
  installCatalogTheme,
  inspectCatalogStates,
  parseCatalogIndex,
  removeCatalogTheme,
  sha256Hex,
  type CatalogTheme,
} from "../catalog";

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock("../../http", () => ({ fetch: mockFetch }));

const files = new Map<string, string>();
const mockFileio = vi.hoisted(() => ({
  fileExists: vi.fn(async (p: string) => files.has(p)),
  readFile: vi.fn(async (p: string) => {
    const v = files.get(p);
    if (v === undefined) throw new Error(`ENOENT: ${p}`);
    return v;
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    files.set(p, content);
  }),
  renamePath: vi.fn(async (from: string, to: string) => {
    const v = files.get(from);
    if (v === undefined) throw new Error(`ENOENT: ${from}`);
    files.set(to, v);
    files.delete(from);
  }),
  removeFile: vi.fn(async (p: string) => {
    files.delete(p);
  }),
}));
vi.mock("../../fs/fileio", () => mockFileio);

vi.mock("../scan", () => ({
  themesDir: vi.fn(async () => "/app-data/themes"),
  ensureThemesDir: vi.fn(async () => "/app-data/themes"),
}));

const sampleCss = `:root {\n  --theme-name: Sample;\n  --theme-kind: markdown;\n  --theme-extends: clean;\n  --theme-version: 2;\n}\n`;
const sampleBytes = new TextEncoder().encode(sampleCss);

async function makeTheme(overrides: Partial<CatalogTheme> = {}): Promise<CatalogTheme> {
  const hash = await sha256Hex(sampleBytes);
  return {
    id: "sample-theme",
    file: "sample-theme.css",
    kind: "markdown",
    extends: "clean",
    name: "Sample",
    desc: { zh: "样例", en: "Sample theme" },
    version: "2",
    sha256: hash,
    size: sampleBytes.length,
    ...overrides,
  };
}

describe("theme catalog", () => {
  beforeEach(() => {
    files.clear();
    clearCatalogCache();
    vi.clearAllMocks();
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parseCatalogIndex validates schemaVersion and filters reserved ids", async () => {
    const valid = await makeTheme();
    const reservedUi = await makeTheme({ id: "paper", file: "paper.css", kind: "ui", scheme: "light", extends: "paper" });
    const reservedMd = await makeTheme({ id: "clean", file: "clean.css", kind: "markdown" });
    const reservedContent = await makeTheme({ id: "morandi-content-light", file: "morandi-content-light.css", kind: "markdown-color", scheme: "light" });
    const parsed = parseCatalogIndex({
      schemaVersion: 1,
      themes: [valid, reservedUi, reservedMd, reservedContent],
    });
    expect(parsed.themes.map((t) => t.id)).toEqual(["sample-theme"]);
    expect(() => parseCatalogIndex({ schemaVersion: 2, themes: [] })).toThrow(ThemeCatalogError);
  });

  it("classifyThemeStatus distinguishes available, installed, update and modified", () => {
    const remote = { sha256: "aaa" };
    expect(classifyThemeStatus(remote, undefined, undefined)).toBe("available");
    expect(classifyThemeStatus(remote, "aaa", undefined)).toBe("installed");
    expect(classifyThemeStatus(remote, "bbb", { sha256: "bbb" })).toBe("update");
    expect(classifyThemeStatus(remote, "ccc", { sha256: "bbb" })).toBe("modified");
    expect(classifyThemeStatus(remote, "ccc", undefined)).toBe("modified");
  });

  it("fetchThemeCatalog falls back across mirrors and respects cache / bypassCache", async () => {
    const theme = await makeTheme();
    const body = JSON.stringify({ schemaVersion: 1, themes: [theme] });
    mockFetch
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(new Response(body, { status: 200 }));

    const first = await fetchThemeCatalog();
    expect(first.themes).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][2]).toBe("themes");

    // Cached inside session
    const cached = await fetchThemeCatalog();
    expect(cached.themes).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Explicit check bypasses cache
    mockFetch.mockResolvedValueOnce(new Response(body, { status: 200 }));
    await fetchThemeCatalog({ bypassCache: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[2][0]).toContain("raw.githubusercontent.com");
  });

  it("fetchThemeCatalog aborts immediately on privacy refusal without trying fallbacks", async () => {
    mockFetch.mockRejectedValueOnce(new Error("PRIVACY_CONSENT_REQUIRED: denied"));
    await expect(fetchThemeCatalog({ bypassCache: true })).rejects.toMatchObject({
      code: "privacy",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("installCatalogTheme verifies integrity, writes atomically and records install metadata", async () => {
    const theme = await makeTheme();
    mockFetch.mockResolvedValueOnce(new Response(sampleBytes, { status: 200 }));
    await installCatalogTheme(theme);

    const cssPath = "/app-data/themes/sample-theme.css";
    expect(files.get(cssPath)).toBe(sampleCss);
    expect(mockFileio.renamePath).toHaveBeenCalled();

    const recordRaw = files.get(`/app-data/themes/${CATALOG_RECORD_FILE}`);
    expect(recordRaw).toBeTruthy();
    const record = JSON.parse(recordRaw!);
    expect(record["sample-theme"]).toMatchObject({
      version: "2",
      sha256: theme.sha256,
    });

    const states = await inspectCatalogStates([theme]);
    expect(states["sample-theme"].status).toBe("installed");

    const newer = await makeTheme({ version: "3", sha256: "f".repeat(64) });
    const updateStates = await inspectCatalogStates([newer]);
    expect(updateStates["sample-theme"].status).toBe("update");
  });

  it("installCatalogTheme rejects tampered bytes and reserved ids", async () => {
    const theme = await makeTheme();
    const tampered = new TextEncoder().encode(sampleCss + "/* tampered */");
    mockFetch
      .mockResolvedValueOnce(new Response(tampered, { status: 200 }))
      .mockResolvedValueOnce(new Response(tampered, { status: 200 }))
      .mockResolvedValueOnce(new Response(tampered, { status: 200 }));

    await expect(installCatalogTheme(theme)).rejects.toMatchObject({ code: "integrity" });
    expect(files.has("/app-data/themes/sample-theme.css")).toBe(false);

    const reserved = await makeTheme({ id: "paper", file: "paper.css", kind: "ui", scheme: "light" });
    await expect(installCatalogTheme(reserved)).rejects.toMatchObject({ code: "invalid" });
  });

  it("removeCatalogTheme deletes the css file and removes its record", async () => {
    const theme = await makeTheme();
    mockFetch.mockResolvedValueOnce(new Response(sampleBytes, { status: 200 }));
    await installCatalogTheme(theme);
    await removeCatalogTheme(theme.id);
    expect(files.has("/app-data/themes/sample-theme.css")).toBe(false);
    const record = JSON.parse(files.get(`/app-data/themes/${CATALOG_RECORD_FILE}`)!);
    expect(record[theme.id]).toBeUndefined();
  });

  it("parseCatalogIndex rejects entries whose file does not match id", async () => {
    const mismatched = await makeTheme({ id: "alpha", file: "beta.css" });
    const valid = await makeTheme({ id: "gamma", file: "gamma.css" });
    const parsed = parseCatalogIndex({ schemaVersion: 1, themes: [mismatched, valid] });
    expect(parsed.themes.map((t) => t.id)).toEqual(["gamma"]);
  });

  it("concurrent installCatalogTheme calls preserve both entries in catalog records", async () => {
    const first = await makeTheme({ id: "alpha", file: "alpha.css" });
    const second = await makeTheme({ id: "beta", file: "beta.css" });
    mockFetch.mockImplementation(async () => new Response(sampleBytes, { status: 200 }));

    await Promise.all([installCatalogTheme(first), installCatalogTheme(second)]);

    const record = JSON.parse(files.get(`/app-data/themes/${CATALOG_RECORD_FILE}`)!);
    expect(Object.keys(record).sort()).toEqual(["alpha", "beta"]);
    expect(record.alpha.sha256).toBe(first.sha256);
    expect(record.beta.sha256).toBe(second.sha256);
  });

  it("installCatalogTheme cleans up temp .part file when renamePath fails", async () => {
    const theme = await makeTheme();
    mockFetch.mockResolvedValueOnce(new Response(sampleBytes, { status: 200 }));
    mockFileio.renamePath.mockRejectedValueOnce(new Error("rename failed"));

    await expect(installCatalogTheme(theme)).rejects.toMatchObject({ code: "disk" });
    expect([...files.keys()].filter((k) => k.endsWith(".part"))).toEqual([]);
    expect(files.has("/app-data/themes/sample-theme.css")).toBe(false);
  });
});
