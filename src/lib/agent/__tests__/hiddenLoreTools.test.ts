import { beforeEach, describe, expect, it, vi } from "vitest";

const fs = new Map<string, string>();

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: (
    cmd: string,
    args: { dir: string; files: { file: string; expected: string | null; content: string | null; remove?: boolean }[] },
  ) => {
    if (cmd !== "fs_publish_lore_batch") throw new Error(cmd);
    if (args.files.some((f) => (fs.get(args.dir + "/" + f.file) ?? null) !== f.expected)) return false;
    for (const f of args.files) {
      const path = args.dir + "/" + f.file;
      if (f.remove) fs.delete(path);
      else if (f.content !== null) fs.set(path, f.content);
    }
    return true;
  },
}));

vi.mock("../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => {
    if (!fs.has(p)) throw new Error(`ENOENT: ${p}`);
    return fs.get(p)!;
  }),
  writeFile: vi.fn(async (p: string, c: string) => void fs.set(p, c)),
  appendFile: vi.fn(async (p: string, c: string) => void fs.set(p, (fs.get(p) ?? "") + c)),
  readBinaryFile: vi.fn(async (p: string) => {
    if (!fs.has(p)) throw new Error(`ENOENT: ${p}`);
    return new TextEncoder().encode(fs.get(p)!);
  }),
  writeBinaryFile: vi.fn(async (p: string, data: Uint8Array) => void fs.set(p, new TextDecoder().decode(data))),
  makeDir: vi.fn(async () => {}),
  fileExists: vi.fn(async (p: string) => fs.has(p) || [...fs.keys()].some((k) => k.startsWith(p + "/"))),
  projectFileLock: vi.fn(async () => true),
  removeDir: vi.fn(async () => {}),
  removeFile: vi.fn(async (p: string) => void fs.delete(p)),
  renamePath: vi.fn(async () => {}),
  readDir: vi.fn(async () => []),
}));

vi.mock("../../image/normalize", () => ({
  imageForModel: vi.fn(async () => ({
    dataUrl: "data:image/png;base64,AAAA",
    bytes: new Uint8Array([1, 2, 3]),
    downscaled: false,
  })),
}));

vi.mock("../backup", async (importOriginal) => ({
  ...await importOriginal<typeof import("../backup")>(),
  backupFile: vi.fn(async () => {}),
  snapshotFile: vi.fn(async () => null),
  changeAfterWrite: vi.fn(async () => undefined),
  changeOf: vi.fn(() => undefined),
}));

import { loadProjectImage, readLoreEntity, readLoreImage, readProjectImage } from "../tools";
import { createPlanGate } from "../plan";
import { createLoreFacetTool, updateFacetMetaTool, updateLoreFileTool } from "../write/loreFiles";
import { parseFacetMeta, serializeFacetFrontmatter } from "../../lore/entity";
import type { HiddenFacetAccess, LoreIndex } from "../../lore";
import type { ToolContext } from "../toolTypes";

const PROJECT = "/proj";
const ARIA_DIR = `${PROJECT}/.ai-writer/lore/characters/aria`;
const BOB_DIR = `${PROJECT}/.ai-writer/lore/characters/bob`;

function makeLoreIndex(): LoreIndex {
  return {
    characters: [
      {
        id: "aria",
        category: "characters",
        dirPath: ARIA_DIR,
        name: "Aria",
        aliases: [],
        collections: [],
        summary: "Roaming painter",
        avatarPath: null,
        mdFiles: ["index.md", "public.md", "secret.md"],
        images: [
          { id: "pub-img", file: "cover.png", absPath: `${ARIA_DIR}/cover.png`, desc: "Painter cloak", slot: null },
          { id: "sec-img", file: "seal.png", absPath: `${ARIA_DIR}/seal.png`, desc: "Royal crest", slot: null },
        ],
        facets: [
          { file: "public.md", title: "Surface", slot: null, keys: ["painter"], group: null, priority: 0, mode: "always", charCount: 40, imageIds: ["pub-img"] },
          {
            file: "secret.md",
            title: "Royal Blood",
            slot: null,
            keys: ["princess"],
            group: null,
            priority: 0,
            mode: "always",
            charCount: 55,
            hidden: true,
            hiddenNote: "Only steward Bob knows",
            imageIds: ["sec-img"],
          },
        ],
      },
      {
        id: "bob",
        category: "characters",
        dirPath: BOB_DIR,
        name: "Bob",
        aliases: [],
        collections: [],
        summary: "Steward",
        avatarPath: null,
        mdFiles: ["index.md"],
        images: [],
        facets: [],
      },
    ],
  };
}

