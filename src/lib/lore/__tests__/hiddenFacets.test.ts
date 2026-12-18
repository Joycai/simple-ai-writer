import { describe, it, expect, beforeEach, vi } from "vitest";

const files = new Map<string, string>();

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: (
    cmd: string,
    args: { dir: string; files: { file: string; expected: string | null; content: string | null; remove?: boolean }[] },
  ) => {
    if (cmd !== "fs_publish_lore_batch") throw new Error(cmd);
    if (args.files.some((f) => (files.get(args.dir + "/" + f.file) ?? null) !== f.expected)) return false;
    for (const f of args.files) {
      const path = args.dir + "/" + f.file;
      if (f.remove) files.delete(path);
      else if (f.content !== null) files.set(path, f.content);
    }
    return true;
  },
}));

vi.mock("../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => {
    const val = files.get(p);
    if (val === undefined) throw new Error(`ENOENT: ${p}`);
    return val;
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    files.set(p, content);
  }),
  writeBinaryFile: vi.fn(),
  readDir: vi.fn(async () => []),
  makeDir: vi.fn(async () => {}),
  fileExists: vi.fn(async (p: string) => files.has(p)),
  projectFileLock: vi.fn(async () => true),
  renamePath: vi.fn(),
  removeFile: vi.fn(),
}));

import {
  formatHiddenFacetHeading,
  isHiddenFacetImageIsolated,
  isHiddenFacetIsolated,
  parseFacetMeta,
  saveFacetFile,
  serializeFacetFrontmatter,
  type HiddenFacetAccess,
} from "..";

const A_DIR = "/proj/.ai-writer/lore/characters/alice";
const B_DIR = "/proj/.ai-writer/lore/characters/bob";

describe("hidden facets serialization & carry-through", () => {
  beforeEach(() => {
    files.clear();
  });

  it("round-trips hidden and hiddenNote while omitting them when hidden is unset", () => {
    const pubYaml = serializeFacetFrontmatter({
      title: "公开履历",
      slot: null,
      keys: ["履历"],
      group: null,
      priority: 0,
      mode: "auto",
    });
    expect(pubYaml).not.toContain("hidden:");
    expect(pubYaml).not.toContain("hidden_note:");
    const pubParsed = parseFacetMeta(`${pubYaml}\n正文`, "public.md");
    expect(pubParsed?.hidden).toBeUndefined();
    expect(pubParsed?.hiddenNote).toBeUndefined();

    const secretYaml = serializeFacetFrontmatter({
      title: "真实性别",
      slot: null,
      keys: ["女儿身", "女扮男装"],
      group: null,
      priority: 0,
      mode: "always",
      hidden: true,
      hiddenNote: "仅老管家知情；除非重伤或拿到信物否则绝不透露",
    });
    expect(secretYaml).toContain("hidden: true");
    expect(secretYaml).toContain("hiddenNote:");
    const secretParsed = parseFacetMeta(`${secretYaml}\n男装之下实为女子。`, "secret.md");
    expect(secretParsed).toMatchObject({
      title: "真实性别",
      mode: "always",
      hidden: true,
      hiddenNote: "仅老管家知情；除非重伤或拿到信物否则绝不透露",
    });

    const snakeParsed = parseFacetMeta(
      `---\nfacet: "别名暗线"\nkeys: []\nhidden: true\nhidden_note: "拿证据才承认"\n---\n正文`,
      "snake.md",
    );
    expect(snakeParsed).toMatchObject({
      hidden: true,
      hiddenNote: "拿证据才承认",
    });
  });

  it("saveFacetFile preserves existing hidden and hiddenNote when omitted in incoming meta", async () => {
    const initialYaml = serializeFacetFrontmatter({
      title: "秘密",
      slot: null,
      keys: ["秘密"],
      group: null,
      priority: 0,
      mode: "auto",
      hidden: true,
      hiddenNote: "仅知情人知道",
    });
    const prevRaw = `${initialYaml}\n旧正文`;
    files.set(`${A_DIR}/secret.md`, prevRaw);

    await saveFacetFile(
      A_DIR,
      "secret.md",
      { title: "秘密", keys: ["秘密"], group: null, priority: 0, mode: "auto" },
      "改写后的正文",
      prevRaw,
    );

    const written = files.get(`${A_DIR}/secret.md`)!;
    const meta = parseFacetMeta(written, "secret.md");
    expect(meta?.hidden).toBe(true);
    expect(meta?.hiddenNote).toBe("仅知情人知道");
    expect(written).toContain("改写后的正文");
  });
});