function makeCtx(loreIndex: LoreIndex): ToolContext {
  const gate = createPlanGate();
  gate.steps.push({ action: "update", entity: "Aria", detail: "update Aria facets" });
  return {
    projectPath: PROJECT,
    loreIndex,
    multimodal: true,
    lorePlan: gate,
    requestPlanApproval: async () => ({ approved: true }),
    onLoreChanged: () => {},
  };
}

describe("hidden facet isolation across agent lore tools", () => {
  beforeEach(() => {
    fs.clear();
    fs.set(`${ARIA_DIR}/index.md`, "---\nname: Aria\ncategory: characters\n---\nPainter in the east quarter.\n");
    fs.set(
      `${ARIA_DIR}/public.md`,
      `${serializeFacetFrontmatter({ title: "Surface", slot: null, keys: ["painter"], group: null, priority: 0, mode: "always" })}\nCarries ink brushes.\n`,
    );
    fs.set(
      `${ARIA_DIR}/secret.md`,
      `${serializeFacetFrontmatter({ title: "Royal Blood", slot: null, keys: ["princess"], group: null, priority: 0, mode: "always", hidden: true, hiddenNote: "Only steward Bob knows" })}\nActually the exiled princess.\n`,
    );
    fs.set(`${ARIA_DIR}/cover.png`, "img");
    fs.set(`${ARIA_DIR}/seal.png`, "img");
  });

  it("readLoreEntity omits isolated hidden facets and refuses single-file read of isolated secret", async () => {
    const idx = makeLoreIndex();
    const strangerAccess: HiddenFacetAccess = {
      primaryDirPath: BOB_DIR,
      allowedFacets: new Set(),
    };

    const fullStranger = await readLoreEntity("t1", "Aria", idx, "here", undefined, undefined, false, strangerAccess);
    expect(fullStranger.content).toContain("Carries ink brushes.");
    expect(fullStranger.content).toContain("cover.png");
    expect(fullStranger.content).not.toContain("Actually the exiled princess.");
    expect(fullStranger.content).not.toContain("secret.md");
    expect(fullStranger.content).not.toContain("seal.png");

    const singleStranger = await readLoreEntity("t2", "Aria", idx, "here", "secret.md", 1, false, strangerAccess);
    expect(singleStranger.content).not.toContain("exiled princess");
    expect(singleStranger.content).toContain("does not exist");
    expect(singleStranger.content.split("Its files:")[1]).not.toContain("secret.md");

    // Writing / narrator (undefined access) and confidant access can read it with [hidden] markers
    const fullWriting = await readLoreEntity("t3", "Aria", idx, "here");
    expect(fullWriting.content).toContain("Actually the exiled princess.");
    expect(fullWriting.content).toContain("[hidden · Only steward Bob knows]");

    const confidantAccess: HiddenFacetAccess = {
      primaryDirPath: BOB_DIR,
      allowedFacets: new Set([`${ARIA_DIR}#secret.md`]),
    };
    const singleConfidant = await readLoreEntity("t4", "Aria", idx, "here", "secret.md", 1, false, confidantAccess);
    expect(singleConfidant.content).toContain("Actually the exiled princess.");
  });

  it("readLoreImage isolates images linked exclusively to hidden facets", async () => {
    const idx = makeLoreIndex();
    const strangerAccess: HiddenFacetAccess = {
      primaryDirPath: BOB_DIR,
      allowedFacets: new Set(),
    };

    const blocked = await readLoreImage("t5", "Aria", "seal.png", idx, true, strangerAccess);
    expect(blocked.imageDataUrls).toBeUndefined();
    expect(blocked.content).toContain("not found");
    expect(blocked.content).toContain("Available: cover.png");
    expect(blocked.content.split("Available:")[1]).not.toContain("seal.png");

    const allowedPublic = await readLoreImage("t6", "Aria", "cover.png", idx, true, strangerAccess);
    expect(allowedPublic.imageDataUrls).toHaveLength(1);

    const confidantAccess: HiddenFacetAccess = {
      primaryDirPath: BOB_DIR,
      allowedFacets: new Set([`${ARIA_DIR}#secret.md`]),
    };
    const allowedConfidant = await readLoreImage("t7", "Aria", "seal.png", idx, true, confidantAccess);
    expect(allowedConfidant.imageDataUrls).toHaveLength(1);
  });

  it("createLoreFacetTool and updateFacetMetaTool persist and clear hidden and hidden_note", async () => {
    const idx = makeLoreIndex();
    const ctx = makeCtx(idx);

    const created = await createLoreFacetTool("t8", {
      entity: "Aria",
      title: "Midnight Escape",
      file: "escape.md",
      content: "Has a forged pass under the floorboard.",
      keys: ["floorboard"],
      mode: "auto",
      hidden: true,
      hidden_note: "Only reveals under interrogation",
    }, ctx);
    expect(created.content).toContain("hidden=true");

    const createdMeta = parseFacetMeta(fs.get(`${ARIA_DIR}/escape.md`)!, "escape.md");
    expect(createdMeta?.hidden).toBe(true);
    expect(createdMeta?.hiddenNote).toBe("Only reveals under interrogation");

    const cleared = await updateFacetMetaTool("t9", {
      entity: "Aria",
      file: "escape.md",
      hidden: false,
    }, ctx);
    expect(cleared.content).toContain("Updated");

    const updatedRaw = fs.get(`${ARIA_DIR}/escape.md`)!;
    const updatedMeta = parseFacetMeta(updatedRaw, "escape.md");
    expect(updatedMeta?.hidden).toBeUndefined();
    expect(updatedMeta?.hiddenNote).toBeUndefined();
    expect(updatedRaw).toContain("Has a forged pass under the floorboard.");
  });

  it("readProjectImage and loadProjectImage block isolated hidden images unless confidant or unrestricted", async () => {
    const idx = makeLoreIndex();
    const strangerAccess: HiddenFacetAccess = {
      primaryDirPath: BOB_DIR,
      allowedFacets: new Set(),
    };

    const blockedProject = await readProjectImage(
      "p1",
      `${ARIA_DIR}/seal.png`,
      PROJECT,
      true,
      idx,
      strangerAccess,
    );
    expect(blockedProject.imageDataUrls).toBeUndefined();
    expect(blockedProject.content).toContain("no image at");

    const blockedSubagentLoad = await loadProjectImage(
      PROJECT,
      `${ARIA_DIR}/seal.png`,
      idx,
      strangerAccess,
    );
    expect("error" in blockedSubagentLoad).toBe(true);

    const publicProject = await readProjectImage(
      "p2",
      `${ARIA_DIR}/cover.png`,
      PROJECT,
      true,
      idx,
      strangerAccess,
    );
    expect(publicProject.imageDataUrls).toHaveLength(1);

    const confidantAccess: HiddenFacetAccess = {
      primaryDirPath: BOB_DIR,
      allowedFacets: new Set([`${ARIA_DIR}#secret.md`]),
    };
    const confidantProject = await readProjectImage(
      "p3",
      `${ARIA_DIR}/seal.png`,
      PROJECT,
      true,
      idx,
      confidantAccess,
    );
    expect(confidantProject.imageDataUrls).toHaveLength(1);

    const unrestricted = await readProjectImage("p4", `${ARIA_DIR}/seal.png`, PROJECT, true, idx);
    expect(unrestricted.imageDataUrls).toHaveLength(1);
  });

  it("updateLoreFileTool preserves hidden and hiddenNote when omitted, and preserves hiddenNote when hidden remains true", async () => {
    const idx = makeLoreIndex();
    const ctx = makeCtx(idx);

    const r1 = await updateLoreFileTool("u1", {
      entity: "Aria",
      file: "secret.md",
      content: "---\nfacet: \"Royal Blood\"\nkeys: [\"princess\"]\nmode: always\n---\n\nRevised secret prose.\n",
    }, ctx);
    expect(r1.content).toContain("Wrote secret.md");
    const m1 = parseFacetMeta(fs.get(`${ARIA_DIR}/secret.md`)!, "secret.md");
    expect(m1?.hidden).toBe(true);
    expect(m1?.hiddenNote).toBe("Only steward Bob knows");

    const r2 = await updateLoreFileTool("u2", {
      entity: "Aria",
      file: "secret.md",
      content: "---\nfacet: \"Royal Blood\"\nkeys: [\"princess\"]\nmode: always\nhidden: true\n---\n\nKept hidden prose.\n",
    }, ctx);
    expect(r2.content).toContain("Wrote secret.md");
    const m2 = parseFacetMeta(fs.get(`${ARIA_DIR}/secret.md`)!, "secret.md");
    expect(m2?.hidden).toBe(true);
    expect(m2?.hiddenNote).toBe("Only steward Bob knows");
  });
});