describe("hidden facet & image isolation predicates", () => {
  const accessBob: HiddenFacetAccess = {
    primaryDirPath: B_DIR,
    allowedFacets: new Set([`${A_DIR}#confidant.md`]),
  };

  it("isHiddenFacetIsolated isolates only foreign hidden facets without confidant binding", () => {
    // Writing / narrator mode (access = undefined): nothing isolated
    expect(isHiddenFacetIsolated(A_DIR, { file: "secret.md", hidden: true }, undefined)).toBe(false);
    // Public facet: never isolated
    expect(isHiddenFacetIsolated(A_DIR, { file: "public.md", hidden: false }, accessBob)).toBe(false);
    // Own entry's hidden facet: visible to self
    expect(isHiddenFacetIsolated(B_DIR, { file: "my-secret.md", hidden: true }, accessBob)).toBe(false);
    // Foreign hidden facet without binding: isolated
    expect(isHiddenFacetIsolated(A_DIR, { file: "secret.md", hidden: true }, accessBob)).toBe(true);
    // Foreign hidden facet explicitly bound as confidant: visible
    expect(isHiddenFacetIsolated(A_DIR, { file: "confidant.md", hidden: true }, accessBob)).toBe(false);
    // Explicitly denied facets override both public and own-entry visibility
    const deniedAccess: HiddenFacetAccess = {
      ...accessBob,
      deniedFacets: new Set([`${A_DIR}#public.md`.toLowerCase(), `${B_DIR}#my-secret.md`.toLowerCase()]),
    };
    expect(isHiddenFacetIsolated(A_DIR, { file: "public.md", hidden: false }, deniedAccess)).toBe(true);
    expect(isHiddenFacetIsolated(B_DIR, { file: "my-secret.md", hidden: true }, deniedAccess)).toBe(true);
  });

  it("isHiddenFacetImageIsolated isolates only images exclusively linked to isolated hidden facets", () => {
    const alice = {
      dirPath: A_DIR,
      facets: [
        { file: "public.md", title: "公开", slot: null, keys: [], group: null, priority: 0, mode: "auto" as const, charCount: 10, imageIds: ["shared", "pub-only"] },
        { file: "secret.md", title: "秘密", slot: null, keys: [], group: null, priority: 0, mode: "auto" as const, charCount: 10, hidden: true, imageIds: ["secret-only", "shared"] },
        { file: "confidant.md", title: "线人可知", slot: null, keys: [], group: null, priority: 0, mode: "auto" as const, charCount: 10, hidden: true, imageIds: ["confidant-only"] },
      ],
    };

    expect(isHiddenFacetImageIsolated(alice, { id: "secret-only" }, accessBob)).toBe(true);
    expect(isHiddenFacetImageIsolated(alice, { id: "shared" }, accessBob)).toBe(false);
    expect(isHiddenFacetImageIsolated(alice, { id: "pub-only" }, accessBob)).toBe(false);
    expect(isHiddenFacetImageIsolated(alice, { id: "unlinked" }, accessBob)).toBe(false);
    expect(isHiddenFacetImageIsolated(alice, { id: "confidant-only" }, accessBob)).toBe(false);
    expect(isHiddenFacetImageIsolated(alice, { id: "secret-only" }, undefined)).toBe(false);
  });

  it("formatHiddenFacetHeading renders heading and secrecy rule cleanly", () => {
    expect(formatHiddenFacetHeading("外貌", { hidden: false })).toEqual({
      heading: "外貌",
      ruleLine: null,
    });
    const res = formatHiddenFacetHeading("真实身份", { hidden: true, hiddenNote: "仅自己知道" });
    expect(res.heading).toContain("真实身份");
    expect(res.heading).toMatch(/\[(隐藏信息|Hidden Info)\]/);
    expect(res.ruleLine).toMatch(/^> \[(保密条件|Secrecy rule)\] 仅自己知道$/);
  });
});
