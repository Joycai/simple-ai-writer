/**
 * L1 write-tool tests: backup-before-write, structural validation, and the
 * memory segment-rewrite protocol — all against an in-memory filesystem.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── In-memory filesystem standing in for the Tauri-backed fileio ─────────────
const fs = new Map<string, string>();

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: (cmd: string, args: { dir: string; files: {file: string; expected: string | null; content: string | null; remove?: boolean}[] }) => {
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
  // Binary rides the same string map — content equality is all the tests need.
  readBinaryFile: vi.fn(async (p: string) => {
    if (!fs.has(p)) throw new Error(`ENOENT: ${p}`);
    return new TextEncoder().encode(fs.get(p)!);
  }),
  writeBinaryFile: vi.fn(async (p: string, data: Uint8Array) =>
    void fs.set(p, new TextDecoder().decode(data))),
  makeDir: vi.fn(async () => {}),
  fileExists: vi.fn(async (p: string) => fs.has(p) || [...fs.keys()].some(path => path.startsWith(p + "/"))),
  projectFileLock: vi.fn(async () => true),
  removeDir: vi.fn(async () => {}),
  removeFile: vi.fn(async (p: string) => void fs.delete(p)),
  // Handles both files and directories — the lore move/delete tools rename
  // whole entity folders, so every key under the prefix has to travel.
  renamePath: vi.fn(async (a: string, b: string) => {
    if (fs.has(a)) {
      fs.set(b, fs.get(a)!);
      fs.delete(a);
      return;
    }
    for (const key of [...fs.keys()]) {
      if (!key.startsWith(a + "/")) continue;
      fs.set(b + key.slice(a.length), fs.get(key)!);
      fs.delete(key);
    }
  }),
  // One level of listing, derived from the flat path map — the chapter tools
  // use it to tell "missing" from "exists" from "is a folder".
  readDir: vi.fn(async (dir: string) => {
    const prefix = dir.replace(/\/+$/, "") + "/";
    const seen = new Map<string, boolean>(); // name → isDirectory
    for (const path of fs.keys()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const cut = rest.indexOf("/");
      if (cut < 0) seen.set(rest, false);
      else seen.set(rest.slice(0, cut), true);
    }
    return [...seen].map(([name, isDirectory]) => ({
      name,
      path: prefix + name,
      isDirectory,
    }));
  }),
  // Every file in the map was last changed at the same instant.
  statPath: vi.fn(async (p: string) =>
    fs.has(p) ? { isDir: false, size: fs.get(p)!.length, modifiedMs: 1_725_000_000_000 } : null),
}));

/**
 * Recursive tree over the same flat map, dotfiles skipped like the Rust side —
 * delete_directory counts files through it for its card.
 */
vi.mock("../../project", () => ({
  readDirRecursive: vi.fn(async (dir: string) => {
    interface Node { name: string; path: string; is_dir: boolean; children?: Node[] }
    const roots: Node[] = [];
    const dirs = new Map<string, Node>();
    for (const path of fs.keys()) {
      if (!path.startsWith(dir + "/")) continue;
      const segments = path.slice(dir.length + 1).split("/");
      if (segments.some((s) => s.startsWith("."))) continue;
      let parent: Node[] = roots;
      let prefix = dir;
      for (let i = 0; i < segments.length; i++) {
        prefix += "/" + segments[i];
        if (i === segments.length - 1) {
          parent.push({ name: segments[i], path: prefix, is_dir: false });
        } else {
          let node = dirs.get(prefix);
          if (!node) {
            node = { name: segments[i], path: prefix, is_dir: true, children: [] };
            dirs.set(prefix, node);
            parent.push(node);
          }
          parent = node.children!;
        }
      }
    }
    return roots;
  }),
}));

import { serializeMemory, type DocMemory } from "../../context/memory";
import { resolveFacetImages, scanLore, type LoreIndex } from "../../lore";
import { CHANGE_TEXT_CHARS, backupFile, changeOf, hashText } from "../backup";
import { createPlanGate, type LorePlan, type LorePlanStep } from "../plan";
import { executeRegisteredTool, type ToolContext, type ToolId } from "../registry";

const PROJECT = "/proj";
const ALL_TOOLS: ToolId[] = [
  "read_memory", "list_lore_entities", "read_lore_entity",
  "propose_lore_plan", "create_lore_entity", "update_lore_file",
  "update_lore_meta", "append_lore_file", "edit_lore_file", "rewrite_lore_lines",
  "create_lore_facet", "update_facet_meta", "delete_lore_file",
  "add_lore_image", "update_lore_image", "delete_lore_image",
  "set_lore_avatar", "copy_lore_file", "move_lore_entity", "delete_lore_entity",
  "update_memory", "propose_edit", "append_file", "rewrite_lines", "rewrite_document",
  "create_chapter", "create_file", "create_directory", "move_chapter", "copy_file", "delete_chapter",
  "delete_directory",
];

/**
 * Standing approval broad enough that the write-tool tests exercise the tools
 * rather than the gate — the gate's own refusals are tested separately.
 */
const OPEN_PLAN: LorePlanStep[] = [
  { action: "create", entity: "Kael", detail: "add the rival" },
  { action: "update", entity: "Ava", detail: "revise the entry" },
  { action: "move", entity: "Ava", detail: "recategorize" },
  { action: "delete", entity: "Ava", detail: "remove the duplicate" },
  { action: "delete", entity: "Ava", file: "armor.md", detail: "retire the armor facet" },
];

const INDEX_MD = `---\nname: Ava\naliases: []\ncategory: characters\nsummary: "the protagonist"\n---\n\n# Ava\n`;
const FACET_MD = `---\nfacet: "战甲"\nkeys: ["战甲", "板甲"]\n---\n\n她的战甲是黑色的。\n`;

function makeLoreIndex(): LoreIndex {
  return {
    characters: [
      {
        id: "ava",
        category: "characters",
        dirPath: `${PROJECT}/.ai-writer/lore/characters/ava`,
        name: "Ava",
        aliases: ["阿瓦"],
        summary: "the protagonist",
        avatarPath: null,
        mdFiles: ["index.md", "armor.md"],
        images: [],
        facets: [
          { file: "armor.md", title: "战甲", keys: ["战甲"], group: null, priority: 0, mode: "auto", charCount: 10 },
        ],
      },
    ],
  } as unknown as LoreIndex;
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext & {
  loreChanged: number;
  memoryChanged: number;
} {
  const counters = { loreChanged: 0, memoryChanged: 0 };
  const gate = createPlanGate();
  gate.steps.push(...OPEN_PLAN);
  return {
    projectPath: PROJECT,
    loreIndex: makeLoreIndex(),
    multimodal: false,
    lorePlan: gate,
    requestPlanApproval: async () => ({ approved: true }),
    onLoreChanged: () => void counters.loreChanged++,
    onMemoryChanged: () => void counters.memoryChanged++,
    get loreChanged() { return counters.loreChanged; },
    get memoryChanged() { return counters.memoryChanged; },
    ...overrides,
  };
}

/**
 * A context whose `onLoreChanged` behaves like a real surface: it rescans disk
 * and hands the fresh index back, which is what lets a run resolve an entity it
 * created itself. `makeCtx`'s default returns void — that is the no-rescan
 * surface (lore/generator, lore/splitter), covered separately below.
 */
function makeRescanCtx(overrides: Partial<ToolContext> = {}) {
  return makeCtx({ onLoreChanged: () => scanLore(PROJECT), ...overrides });
}

function run(name: ToolId, args: object, ctx: ToolContext) {
  return executeRegisteredTool(
    { id: "t1", name, arguments: JSON.stringify(args) },
    ALL_TOOLS,
    ctx,
  );
}

const backupsOf = () =>
  [...fs.keys()].filter((p) => p.startsWith(`${PROJECT}/.ai-writer/backups/`));

beforeEach(() => {
  fs.clear();
  fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/index.md`, INDEX_MD);
  fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/armor.md`, FACET_MD);
});

// ─── backupFile ──────────────────────────────────────────────────────────────

describe("backupFile", () => {
  it("snapshots an existing file into .ai-writer/backups", async () => {
    const src = `${PROJECT}/.ai-writer/lore/characters/ava/index.md`;
    const dest = await backupFile(PROJECT, src);
    expect(dest).toMatch(/\.ai-writer\/backups\/agent-\d+-\.ai-writer-lore-characters-ava-index\.md$/);
    expect(fs.get(dest!)).toBe(INDEX_MD);
  });

  it("returns null for a file that does not exist yet", async () => {
    expect(await backupFile(PROJECT, `${PROJECT}/nope.md`)).toBeNull();
  });
});

describe("changeOf", () => {
  const path = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;

  it("derives the action from which side is there", () => {
    expect(changeOf({ projectPath: PROJECT, path, after: "new" }).action).toBe("create");
    expect(changeOf({ projectPath: PROJECT, path, before: "old", after: "new" }).action).toBe("update");
    expect(changeOf({ projectPath: PROJECT, path, before: "old" }).action).toBe("delete");
  });

  it("keeps the path project-relative and the entity name out of it", () => {
    // The handlers speak English to the model; naming the entry in the author's
    // words is the UI's job, and it needs the two apart to do it.
    const rec = changeOf({ projectPath: PROJECT, path, entity: "Ava", before: "a", after: "b" });
    expect(rec.path).toBe(".ai-writer/lore/characters/ava/armor.md");
    expect(rec.entity).toBe("Ava");
  });

  it("drops both texts past the cap and keeps the sizes", () => {
    const huge = "x".repeat(CHANGE_TEXT_CHARS + 1);
    const rec = changeOf({ projectPath: PROJECT, path, before: "short", after: huge });
    // Keeping the side that fits would render as "everything was added" — a
    // claim about the author's entry, not a shortage of room.
    expect(rec.before).toBeUndefined();
    expect(rec.after).toBeUndefined();
    expect(rec.beforeChars).toBe(5);
    expect(rec.afterChars).toBe(huge.length);
  });

  it("fingerprints the after text, even when the text itself is dropped", () => {
    // An undo asks whether the file is still what the write left, and has to be
    // able to ask it about a file whose text the record could not keep.
    expect(changeOf({ projectPath: PROJECT, path, before: "a", after: "b" }).afterHash).toBe(hashText("b"));
    const huge = "x".repeat(CHANGE_TEXT_CHARS + 1);
    const rec = changeOf({ projectPath: PROJECT, path, before: "a", after: huge });
    expect(rec.after).toBeUndefined();
    expect(rec.afterHash).toBe(hashText(huge));
    expect(changeOf({ projectPath: PROJECT, path, before: "a" }).afterHash).toBeUndefined();
    expect(hashText("金发")).not.toBe(hashText("银发"));
  });

  it("keeps a bounded diff when the texts are too long to keep", () => {
    // A chapter is usually past the cap; a record that could only say the sizes
    // would leave the log where the approval cards started.
    const para = (s: string) => s.repeat(Math.ceil(CHANGE_TEXT_CHARS / s.length) + 1);
    const before = `开头一段。\n\n${para("要删掉的这一段很长。")}\n\n结尾一段。`;
    const after = "开头一段。\n\n结尾一段。";
    const rec = changeOf({ projectPath: PROJECT, path, before, after });

    expect(rec.before).toBeUndefined();
    expect(rec.diff?.windows[0].kind).toBe("del");
    expect(rec.diff?.summary.deletedBlocks).toBe(1);
    // Clipped, so the size does not grow with the chapter.
    for (const row of rec.diff!.windows[0].rows) expect(row.text.length).toBeLessThanOrEqual(301);
    // Short texts keep the texts, not a diff.
    expect(changeOf({ projectPath: PROJECT, path, before: "a", after: "b" }).diff).toBeUndefined();
  });

  it("carries the backup path only when there is one", () => {
    expect(changeOf({ projectPath: PROJECT, path, after: "new" }).backupPath).toBeUndefined();
    expect(
      changeOf({ projectPath: PROJECT, path, before: "a", after: "b", backupPath: "/proj/.ai-writer/backups/x" })
        .backupPath,
    ).toBe("/proj/.ai-writer/backups/x");
  });
});

/**
 * 知识库写入把「改成什么」交出来。
 *
 * 这些写入是 L1：调用即落盘，作者的那一票发生在更早的方案卡上，而方案上只有模型
 * 自己写的一句打算。所以在此之前，**没有任何地方**给作者看过真正写进去的字——
 * 执行日志那一行只有工具名和截断到 400 字的原始 JSON。
 *
 * 每个 handler 本来就读了旧文（为了备份）、也握着新文（那就是它要写的东西），
 * 缺的只是一个交出去的地方。
 */
describe("写入交回 change 记录", () => {
  it("update_lore_file：整份替换，前后两份都在", async () => {
    const ctx = makeCtx();
    const next = `---\nname: Ava\naliases: []\ncategory: characters\nsummary: "改过的简介"\n---\n\n# Ava\n新的正文\n`;
    const res = await run("update_lore_file", { entity: "Ava", file: "index.md", content: next }, ctx);

    expect(res.change).toMatchObject({
      path: ".ai-writer/lore/characters/ava/index.md",
      entity: "Ava",
      action: "update",
      before: INDEX_MD,
      after: next,
    });
    expect(res.change?.backupPath).toContain(".ai-writer/backups/");
  });

  it("append_lore_file：after 是拼好的整份，不是追加的那一段", async () => {
    // 卡片/日志要能显示「这份条目现在长什么样」，而不是只显示新来的一句。
    const ctx = makeCtx();
    const res = await run("append_lore_file", { entity: "Ava", file: "index.md", content: "新的一段。" }, ctx);

    expect(res.change?.before).toBe(INDEX_MD);
    expect(res.change?.after).toContain("新的一段。");
    expect(res.change?.after?.startsWith("---")).toBe(true);
  });

  it("edit_lore_file：改一处，前后各是改前改后的整份", async () => {
    const ctx = makeCtx();
    fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/armor.md`, FACET_MD);
    const res = await run(
      "edit_lore_file",
      { entity: "Ava", file: "armor.md", find: "黑色", replace: "银色" },
      ctx,
    );

    expect(res.change?.before).toContain("黑色");
    expect(res.change?.after).toContain("银色");
    expect(res.change?.after).not.toContain("黑色");
  });

  it("update_lore_meta：after 从盘上读回来——正文由 lore 层拼", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_meta", { entity: "Ava", summary: "改过的简介" }, ctx);

    expect(res.change?.action).toBe("update");
    expect(res.change?.after).toContain("改过的简介");
    // 正文原样带过去，这一点正是这个工具的承诺，也是记录让人能核对的那件事。
    expect(res.change?.after).toContain("# Ava");
  });

  it("delete_lore_file：只有 before，并指着备份", async () => {
    const ctx = makeCtx();
    fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/armor.md`, FACET_MD);
    const res = await run("delete_lore_file", { entity: "Ava", file: "armor.md" }, ctx);

    expect(res.change).toMatchObject({ action: "delete", before: FACET_MD, afterChars: 0 });
    expect(res.change?.after).toBeUndefined();
    expect(res.change?.backupPath).toContain(".ai-writer/backups/");
  });

  it("create_lore_entity：只有 after，没有备份可指", async () => {
    const ctx = makeRescanCtx();
    const res = await run(
      "create_lore_entity",
      { name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n" },
      ctx,
    );

    expect(res.change).toMatchObject({ action: "create", entity: "Kael", beforeChars: 0 });
    expect(res.change?.path).toBe(".ai-writer/lore/characters/kael/index.md");
    expect(res.change?.after).toContain("# Kael");
    expect(res.change?.backupPath).toBeUndefined();
  });
});

// ─── create_lore_entity ──────────────────────────────────────────────────────

describe("create_lore_entity", () => {
  it("creates a new entity with generated frontmatter and fires the refresh hook", async () => {
    const ctx = makeCtx();
    const res = await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival",
      aliases: ["凯尔"], content: "# Kael\n\nA rival swordsman.",
    }, ctx);

    expect(res.content).toContain("Created lore entity");
    const written = fs.get(`${PROJECT}/.ai-writer/lore/characters/kael/index.md`);
    expect(written).toContain('name: "Kael"');
    expect(written).toContain('"凯尔"');
    expect(written).toContain("A rival swordsman.");
    expect(ctx.loreChanged).toBe(1);
  });

  it("rejects a duplicate name (also via alias) and an unknown category", async () => {
    const ctx = makeCtx();
    const dup = await run("create_lore_entity", {
      name: "阿瓦", category: "characters", summary: "x", content: "y",
    }, ctx);
    expect(dup.content).toContain("already exists");

    const badCat = await run("create_lore_entity", {
      name: "New", category: "nope", summary: "x", content: "y",
    }, ctx);
    expect(badCat.content).toContain("'category' must be one of");
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── update_lore_file ────────────────────────────────────────────────────────

describe("update_lore_file", () => {
  const NEW_INDEX = `---\nname: Ava\naliases: []\ncategory: characters\nsummary: "now a queen"\n---\n\n# Ava\n\nCrowned in book two.\n`;

  it("backs up then overwrites index.md and fires the refresh hook", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_file", { entity: "Ava", content: NEW_INDEX }, ctx);

    expect(res.content).toContain("backed up to");
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/ava/index.md`)).toBe(NEW_INDEX);
    const backups = backupsOf();
    expect(backups).toHaveLength(1);
    expect(fs.get(backups[0])).toBe(INDEX_MD); // the original survived
    expect(ctx.loreChanged).toBe(1);
  });

  it("rejects index.md without frontmatter name, leaving the file untouched", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_file", { entity: "Ava", content: "# Ava\n\nno frontmatter" }, ctx);
    expect(res.content).toContain("frontmatter");
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/ava/index.md`)).toBe(INDEX_MD);
    expect(backupsOf()).toHaveLength(0);
    expect(ctx.loreChanged).toBe(0);
  });

  it("rejects a category change through index.md", async () => {
    const res = await run("update_lore_file", {
      entity: "Ava",
      content: `---\nname: Ava\ncategory: world\nsummary: "x"\n---\nbody`,
    }, makeCtx());
    expect(res.content).toContain("changing the category");
  });

  it("keeps facet files facets — content without facet frontmatter is rejected", async () => {
    const ctx = makeCtx();
    const bad = await run("update_lore_file", { entity: "Ava", file: "armor.md", content: "plain text" }, ctx);
    expect(bad.content).toContain("facet");
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/ava/armor.md`)).toBe(FACET_MD);

    const good = await run("update_lore_file", {
      entity: "Ava", file: "armor.md",
      content: `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n升级为银色。`,
    }, ctx);
    expect(good.content).toContain("backed up");
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/ava/armor.md`)).toContain("银色");
  });

  it("refuses path traversal, non-md files, and images.md", async () => {
    const ctx = makeCtx();
    // Images.md included: the filesystems the app ships on are case-insensitive,
    // so a case-varied spelling writes the same manifest.
    for (const file of ["../evil.md", "sub/evil.md", "note.txt", "images.md", "Images.md"]) {
      const res = await run("update_lore_file", { entity: "Ava", file, content: "x" }, ctx);
      expect(res.content).toMatch(/^Error/);
    }
    expect(ctx.loreChanged).toBe(0);
  });

  it("preserves an author's linked images through a facet rewrite or metadata edit", async () => {
    const ctx = makeCtx();
    const file = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;
    const ids = ["00000000-0000-0000-0000-000000000001"];
    const line = `imageIds: ${JSON.stringify(ids)}`;
    const sendLine = `modelImageIds: ${JSON.stringify(ids)}`;
    fs.set(file, FACET_MD.replace("---\n", `---\n${line}\n${sendLine}\n`));
    const rewrite = "---\r\n  facet: Armor\r\n  keys: [armor]\r\n---\r\nPolished silver.";
    const blocked = await run("update_lore_file", {
      entity: "Ava", file: "armor.md", content: rewrite.replace("  keys:", "  imageIds: []\r\n  keys:"),
    }, ctx);
    expect(blocked.content).toContain("the author manages this facet's image links");
    expect(fs.get(file)).toContain(line);
    const blockedSend = await run("update_lore_file", {
      entity: "Ava", file: "armor.md", content: rewrite.replace("  keys:", "  modelImageIds: []\r\n  keys:"),
    }, ctx);
    expect(blockedSend.content).toContain("sending options");

    await run("update_lore_file", { entity: "Ava", file: "armor.md", content: rewrite }, ctx);
    expect(fs.get(file)).toContain(`---\r\n  ${line}\r\n  ${sendLine}\r\n  facet: Armor`);
    await run("update_facet_meta", { entity: "Ava", file: "armor.md", title: "Silver armor" }, ctx);
    expect(fs.get(file)).toContain(line);
    expect(ctx.loreIndex.characters[0].facets.find(facet => facet.file === "armor.md")).toMatchObject({
      imageIds: ids, modelImageIds: ids,
    });
  });

  it("creates a brand-new attachment file without requiring a backup", async () => {
    const res = await run("update_lore_file", {
      entity: "Ava", file: "history.md", content: "Her early years…",
    }, makeCtx());
    expect(res.content).toContain("new file");
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/ava/history.md`)).toBe("Her early years…");
  });
});

// ─── update_lore_meta / append_lore_file / edit_lore_file ────────────────────

describe("update_lore_meta", () => {
  const AVA = `${PROJECT}/.ai-writer/lore/characters/ava/index.md`;

  it("rewrites only the frontmatter, carrying name, category and body through", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_meta", { entity: "Ava", summary: "now a queen" }, ctx);

    expect(res.content).toContain("body was left untouched");
    const written = fs.get(AVA)!;
    expect(written).toContain('summary: "now a queen"');
    expect(written).toContain('name: "Ava"');
    expect(written).toContain("category: characters");
    expect(written).toContain("# Ava");
    expect(fs.get(backupsOf()[0])).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(1);
  });

  it("replaces the alias list with 'aliases' and extends it with 'add_aliases'", async () => {
    const ctx = makeCtx();
    await run("update_lore_meta", { entity: "Ava", aliases: ["阿瓦", "Av"] }, ctx);
    expect(fs.get(AVA)).toContain('aliases:\n  - "阿瓦"\n  - "Av"\n');

    // Case-insensitive dedup: "av" must not land beside the existing "Av".
    await run("update_lore_meta", { entity: "Ava", add_aliases: ["av", "白鸦"] }, ctx);
    const written = fs.get(AVA)!;
    expect(written).toContain('aliases:\n  - "阿瓦"\n  - "Av"\n  - "白鸦"\n');
    expect(ctx.loreIndex.characters[0].aliases).toEqual(["阿瓦", "Av", "白鸦"]);
  });

  it("only vets the aliases the call introduces, not ones that already collided", async () => {
    const ctx = makeCtx();
    // A pre-existing collision: another entity answers to Ava's own alias.
    // Refusing on it would leave the author unable to fix the entry from here.
    ctx.loreIndex.characters.unshift({
      ...ctx.loreIndex.characters[0],
      id: "kael", name: "Kael", aliases: ["阿瓦"],
      dirPath: `${PROJECT}/.ai-writer/lore/characters/kael`,
    });
    const res = await run("update_lore_meta", { entity: "Ava", summary: "now a queen" }, ctx);
    expect(res.content).toContain("body was left untouched");
    expect(fs.get(AVA)).toContain('summary: "now a queen"');
  });

  it("refuses a no-op call, both alias arguments at once, and a hijacked alias", async () => {
    const ctx = makeCtx();
    const empty = await run("update_lore_meta", { entity: "Ava" }, ctx);
    expect(empty.content).toContain("at least one of summary / aliases / add_aliases");

    const both = await run("update_lore_meta", { entity: "Ava", aliases: ["x"], add_aliases: ["y"] }, ctx);
    expect(both.content).toContain("not both");

    ctx.loreIndex.characters.push({
      ...ctx.loreIndex.characters[0],
      id: "kael", name: "Kael", aliases: [],
      dirPath: `${PROJECT}/.ai-writer/lore/characters/kael`,
    });
    const clash = await run("update_lore_meta", { entity: "Ava", add_aliases: ["Kael"] }, ctx);
    expect(clash.content).toContain('already resolves to entity "Kael"');

    expect(fs.get(AVA)).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

describe("append_lore_file", () => {
  const AVA = `${PROJECT}/.ai-writer/lore/characters/ava/index.md`;
  const ARMOR = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;

  it("adds at the end of index.md, leaving every existing byte in place", async () => {
    const ctx = makeCtx();
    const res = await run("append_lore_file", { entity: "Ava", content: "## 经历\n\n加冕于第二卷。" }, ctx);

    expect(res.content).toContain("Appended");
    const written = fs.get(AVA)!;
    expect(written.startsWith(INDEX_MD.replace(/\s+$/, ""))).toBe(true);
    expect(written).toContain("\n\n## 经历\n\n加冕于第二卷。\n");
    expect(fs.get(backupsOf()[0])).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(1);
  });

  // Nothing above the addition moved, so where the file now ends is the whole
  // update — the same answer append_file gives (edit-loop-plan.md §5.3), and
  // the point of appending is that the model never read the file to begin with.
  it("reports where the entry now ends", async () => {
    const res = await run(
      "append_lore_file", { entity: "Ava", content: "## 经历\n\n加冕于第二卷。" }, makeCtx(),
    );

    expect(res.content).toContain("It now ends at line 12.");
  });

  it("appends to a facet without disturbing its frontmatter, and refreshes charCount", async () => {
    const ctx = makeCtx();
    await run("append_lore_file", { entity: "Ava", file: "armor.md", content: "肩甲刻着家纹。" }, ctx);

    const written = fs.get(ARMOR)!;
    expect(written.startsWith(`---\nfacet: "战甲"`)).toBe(true);
    expect(written).toContain("她的战甲是黑色的。\n\n肩甲刻着家纹。");
    const facet = ctx.loreIndex.characters[0].facets[0];
    expect(facet.title).toBe("战甲");
    expect(facet.charCount).toBeGreaterThan(10);
  });

  it("refuses a whole file, a missing file, and the reserved names", async () => {
    const ctx = makeCtx();
    const whole = await run("append_lore_file", {
      entity: "Ava", content: `---\nname: Ava\n---\n\n# Ava\n`,
    }, ctx);
    expect(whole.content).toContain("looks like a complete file");

    const ghost = await run("append_lore_file", { entity: "Ava", file: "ghost.md", content: "x" }, ctx);
    expect(ghost.content).toContain("does not exist");

    for (const file of ["../evil.md", "sub/evil.md", "note.txt", "images.md"]) {
      expect((await run("append_lore_file", { entity: "Ava", file, content: "x" }, ctx)).content)
        .toMatch(/^Error/);
    }
    expect(fs.get(AVA)).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── the onLoreChanged hint ──────────────────────────────────────────────────

describe("onLoreChanged is told which entity an in-place write stayed inside", () => {
  const AVA = {
    category: "characters",
    id: "ava",
    dirPath: `${PROJECT}/.ai-writer/lore/characters/ava`,
  };

  it("names the entity for a body edit, so the surface re-reads one folder", async () => {
    const onLoreChanged = vi.fn();
    await run("edit_lore_file", {
      entity: "Ava", file: "armor.md", find: "黑色", replace: "银色",
    }, makeCtx({ onLoreChanged }));
    expect(onLoreChanged).toHaveBeenCalledWith(AVA);
  });

  it("names it for a facet, a picture and the avatar too", async () => {
    const onLoreChanged = vi.fn();
    const ctx = makeCtx({ onLoreChanged });
    await run("create_lore_facet", {
      entity: "Ava", title: "童年", keys: ["童年"], content: "她生在海边。",
    }, ctx);
    await run("update_lore_meta", { entity: "Ava", summary: "the heroine" }, ctx);
    fs.set(`${PROJECT}/face.png`, "png bytes");
    await run("set_lore_avatar", { entity: "Ava", file: `${PROJECT}/face.png` }, ctx);
    expect(onLoreChanged).toHaveBeenCalledTimes(3);
    for (const call of onLoreChanged.mock.calls) expect(call[0]).toEqual(AVA);
  });

  it("names nothing when the write changed what exists — the surface must walk", async () => {
    const onLoreChanged = vi.fn();
    const ctx = makeCtx({ onLoreChanged });
    await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n",
    }, ctx);
    await run("delete_lore_entity", { entity: "Ava" }, ctx);
    expect(onLoreChanged).toHaveBeenCalledTimes(2);
    for (const call of onLoreChanged.mock.calls) expect(call[0]).toBeUndefined();
  });
});

describe("edit_lore_file", () => {
  const ARMOR = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;
  const AVA = `${PROJECT}/.ai-writer/lore/characters/ava/index.md`;

  it("replaces one unique snippet in the body and leaves the frontmatter alone", async () => {
    const ctx = makeCtx();
    const res = await run("edit_lore_file", {
      entity: "Ava", file: "armor.md", find: "黑色", replace: "银色",
    }, ctx);

    expect(res.content).toContain("Replaced");
    expect(fs.get(ARMOR)).toBe(FACET_MD.replace("黑色", "银色"));
    expect(fs.get(backupsOf()[0])).toBe(FACET_MD);
    expect(ctx.loreChanged).toBe(1);
  });

  it("writes a replacement containing $-patterns literally", async () => {
    const ctx = makeCtx();
    await run("edit_lore_file", {
      entity: "Ava", file: "armor.md", find: "黑色", replace: "$& 银色 $1",
    }, ctx);
    // String.replace would expand `$&` into the matched text; the payload is
    // the author's prose, so it has to land byte for byte.
    expect(fs.get(ARMOR)).toContain("她的战甲是$& 银色 $1的。");
  });

  it("deletes the snippet when 'replace' is empty", async () => {
    const ctx = makeCtx();
    await run("edit_lore_file", { entity: "Ava", file: "armor.md", find: "是黑色的", replace: "" }, ctx);
    expect(fs.get(ARMOR)).toContain("她的战甲。");
  });

  it("refuses a snippet that is missing, ambiguous, frontmatter-only, or unchanged", async () => {
    const ctx = makeCtx();
    fs.set(ARMOR, `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n黑色的披风。黑色的手套。\n`);

    const twice = await run("edit_lore_file", { entity: "Ava", file: "armor.md", find: "黑色", replace: "银色" }, ctx);
    expect(twice.content).toContain("appears 2 times");

    const missing = await run("edit_lore_file", { entity: "Ava", file: "armor.md", find: "红色", replace: "x" }, ctx);
    expect(missing.content).toContain("does not appear in the body");

    // A find that only matches inside the frontmatter is a metadata edit in
    // disguise — the error has to send the model to the right tool.
    const meta = await run("edit_lore_file", { entity: "Ava", file: "armor.md", find: "facet:", replace: "x" }, ctx);
    expect(meta.content).toContain("update_facet_meta");

    const same = await run("edit_lore_file", { entity: "Ava", find: "# Ava", replace: "# Ava" }, ctx);
    expect(same.content).toContain("nothing would change");

    expect(fs.get(AVA)).toBe(INDEX_MD);
    expect(backupsOf()).toHaveLength(0);
    expect(ctx.loreChanged).toBe(0);
  });

  /**
   * Repeated text used to be unaddressable here: `find` had to be unique, so
   * the same phrase in two sentences of an entry left `update_lore_file`
   * re-emitting the whole entry as the only way through. The three ways out
   * are propose_edit's, deliberately — one answer for both sides of the app.
   */
  describe("says which occurrence, the way propose_edit does", () => {
    const TWICE = `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n黑色的披风。\n黑色的手套。\n`;

    it("replaces the Nth and leaves the others", async () => {
      const ctx = makeCtx();
      fs.set(ARMOR, TWICE);

      const res = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色", occurrence: 2,
      }, ctx);

      expect(fs.get(ARMOR)).toContain("黑色的披风。\n银色的手套。");
      expect(res.content).toContain("occurrence 2 of 2");
    });

    it("replaces every one under replace_all", async () => {
      const ctx = makeCtx();
      fs.set(ARMOR, TWICE);

      const res = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色", replace_all: true,
      }, ctx);

      expect(fs.get(ARMOR)).toContain("银色的披风。\n银色的手套。");
      expect(res.content).toContain("all 2 occurrences");
    });

    // The refusal is worth more than the count alone: the model can act on
    // line numbers in this same round, and they are the file's own lines —
    // the coordinates search_text reports for a knowledge-base hit.
    it("names the lines the matches are on when asked to guess", async () => {
      const ctx = makeCtx();
      fs.set(ARMOR, TWICE);

      const res = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色",
      }, ctx);

      expect(res.content).toContain("appears 2 times");
      expect(res.content).toContain("on line(s) 6, 7");
      expect(res.content).toContain("replace_all=true");
      expect(fs.get(ARMOR)).toBe(TWICE);
    });

    it("refuses an occurrence that does not exist, and the two flags together", async () => {
      const ctx = makeCtx();
      fs.set(ARMOR, TWICE);

      const past = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色", occurrence: 3,
      }, ctx);
      expect(past.content).toContain("between 1 and 2");

      const both = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色",
        occurrence: 1, replace_all: true,
      }, ctx);
      expect(both.content).toContain("not both");

      expect(fs.get(ARMOR)).toBe(TWICE);
      expect(ctx.loreChanged).toBe(0);
    });
  });

  /**
   * The knowledge base's half of §4.3. Before it, an edit came back as
   * "Replaced 12 chars with 15" — from which the model can tell that something
   * was written and nothing about whether the sentence it now sits in reads
   * correctly.
   */
  describe("hands back what the entry now says there", () => {
    it("echoes the applied region, numbered from the top of the FILE", async () => {
      const ctx = makeCtx();

      const res = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色",
      }, ctx);

      // Line 6 counts the frontmatter — two numbering schemes for one file
      // would be worse than none.
      expect(res.content).toContain("     6\t她的战甲是银色的。");
      expect(res.content).toContain("no line number below it moved");
    });

    it("reports the shift when the replacement changes the line count", async () => {
      const ctx = makeCtx();

      const res = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色，\n而且很旧",
      }, ctx);

      expect(res.content).toContain("It now occupies lines 6-7");
      expect(res.content).toContain("+1 line(s)");
    });

    // Shifts accumulate down the file, so there is no single region and no
    // single number. Saying so is the honest answer; inventing one would land
    // the next edit on the wrong lines without failing.
    it("refuses to guess after replace_all over several hits", async () => {
      const ctx = makeCtx();
      fs.set(ARMOR, `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n黑色的披风。\n黑色的手套。\n`);

      const res = await run("edit_lore_file", {
        entity: "Ava", file: "armor.md", find: "黑色", replace: "银色", replace_all: true,
      }, ctx);

      expect(res.content).toContain("2 places changed");
      expect(res.content).toContain("read the entry again");
      expect(res.content).not.toContain("It now occupies");
    });
  });
});

describe("rewrite_lore_lines", () => {
  /**
   * `rewrite_lines` for the knowledge base (edit-loop-plan.md §14 L3): a long
   * facet gets restructured by naming a line region instead of re-emitting the
   * whole file through update_lore_file. Coordinates are the file's own lines,
   * frontmatter counted — the same ones read_lore_entity numbers and
   * edit_lore_file's refusals report.
   */
  const ARMOR = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;
  // Frontmatter is lines 1-4; the body starts at line 5 (blank), prose at 6-7.
  const TWO_LINES = `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n黑色的披风。\n磨损的护腕。\n`;

  beforeEach(() => {
    fs.set(ARMOR, TWO_LINES);
  });

  it("rewrites the named region and hands back the applied receipt", async () => {
    const ctx = makeCtx();
    const res = await run("rewrite_lore_lines", {
      entity: "Ava", file: "armor.md", start_line: 6, end_line: 6, content: "银色的披风。\n新配的胸甲。",
    }, ctx);

    expect(fs.get(ARMOR)).toBe(`---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n银色的披风。\n新配的胸甲。\n磨损的护腕。\n`);
    expect(res.content).toContain("Rewrote lines 6-6");
    // The receipt: new range, shift, and the applied region — what replaces
    // the re-read (§4.3, same appliedReceipt as the manuscript side).
    expect(res.content).toContain("It now occupies lines 6-7");
    expect(res.content).toContain("+1 line(s)");
    expect(res.content).toContain("     6\t银色的披风。");
    expect(ctx.loreChanged).toBe(1);
  });

  // A line-range rewrite over YAML is how a facet silently stops being
  // injected — the exact reason edit_lore_file matches the body only.
  it("refuses a range that touches the frontmatter, and says where the body starts", async () => {
    const ctx = makeCtx();
    const res = await run("rewrite_lore_lines", {
      entity: "Ava", file: "armor.md", start_line: 2, end_line: 6, content: "x",
    }, ctx);

    expect(res.content).toContain("lines 1-4 of armor.md are its frontmatter");
    expect(res.content).toContain("body starts at line 5");
    expect(fs.get(ARMOR)).toBe(TWO_LINES);
    expect(ctx.loreChanged).toBe(0);
  });

  // The welding guard the manuscript tool has, for the same reason: the range
  // carries its last line's terminator, and a replacement without one would
  // run the next line onto this text.
  it("restores the trailing newline the model omitted", async () => {
    await run("rewrite_lore_lines", {
      entity: "Ava", file: "armor.md", start_line: 6, end_line: 6, content: "银色的披风。",
    }, makeCtx());

    expect(fs.get(ARMOR)).toContain("银色的披风。\n磨损的护腕。");
  });

  it("deletes the lines when content is empty", async () => {
    const res = await run("rewrite_lore_lines", {
      entity: "Ava", file: "armor.md", start_line: 6, end_line: 7, content: "",
    }, makeCtx());

    expect(fs.get(ARMOR)).toBe(`---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n`);
    expect(res.content).toContain("Those lines are gone");
  });

  it("refuses a range past the end, naming the file's real length", async () => {
    const res = await run("rewrite_lore_lines", {
      entity: "Ava", file: "armor.md", start_line: 99, end_line: 99, content: "x",
    }, makeCtx());

    expect(res.content).toContain("past the end");
    expect(res.content).toContain("7 line(s)");
  });

  it("stays behind the plan gate like every other lore write", async () => {
    const ctx = makeCtx({ lorePlan: createPlanGate() });
    const res = await run("rewrite_lore_lines", {
      entity: "Ava", file: "armor.md", start_line: 6, end_line: 6, content: "x",
    }, ctx);

    expect(res.content).toContain("Error");
    expect(fs.get(ARMOR)).toBe(TWO_LINES);
  });
});

// ─── create_lore_facet ───────────────────────────────────────────────────────

/**
 * The tool exists because its absence was silent: every other write tool sends
 * the model's bytes through untouched, so a "new facet" written with
 * update_lore_file arrived with no `facet:` frontmatter, scanned as an inert
 * attachment, and was reported back as a successful write. These tests pin the
 * frontmatter it generates, the promotion path that rescues a file already in
 * that state, and the warning update_lore_file now emits instead of nothing.
 */
describe("create_lore_facet", () => {
  const DIR = `${PROJECT}/.ai-writer/lore/characters/ava`;

  it("writes facet frontmatter, so the new file scans as a facet", async () => {
    const res = await run("create_lore_facet", {
      entity: "Ava",
      title: "战甲形象",
      content: "通体漆黑的板甲。",
      keys: ["战甲", "板甲"],
      slot: "outfit",
      mode: "auto",
    }, makeRescanCtx());

    // Named after the title, not after anything the model had to invent.
    const file = res.content.match(/Created (\S+\.md)/)![1];
    const written = fs.get(`${DIR}/${file}`)!;
    expect(written).toContain('facet: "战甲形象"');
    expect(written).toContain('slot: "outfit"');
    expect(written).toContain('keys: ["战甲", "板甲"]');
    // The slot's default group lands because the model left it neutral.
    expect(written).toContain('stateGroup: "outfit"');
    expect(written).toContain("通体漆黑的板甲。");
    // The whole point: the scanner has to agree it is a facet.
    const scanned = await scanLore(PROJECT);
    const ava = scanned.characters[0];
    expect(ava.facets.map((f) => f.title)).toContain("战甲形象");
    expect(backupsOf()).toHaveLength(0); // nothing existed to back up
  });

  it("creates an outfit facet in the current identity of a renamed recreated preset", async () => {
    const id = crypto.randomUUID();
    fs.set(`${DIR}/state-groups.json`, JSON.stringify({
      version: 2, groups: [{ id, preset: "outfit", name: "Gala", description: "Court dress" }], deleted: ["outfit"],
    }));
    const ctx = makeRescanCtx({ loreIndex: await scanLore(PROJECT) });
    const res = await run("create_lore_facet", { entity: "Ava", title: "Cape", slot: "outfit", content: "Velvet." }, ctx);
    expect(res.content).toContain(`group=${id}`);
    expect(res.content).not.toContain("NOTE:");
    expect((await scanLore(PROJECT)).characters[0].facets.find((f) => f.title === "Cape")?.group).toBe(id);
  });

  it("promotes an existing attachment, keeping its text byte-for-byte", async () => {
    const ctx = makeRescanCtx();
    fs.set(`${DIR}/出征装束.md`, "出征时换上银色轻甲。\n");

    const res = await run("create_lore_facet", {
      entity: "Ava", title: "出征装束", file: "出征装束.md", keys: ["出征", "银甲"],
    }, ctx);

    expect(res.content).toContain("Promoted the attachment");
    expect(res.content).toContain("carried through unchanged");
    const written = fs.get(`${DIR}/出征装束.md`)!;
    expect(written).toContain('facet: "出征装束"');
    expect(written).toContain("出征时换上银色轻甲。");
    expect(fs.get(backupsOf()[0])).toBe("出征时换上银色轻甲。\n");
    const scanned = await scanLore(PROJECT);
    expect(scanned.characters[0].facets.map((f) => f.file)).toContain("出征装束.md");
  });

  it("explains keyword matching for a new ungrouped automatic facet without keywords", async () => {
    const res = await run("create_lore_facet", {
      entity: "Ava", title: "杂记", content: "一些无关的话。",
    }, makeCtx());
    expect(res.content).toContain("add keywords");
  });

  it("refuses a file that is already a facet, and points at the right tool", async () => {
    const res = await run("create_lore_facet", {
      entity: "Ava", title: "银甲", file: "armor.md", content: "x",
    }, makeCtx());
    expect(res.content).toContain("already a facet");
    expect(res.content).toContain("update_facet_meta");
    expect(fs.get(`${DIR}/armor.md`)).toBe(FACET_MD);
  });

  it("refuses a missing title, a missing body, a bad slot and a path escape", async () => {
    const ctx = makeCtx();
    const noTitle = await run("create_lore_facet", { entity: "Ava", content: "x" }, ctx);
    expect(noTitle.content).toContain("'title' argument is required");

    const noBody = await run("create_lore_facet", { entity: "Ava", title: "空的" }, ctx);
    expect(noBody.content).toContain("'content' argument is required");

    const badSlot = await run("create_lore_facet", {
      entity: "Ava", title: "数值", content: "x", slot: "stats",
    }, ctx);
    expect(badSlot.content).toContain("is not a facet slot");
    expect(badSlot.content).toContain("appearance");

    const escape = await run("create_lore_facet", {
      entity: "Ava", title: "x", content: "y", file: "../evil.md",
    }, ctx);
    expect(escape.content).toContain("plain .md filename");

    expect(ctx.loreChanged).toBe(0);
  });
});

describe.each([
  { tool: "create_lore_facet", args: { title: "Cape", content: "Velvet.", file: "cape.md" } },
  { tool: "update_facet_meta", args: { file: "armor.md" } },
] as const)("$tool group identity", ({ tool, args }) => {
  const dir = PROJECT + "/.ai-writer/lore/characters/ava";
  const manifestPath = dir + "/state-groups.json";
  const group = { id: "pose-id", name: "战斗姿态", description: "当前战斗姿态" };

  it("binds a display name to its stable ID on disk and in the running agent", async () => {
    const manifest = JSON.stringify({ version: 2, groups: [group] });
    fs.set(manifestPath, manifest);
    const ctx = makeCtx();
    const result = await run(tool, { entity: "Ava", ...args, group: group.name }, ctx);
    expect(result.content).toContain("group=pose-id");
    expect(fs.get(manifestPath)).toBe(manifest);
    expect(fs.get(dir + "/" + args.file)).toContain('stateGroup: "pose-id"');
    const [entity] = ctx.loreIndex.characters;
    expect(entity.stateGroups).toEqual([group]);
    expect(entity.facets.find((facet) => facet.file === args.file)?.group).toBe(group.id);
  });

  it("keeps the facet and group manifest intact when imported labels are ambiguous", async () => {
    const manifest = JSON.stringify({ version: 2, groups: [group, { ...group, id: "other-id" }] });
    fs.set(manifestPath, manifest);
    const original = fs.get(dir + "/" + args.file);
    const ctx = makeCtx();
    const result = await run(tool, { entity: "Ava", ...args, group: group.name }, ctx);
    expect(result.content).toContain("Error");
    expect(fs.get(manifestPath)).toBe(manifest);
    expect(fs.get(dir + "/" + args.file)).toBe(original);
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── update_facet_meta ───────────────────────────────────────────────────────

describe("update_facet_meta", () => {
  const ARMOR = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;

  it("rewrites only the frontmatter, carrying the body through verbatim", async () => {
    const ctx = makeCtx();
    const res = await run("update_facet_meta", {
      entity: "Ava", file: "armor.md",
      keys: ["战甲", "板甲", "银甲"], group: "outfit", priority: 2, mode: "always",
    }, ctx);

    expect(res.content).toContain("keys=[战甲, 板甲, 银甲]");
    expect(res.content).toContain("group=outfit");
    expect(res.content).toContain("mode=always");
    const written = fs.get(ARMOR)!;
    expect(written).toContain('facet: "战甲"');       // untouched field kept
    expect(written).toContain('stateGroup: "outfit"');
    expect(written).toContain("priority: 2");
    expect(written).toContain("mode: always");
    expect(written).toContain("她的战甲是黑色的。");   // body survived byte-for-byte
    expect(fs.get(backupsOf()[0])).toBe(FACET_MD);
    expect(ctx.loreChanged).toBe(1);
  });

  it("leaves omitted fields alone and can clear a group", async () => {
    const ctx = makeCtx();
    await run("update_facet_meta", { entity: "Ava", file: "armor.md", group: "outfit" }, ctx);
    await run("update_facet_meta", { entity: "Ava", file: "armor.md", title: "银甲" }, ctx);

    const written = fs.get(ARMOR)!;
    expect(written).toContain('facet: "银甲"');
    expect(written).toContain('stateGroup: "outfit"'); // survived the second call
    expect(written).toContain('keys: ["战甲", "板甲"]');

    const cleared = await run("update_facet_meta", { entity: "Ava", file: "armor.md", group: "" }, ctx);
    expect(cleared.content).toContain("group=none");
    expect(fs.get(ARMOR)).not.toContain("stateGroup:");
  });

  /**
   * `slot` — the facet's place in its category's type schema. Checked against
   * *this entity's* category rather than a global enum: tool schemas are built
   * per preset, not per run, so no wire enum can know which category is in play
   * (docs/feature/lore/lore-entry-type-plan.md phase 3).
   */
  it("sets a declared slot, normalised to the schema's casing", async () => {
    const res = await run(
      "update_facet_meta",
      { entity: "Ava", file: "armor.md", slot: " OUTFIT " },
      makeCtx(),
    );
    expect(res.content).toContain("slot=outfit");
    expect(fs.get(ARMOR)).toContain('slot: "outfit"');
  });

  it("refuses a slot the entity's category does not declare, and says which do", async () => {
    // `stats` is a TTRPG NPC slot; Ava is a novel character.
    const res = await run("update_facet_meta", { entity: "Ava", file: "armor.md", slot: "stats" }, makeCtx());
    expect(res.content).toMatch(/^Error:/);
    expect(res.content).toContain("appearance");
    expect(fs.get(ARMOR)).toBe(FACET_MD); // nothing written
  });

  it("clears the slot on an empty string, and carries it through unrelated edits", async () => {
    const ctx = makeCtx();
    await run("update_facet_meta", { entity: "Ava", file: "armor.md", slot: "outfit" }, ctx);
    // The regression that matters: an edit that never mentions `slot` must not
    // unclassify the facet on its way past.
    await run("update_facet_meta", { entity: "Ava", file: "armor.md", keys: ["战甲"] }, ctx);
    expect(fs.get(ARMOR)).toContain('slot: "outfit"');

    const cleared = await run("update_facet_meta", { entity: "Ava", file: "armor.md", slot: "" }, ctx);
    expect(cleared.content).toContain("slot=none");
    expect(fs.get(ARMOR)).not.toContain("slot:");
  });

  it("explains keyword matching when an ungrouped automatic facet loses its last keyword", async () => {
    const res = await run("update_facet_meta", { entity: "Ava", file: "armor.md", keys: [] }, makeCtx());
    expect(res.content).toContain("add keywords");
  });

  it("allows a state group to select an automatic facet with no keywords", async () => {
    const res = await run("update_facet_meta", { entity: "Ava", file: "armor.md", keys: [], group: "outfit" }, makeCtx());
    expect(res.content).toContain("group=outfit");
    expect(res.content).not.toContain("NOTE:");
  });

  it("refuses index.md, non-facet files, unknown files and empty edits", async () => {
    const ctx = makeCtx();
    fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/notes.md`, "just an attachment");

    const reserved = await run("update_facet_meta", { entity: "Ava", file: "index.md", title: "x" }, ctx);
    expect(reserved.content).toContain("app-managed");

    const inert = await run("update_facet_meta", { entity: "Ava", file: "notes.md", title: "x" }, ctx);
    expect(inert.content).toContain("is not a facet");

    const missing = await run("update_facet_meta", { entity: "Ava", file: "ghost.md", title: "x" }, ctx);
    expect(missing.content).toContain("does not exist");

    const noop = await run("update_facet_meta", { entity: "Ava", file: "armor.md" }, ctx);
    expect(noop.content).toContain("at least one of");

    const escape = await run("update_facet_meta", { entity: "Ava", file: "../evil.md", title: "x" }, ctx);
    expect(escape.content).toContain("plain .md filename");

    expect(fs.get(ARMOR)).toBe(FACET_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── delete_lore_file ────────────────────────────────────────────────────────

describe("delete_lore_file", () => {
  const ARMOR = `${PROJECT}/.ai-writer/lore/characters/ava/armor.md`;

  it("backs up then removes one facet, leaving the entity intact", async () => {
    const ctx = makeCtx();
    const res = await run("delete_lore_file", {
      entity: "Ava", file: "armor.md", reason: "merged into index",
    }, ctx);

    expect(res.content).toContain("Deleted armor.md");
    expect(fs.has(ARMOR)).toBe(false);
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/ava/index.md`)).toBe(INDEX_MD);
    expect(fs.get(backupsOf()[0])).toBe(FACET_MD); // recoverable
    // The run snapshot forgets it, so a later call in the same run sees reality.
    expect(ctx.loreIndex.characters[0].facets).toHaveLength(0);
    expect(ctx.loreIndex.characters[0].mdFiles).toEqual(["index.md"]);
    expect(ctx.loreChanged).toBe(1);
  });

  it("refuses index.md / images.md and reports a file that is not there", async () => {
    const ctx = makeCtx();
    for (const file of ["index.md", "images.md", "Index.md"]) {
      const res = await run("delete_lore_file", { entity: "Ava", file }, ctx);
      expect(res.content).toContain("app-managed");
    }
    const ghost = await run("delete_lore_file", { entity: "Ava", file: "ghost.md" }, ctx);
    expect(ghost.content).toContain("does not exist");
    expect(fs.get(ARMOR)).toBe(FACET_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── propose_lore_plan + the gate on every lore write ────────────────────────

const dirOf = (cat: string, id: string) => `${PROJECT}/.ai-writer/lore/${cat}/${id}`;
const AVA_INDEX = `${dirOf("characters", "ava")}/index.md`;
const NEW_INDEX = `---\nname: Ava\naliases: []\ncategory: characters\nsummary: "now a queen"\n---\n\n# Ava\n`;

// ─── update_lore_file guards: rename / dict / alias hijack ───────────────────

describe("update_lore_file frontmatter guards", () => {
  it("refuses a rename through a whole-file write, pointing at move_lore_entity", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_file", {
      entity: "Ava",
      content: `---\nname: Eve\naliases: []\ncategory: characters\nsummary: "x"\n---\n\n# Eve\n`,
    }, ctx);
    expect(res.content).toContain("renaming");
    expect(res.content).toContain("move_lore_entity");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
  });

  it("refuses flipping the author-owned dict flag", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_file", {
      entity: "Ava",
      content: `---\nname: Ava\naliases: []\ncategory: characters\nsummary: "x"\ndict: true\n---\n\n# Ava\n`,
    }, ctx);
    expect(res.content).toContain("dict");
    expect(res.content).toContain("author");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
  });

  it("refuses an alias another entity answers to, teaching the merge order", async () => {
    const ctx = makeCtx();
    ctx.loreIndex.characters.push({
      ...ctx.loreIndex.characters[0], id: "kael", name: "Kael", aliases: ["凯尔"],
      dirPath: dirOf("characters", "kael"),
    });
    const res = await run("update_lore_file", {
      entity: "Ava",
      content: `---\nname: Ava\naliases:\n  - "凯尔"\ncategory: characters\nsummary: "x"\n---\n\n# Ava\n`,
    }, ctx);
    expect(res.content).toContain('already resolves to entity "Kael"');
    expect(res.content).toContain("delete the losing entity");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
  });
});

// ─── gallery & avatar tools ──────────────────────────────────────────────────

const AVA_DIR = dirOf("characters", "ava");
const IMAGES_MD = `## portrait.png\nslot: portrait\n正装肖像\n\n## battle.png\n战斗场景\n`;

/** Give Ava a two-image gallery, on disk and in the run snapshot. */
function withGallery(ctx: ReturnType<typeof makeCtx>) {
  fs.set(`${AVA_DIR}/images.md`, IMAGES_MD);
  fs.set(`${AVA_DIR}/portrait.png`, "PNG1");
  fs.set(`${AVA_DIR}/battle.png`, "PNG2");
  ctx.loreIndex.characters[0].images = [
    { file: "portrait.png", desc: "正装肖像", slot: "portrait", absPath: `${AVA_DIR}/portrait.png` },
    { file: "battle.png", desc: "战斗场景", slot: null, absPath: `${AVA_DIR}/battle.png` },
  ];
  return ctx;
}

describe("add_lore_image", () => {
  // The gap this tool exists to close: before it, the ONLY agent path that
  // ended with a picture in an entity's gallery was generate_image — so asked
  // to file a picture the project already had, the model reached for the tool
  // that draws one (and charges for it).
  it("copies a project image into the gallery with its description and slot", async () => {
    const ctx = withGallery(makeCtx());
    fs.set(`${PROJECT}/素材/立绘.png`, "NEWPNG");

    const res = await run("add_lore_image", {
      entity: "Ava", path: `${PROJECT}/素材/立绘.png`, desc: "新画的立绘", slot: "Portrait",
    }, ctx);

    expect(res.content).toContain("立绘.png");
    expect(res.content).toContain("slot portrait"); // normalised to declared casing
    expect(fs.get(`${AVA_DIR}/立绘.png`)).toBe("NEWPNG");
    expect(fs.get(`${PROJECT}/素材/立绘.png`)).toBe("NEWPNG"); // source untouched
    const md = fs.get(`${AVA_DIR}/images.md`)!;
    expect(md).toContain("## 立绘.png");
    expect(md).toContain("新画的立绘");
    expect(fs.get(backupsOf()[0])).toBe(IMAGES_MD);
    expect(ctx.loreIndex.characters[0].images.map((i) => i.file)).toContain("立绘.png");
    expect(ctx.loreChanged).toBe(1);
  });

  it("warns when no description was given — a text-only model would see only a filename", async () => {
    const ctx = withGallery(makeCtx());
    fs.set(`${PROJECT}/素材/无名.png`, "X");
    const res = await run("add_lore_image", { entity: "Ava", path: `${PROJECT}/素材/无名.png` }, ctx);
    expect(res.content).toContain("no description");
    expect(res.content).toContain("update_lore_image");
  });

  it("auto-numbers a name the entity already uses, rather than overwriting", async () => {
    const ctx = withGallery(makeCtx());
    fs.set(`${PROJECT}/素材/portrait.png`, "OTHER");
    await run("add_lore_image", { entity: "Ava", path: `${PROJECT}/素材/portrait.png` }, ctx);
    expect(fs.get(`${AVA_DIR}/portrait.png`)).toBe("PNG1"); // the original survives
    expect(fs.get(`${AVA_DIR}/portrait-2.png`)).toBe("OTHER");
  });

  it("refuses a missing file, a non-image, and an undeclared slot", async () => {
    const ctx = withGallery(makeCtx());
    const missing = await run("add_lore_image", { entity: "Ava", path: `${PROJECT}/无.png` }, ctx);
    expect(missing.content).toContain("no file at");

    fs.set(`${PROJECT}/素材/说明.txt`, "x");
    const notImage = await run("add_lore_image", { entity: "Ava", path: `${PROJECT}/素材/说明.txt` }, ctx);
    expect(notImage.content).toContain("not an image file");

    fs.set(`${PROJECT}/素材/图.png`, "X");
    const badSlot = await run("add_lore_image", {
      entity: "Ava", path: `${PROJECT}/素材/图.png`, slot: "nope",
    }, ctx);
    expect(badSlot.content).toContain("not an image slot");

    expect(fs.get(`${AVA_DIR}/images.md`)).toBe(IMAGES_MD);
    expect(ctx.loreChanged).toBe(0);
  });

  it("points at generate_image when no path was given, and vice versa", async () => {
    const ctx = withGallery(makeCtx());
    const res = await run("add_lore_image", { entity: "Ava" }, ctx);
    expect(res.content).toContain("generate_image");
  });
});

describe("update_lore_image", () => {
  it("updates the description, carrying the slot through, with a backup", async () => {
    const ctx = withGallery(makeCtx());
    const res = await run("update_lore_image", {
      entity: "Ava", file: "portrait.png", desc: "新版正装肖像",
    }, ctx);
    expect(res.content).toContain('desc="新版正装肖像"');
    expect(res.content).toContain("slot=portrait"); // carried, not dropped
    const md = fs.get(`${AVA_DIR}/images.md`)!;
    expect(md).toContain("slot: portrait");
    expect(md).toContain("新版正装肖像");
    expect(fs.get(backupsOf()[0])).toBe(IMAGES_MD);
    expect(ctx.loreIndex.characters[0].images[0].desc).toBe("新版正装肖像");
    expect(ctx.loreChanged).toBe(1);
  });

  it("sets a declared slot (normalised) and clears it on an empty string", async () => {
    const ctx = withGallery(makeCtx());
    const set = await run("update_lore_image", { entity: "Ava", file: "battle.png", slot: "Expression" }, ctx);
    expect(set.content).toContain("slot=expression");
    expect(fs.get(`${AVA_DIR}/images.md`)).toContain("slot: expression");

    const clear = await run("update_lore_image", { entity: "Ava", file: "portrait.png", slot: "" }, ctx);
    expect(clear.content).toContain("slot=none");
    expect(fs.get(`${AVA_DIR}/images.md`)).not.toContain("slot: portrait");
  });

  it("refuses an undeclared slot, an unknown file, and an empty edit", async () => {
    const ctx = withGallery(makeCtx());
    const badSlot = await run("update_lore_image", { entity: "Ava", file: "portrait.png", slot: "nope" }, ctx);
    expect(badSlot.content).toContain("not an image slot");
    expect(badSlot.content).toContain("portrait"); // teaches the declared ids

    const ghost = await run("update_lore_image", { entity: "Ava", file: "ghost.png", desc: "x" }, ctx);
    expect(ghost.content).toContain("not in the gallery");
    expect(ghost.content).toContain("portrait.png, battle.png");

    const empty = await run("update_lore_image", { entity: "Ava", file: "portrait.png" }, ctx);
    expect(empty.content).toContain("pass 'desc'");
    expect(fs.get(`${AVA_DIR}/images.md`)).toBe(IMAGES_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

describe("delete_lore_image", () => {
  it("moves the binary into backups, drops the entry, and patches the snapshot", async () => {
    const ctx = withGallery(makeCtx());
    const res = await run("delete_lore_image", { entity: "Ava", file: "battle.png", reason: "重复" }, ctx);
    expect(res.content).toContain("Deleted gallery image battle.png");
    expect(fs.has(`${AVA_DIR}/battle.png`)).toBe(false);
    // Both recovery pieces exist: the moved binary and the images.md snapshot.
    expect(backupsOf().some((p) => fs.get(p) === "PNG2")).toBe(true);
    expect(backupsOf().some((p) => fs.get(p) === IMAGES_MD)).toBe(true);
    expect(fs.get(`${AVA_DIR}/images.md`)).not.toContain("battle.png");
    expect(ctx.loreIndex.characters[0].images.map((i) => i.file)).toEqual(["portrait.png"]);
    expect(ctx.loreChanged).toBe(1);
  });

  it("errors on a file that is not in the gallery", async () => {
    const ctx = withGallery(makeCtx());
    const res = await run("delete_lore_image", { entity: "Ava", file: "ghost.png" }, ctx);
    expect(res.content).toContain("not in the gallery");
    expect(fs.get(`${AVA_DIR}/images.md`)).toBe(IMAGES_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

describe("set_lore_avatar", () => {
  it("promotes a gallery image, moving the old avatar into backups first", async () => {
    const ctx = withGallery(makeCtx());
    fs.set(`${AVA_DIR}/avatar.png`, "OLD_AVATAR");
    ctx.loreIndex.characters[0].avatarPath = `${AVA_DIR}/avatar.png`;

    const res = await run("set_lore_avatar", { entity: "Ava", file: "portrait.png" }, ctx);
    expect(res.content).toContain('Set the avatar of entity "Ava"');
    expect(fs.get(`${AVA_DIR}/avatar.png`)).toBe("PNG1"); // copied, source kept
    expect(fs.get(`${AVA_DIR}/portrait.png`)).toBe("PNG1");
    expect(backupsOf().some((p) => fs.get(p) === "OLD_AVATAR")).toBe(true);
    expect(ctx.loreIndex.characters[0].avatarPath).toBe(`${AVA_DIR}/avatar.png`);
    expect(ctx.loreChanged).toBe(1);
  });

  it("refuses an unknown source and a format avatars cannot use", async () => {
    const ctx = withGallery(makeCtx());
    const ghost = await run("set_lore_avatar", { entity: "Ava", file: "ghost.png" }, ctx);
    expect(ghost.content).toContain("neither a gallery image");

    fs.set(`${PROJECT}/anim.gif`, "GIF");
    const gif = await run("set_lore_avatar", { entity: "Ava", file: "anim.gif" }, ctx);
    expect(gif.content).toContain("png/jpg/jpeg/webp");
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── copy_lore_file ──────────────────────────────────────────────────────────

describe("copy_lore_file", () => {
  /** Ava with a gallery, plus an empty-ish Kael to receive copies. */
  function mergeCtx() {
    const ctx = withGallery(makeCtx());
    fs.set(`${dirOf("characters", "kael")}/index.md`, `---\nname: Kael\naliases: []\ncategory: characters\nsummary: "the rival"\n---\n\n# Kael\n`);
    ctx.loreIndex.characters.push({
      ...makeLoreIndexEntity("kael", "Kael"),
    });
    ctx.lorePlan!.steps.push({ action: "update", entity: "Kael", detail: "receive Ava's material" });
    return ctx;
  }
  const makeLoreIndexEntity = (id: string, name: string) => ({
    id, category: "characters", dirPath: dirOf("characters", id), name,
    aliases: [], summary: "", avatarPath: null, mdFiles: ["index.md"], images: [], facets: [],
  }) as unknown as LoreIndex[string][number];

  it("copies a facet .md byte for byte and patches the target snapshot", async () => {
    const ctx = mergeCtx();
    const res = await run("copy_lore_file", { from_entity: "Ava", file: "armor.md", to_entity: "Kael" }, ctx);
    expect(res.content).toContain('Copied armor.md from "Ava" to "Kael"');
    expect(fs.get(`${dirOf("characters", "kael")}/armor.md`)).toBe(FACET_MD); // verbatim
    expect(fs.get(`${AVA_DIR}/armor.md`)).toBe(FACET_MD); // source untouched
    const kael = ctx.loreIndex.characters.find((e) => e.name === "Kael")!;
    expect(kael.mdFiles).toContain("armor.md");
    expect(kael.facets.map((f) => f.title)).toContain("战甲");
    expect(ctx.loreChanged).toBe(1);
  });

  const copiedGroup = { id: "form-id", name: "魔力形态", description: "仅记录实际变身" };
  const targetDir = dirOf("characters", "kael");
  const manifestFile = "state-groups.json";
  const firstForm = "---\r\nfacet: Young\r\nstateGroup: form-id\r\nvendor: keep\r\n---\r\n\r\nyoung\r\n";

  it("copies a custom group with the first member and keeps the target's edits for later copies", async () => {
    const ctx = mergeCtx();
    fs.set(AVA_DIR + "/" + manifestFile, JSON.stringify({ version: 2, groups: [copiedGroup] }));
    fs.set(AVA_DIR + "/young.md", firstForm);
    const args = { from_entity: "Ava", file: "young.md", to_entity: "Kael" };
    expect((await run("copy_lore_file", args, ctx)).content).toContain("Copied young.md");
    expect(ctx.loreIndex.characters.find((e) => e.name === "Kael")?.stateGroups).toEqual([copiedGroup]);
    expect(JSON.parse(fs.get(targetDir + "/" + manifestFile)!).groups).toEqual([copiedGroup]);
    expect(fs.get(targetDir + "/young.md")).toBe(firstForm);
    const local = { ...copiedGroup, name: "当前形态" };
    fs.set(targetDir + "/" + manifestFile, JSON.stringify({ version: 2, groups: [local] }));
    fs.set(AVA_DIR + "/elder.md", firstForm.replace("Young", "Elder"));
    expect((await run("copy_lore_file", { ...args, file: "elder.md" }, ctx)).content).toContain("Copied elder.md");
    const refreshed = (await scanLore(PROJECT)).characters.find((e) => e.name === "Kael")!;
    expect(refreshed.stateGroups).toEqual([local]);
    expect(refreshed.facets.map((facet) => facet.group)).toEqual([local.id, local.id]);
  });

  it("keeps the predecessor of a copied recreated preset retired on later scans", async () => {
    const ctx = mergeCtx();
    const group = { ...copiedGroup, preset: "appearance" };
    fs.set(AVA_DIR + "/" + manifestFile, JSON.stringify({ version: 2, groups: [group], deleted: ["appearance"] }));
    fs.set(AVA_DIR + "/young.md", firstForm);
    const res = await run("copy_lore_file", { from_entity: "Ava", file: "young.md", to_entity: "Kael" }, ctx);
    expect(res.content).toContain("Copied young.md");
    fs.set(targetDir + "/older.md", firstForm.replace("form-id", "appearance"));
    const target = (await scanLore(PROJECT)).characters.find((e) => e.name === "Kael")!;
    expect(target.stateGroups).toEqual([group]);
    expect(target.facets.find((facet) => facet.file === "older.md")?.group).toBeNull();
  });

  it.each([
    { destination: [{ ...copiedGroup, id: "other-id" }], deleted: [], sourceDeleted: [] },
    { destination: [], deleted: [copiedGroup.id], sourceDeleted: [] },
    { destination: [], deleted: [], sourceDeleted: [copiedGroup.id] },
    { destination: [{ id: "appearance", name: "Looks", description: "Appearance" }], deleted: [], sourceDeleted: [] },
    { destination: [], deleted: ["appearance"], sourceDeleted: [] },
  ])("leaves the whole target intact on a group identity conflict %j", async ({ destination, deleted, sourceDeleted }) => {
    const ctx = mergeCtx();
    const sourceGroups = sourceDeleted.length ? [] : [{ ...copiedGroup, preset: "appearance" }];
    fs.set(AVA_DIR + "/" + manifestFile, JSON.stringify({ version: 2, groups: sourceGroups, deleted: sourceDeleted }));
    fs.set(AVA_DIR + "/young.md", firstForm);
    const targetManifest = JSON.stringify({ version: 2, groups: destination, deleted });
    fs.set(targetDir + "/" + manifestFile, targetManifest);
    const result = await run("copy_lore_file", { from_entity: "Ava", file: "young.md", to_entity: "Kael" }, ctx);
    expect(result.content).toMatch(/error/i);
    expect(fs.get(targetDir + "/" + manifestFile)).toBe(targetManifest);
    expect(fs.has(targetDir + "/young.md")).toBe(false);
    expect(ctx.loreChanged).toBe(0);
  });

  it("copies a gallery image with its description and slot", async () => {
    const ctx = mergeCtx();
    const res = await run("copy_lore_file", { from_entity: "Ava", file: "portrait.png", to_entity: "Kael" }, ctx);
    expect(res.content).toContain("Copied gallery image portrait.png");
    expect(fs.get(`${dirOf("characters", "kael")}/portrait.png`)).toBe("PNG1");
    const md = fs.get(`${dirOf("characters", "kael")}/images.md`)!;
    expect(md).toContain("## portrait.png");
    expect(md).toContain("slot: portrait");
    expect(md).toContain("正装肖像");
  });

  it("restores facet gallery links after copying the matching image separately and guards ID conflicts", async () => {
    const ctx = mergeCtx();
    const id = "00000000-0000-0000-0000-000000000001";
    const sourceImage = ctx.loreIndex.characters[0].images.find(image => image.file === "portrait.png")!;
    sourceImage.id = id;
    fs.set(`${AVA_DIR}/images.md`, IMAGES_MD.replace("slot: portrait\n", `slot: portrait\nimage-id: ${id}\n`));
    fs.set(`${AVA_DIR}/armor.md`, FACET_MD.replace("---\n", `---\nimageIds: ["${id}"]\n`));
    const target = ctx.loreIndex.characters.find(entity => entity.name === "Kael")!;
    const copy = { from_entity: "Ava", file: "portrait.png", to_entity: "Kael" };
    const facetResult = await run("copy_lore_file", { ...copy, file: "armor.md" }, ctx);
    expect(facetResult.content).toContain("linked images are missing");
    expect(resolveFacetImages(target, target.facets[0])).toEqual([]);

    const imageResult = await run("copy_lore_file", { ...copy, new_file: "look.png" }, ctx);
    expect(imageResult.content).toContain("Copied gallery image");
    expect(resolveFacetImages(target, target.facets[0])).toMatchObject([{ id, file: "look.png" }]);

    const again = await run("copy_lore_file", copy, ctx);
    expect(again.content).toContain("the same ID and bytes");
    expect(target.images).toHaveLength(1);
    fs.set(target.dirPath + "/look.png", "different copy");
    const conflict = await run("copy_lore_file", copy, ctx);
    expect(conflict.content).toContain("different or unavailable content");
    expect(fs.get(target.dirPath + "/look.png")).toBe("different copy");
    expect(target.images).toHaveLength(1);
  });

  it("refuses a colliding target name until new_file resolves it", async () => {
    const ctx = mergeCtx();
    fs.set(`${dirOf("characters", "kael")}/armor.md`, "already here");
    const clash = await run("copy_lore_file", { from_entity: "Ava", file: "armor.md", to_entity: "Kael" }, ctx);
    expect(clash.content).toContain("already exists");
    expect(clash.content).toContain("new_file");
    expect(fs.get(`${dirOf("characters", "kael")}/armor.md`)).toBe("already here");

    const renamed = await run("copy_lore_file", {
      from_entity: "Ava", file: "armor.md", to_entity: "Kael", new_file: "old-armor.md",
    }, ctx);
    expect(renamed.content).toContain("as old-armor.md");
    expect(fs.get(`${dirOf("characters", "kael")}/old-armor.md`)).toBe(FACET_MD);
  });

  it("refuses the same entity, reserved files, and a missing source", async () => {
    const ctx = mergeCtx();
    const same = await run("copy_lore_file", { from_entity: "Ava", file: "armor.md", to_entity: "阿瓦" }, ctx);
    expect(same.content).toContain("same entity");

    const reserved = await run("copy_lore_file", { from_entity: "Ava", file: "index.md", to_entity: "Kael" }, ctx);
    expect(reserved.content).toContain("app-managed");

    const ghost = await run("copy_lore_file", { from_entity: "Ava", file: "ghost.md", to_entity: "Kael" }, ctx);
    expect(ghost.content).toContain("does not exist");
    expect(ghost.content).toContain("gallery images");
    expect(ctx.loreChanged).toBe(0);
  });
});

describe("lore plan gate", () => {
  /** A context whose author has approved nothing yet. */
  const unplanned = (overrides: Partial<ToolContext> = {}) =>
    makeCtx({ lorePlan: createPlanGate(), ...overrides });

  it("refuses every lore write until a plan is approved", async () => {
    const ctx = unplanned();
    const calls: [ToolId, object][] = [
      ["create_lore_entity", { name: "Kael", category: "characters", summary: "x", content: "y" }],
      ["create_lore_facet", { entity: "Ava", title: "战甲形象", content: "x" }],
      ["update_lore_file", { entity: "Ava", content: NEW_INDEX }],
      ["update_lore_meta", { entity: "Ava", summary: "queen" }],
      ["append_lore_file", { entity: "Ava", content: "另一段" }],
      ["edit_lore_file", { entity: "Ava", find: "# Ava", replace: "# 阿瓦" }],
      ["move_lore_entity", { entity: "Ava", new_category: "factions" }],
      ["delete_lore_entity", { entity: "Ava" }],
    ];
    for (const [tool, args] of calls) {
      const res = await run(tool, args, ctx);
      expect(res.content).toContain("need an approved plan");
    }
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
    expect(backupsOf()).toHaveLength(0);
    expect(ctx.loreChanged).toBe(0);
  });

  it("hands back the approved plan, with where its steps sit in the run", async () => {
    const ctx = unplanned({ requestPlanApproval: async () => ({ approved: true }) });
    const first = await run("propose_lore_plan", {
      summary: "整理",
      steps: [
        { action: "update", entity: "Ava", file: "index.md", detail: "改简介" },
        { action: "delete", entity: "Ava", file: "armor.md", detail: "删旧战甲" },
      ],
    }, ctx);
    expect(first.plan).toMatchObject({ summary: "整理", offset: 0 });
    expect(first.plan?.steps).toHaveLength(2);

    // A second plan appends to the gate, so its steps are numbered after the
    // first's — which is how a write's step index finds the right ledger.
    const second = await run("propose_lore_plan", {
      steps: [{ action: "create", entity: "Kael", detail: "补一条" }],
    }, ctx);
    expect(second.plan?.offset).toBe(2);
  });

  it("hands back no plan when the author rejected it", async () => {
    const ctx = unplanned({ requestPlanApproval: async () => ({ approved: false, reason: "不要" }) });
    const res = await run("propose_lore_plan", {
      steps: [{ action: "update", entity: "Ava", detail: "x" }],
    }, ctx);
    expect(res.plan).toBeUndefined();
  });

  it("records the step a write carried out, and the write it turned away", async () => {
    const ctx = unplanned({ requestPlanApproval: async () => ({ approved: true }) });
    await run("propose_lore_plan", {
      steps: [{ action: "update", entity: "Ava", file: "index.md", detail: "改简介" }],
    }, ctx);

    await run("update_lore_file", { entity: "Ava", content: NEW_INDEX }, ctx);
    expect(ctx.lorePlan!.matched.get("t1")).toBe(0);
    expect(ctx.lorePlan!.refused.has("t1")).toBe(false);

    await run("delete_lore_entity", { entity: "Ava" }, ctx);
    expect(ctx.lorePlan!.refused.has("t1")).toBe(true);
  });

  it("stops before deleting an entry, and a skip leaves it and the plan standing", async () => {
    const cards: object[] = [];
    const ctx = unplanned({
      requestPlanApproval: async () => ({ approved: true }),
      requestApproval: async (p) => { cards.push(p); return { approved: false }; },
    });
    await run("propose_lore_plan", { steps: [{ action: "delete", entity: "Ava", detail: "与主角重复" }] }, ctx);

    const res = await run("delete_lore_entity", { entity: "Ava" }, ctx);

    expect(cards[0]).toMatchObject({
      kind: "loreStep",
      trigger: "deleteEntity",
      entity: "Ava",
      detail: "与主角重复",
      stepNumber: 1,
      stepTotal: 1,
    });
    // A skip is not a rejection of the plan — the model is told the rest stands.
    expect(res.content).toContain("SKIPPED");
    expect(res.content).toContain("rest of the approved plan still stands");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
    expect(ctx.lorePlan!.skipped.has("t1")).toBe(true);
  });

  it("deletes the entry once the author approves the step", async () => {
    const cards: object[] = [];
    const ctx = unplanned({
      requestPlanApproval: async () => ({ approved: true }),
      requestApproval: async (p) => { cards.push(p); return { approved: true }; },
    });
    await run("propose_lore_plan", { steps: [{ action: "delete", entity: "Ava", detail: "与主角重复" }] }, ctx);

    const res = await run("delete_lore_entity", { entity: "Ava" }, ctx);

    expect(cards).toHaveLength(1);
    expect(res.content).toContain("Deleted lore entity");
    // A folder record the ledger can undo: where it was, where it went.
    expect(res.change).toMatchObject({
      path: ".ai-writer/lore/characters/ava",
      entity: "Ava",
      action: "delete",
      dir: true,
    });
    expect(res.change?.backupPath).toContain(".ai-writer/backups/deleted-");
  });

  it("keeps today's behaviour on a surface that cannot show the card", async () => {
    const ctx = unplanned({
      requestPlanApproval: async () => ({ approved: true }),
      requestApproval: undefined,
    });
    await run("propose_lore_plan", { steps: [{ action: "delete", entity: "Ava", detail: "与主角重复" }] }, ctx);

    const res = await run("delete_lore_entity", { entity: "Ava" }, ctx);
    expect(res.content).toContain("Deleted lore entity");
  });

  it("stops a write that replaces most of a long entry, and lets a correction through", async () => {
    const LONG_PATH = `${PROJECT}/.ai-writer/lore/characters/ava/long.md`;
    const longBody = "开头一句独特的话。" + "旧".repeat(250);
    fs.set(LONG_PATH, longBody);
    const cards: object[] = [];
    const ctx = unplanned({
      requestPlanApproval: async () => ({ approved: true }),
      requestApproval: async (p) => { cards.push(p); return { approved: false }; },
    });
    await run("propose_lore_plan", {
      steps: [{ action: "update", entity: "Ava", file: "long.md", detail: "重写长特征" }],
    }, ctx);

    // A correction: a few characters of a long entry. Goes straight through.
    const small = await run("edit_lore_file", { entity: "Ava", file: "long.md", find: "独特", replace: "特别" }, ctx);
    expect(cards).toHaveLength(0);
    expect(small.content).not.toContain("SKIPPED");

    // A replacement of nearly all of it stops, and the skip leaves the file alone.
    const before = fs.get(LONG_PATH)!;
    const big = await run("update_lore_file", { entity: "Ava", file: "long.md", content: "新".repeat(260) }, ctx);
    expect(cards[0]).toMatchObject({ kind: "loreStep", trigger: "majorRewrite", file: "long.md" });
    expect(big.content).toContain("SKIPPED");
    expect(fs.get(LONG_PATH)).toBe(before);
  });

  it("lets exactly the approved steps through and refuses the rest", async () => {
    const seen: LorePlan[] = [];
    const ctx = unplanned({
      requestPlanApproval: async (p) => { seen.push(p); return { approved: true }; },
    });

    const plan = await run("propose_lore_plan", {
      summary: "整理重复条目",
      steps: [{ action: "update", entity: "Ava", file: "index.md", detail: "把 summary 改成 queen" }],
    }, ctx);
    expect(seen).toHaveLength(1);
    expect(seen[0].steps[0]).toMatchObject({ action: "update", entity: "Ava", file: "index.md" });
    expect(plan.content).toContain("Plan approved");

    // Covered: goes through, and the step's detail rides back with the result
    // so the log shows intent and outcome together.
    const ok = await run("update_lore_file", { entity: "Ava", content: NEW_INDEX }, ctx);
    expect(ok.content).toContain("Plan step: 把 summary 改成 queen");
    expect(fs.get(AVA_INDEX)).toBe(NEW_INDEX);

    // Same entity, action nobody approved.
    const off = await run("delete_lore_entity", { entity: "Ava" }, ctx);
    expect(off.content).toContain('does not cover "delete"');
    expect(off.content).toContain("update Ava / index.md — 把 summary 改成 queen");
    expect(fs.has(AVA_INDEX)).toBe(true);
  });

  it("matches through aliases but holds the file the step pinned", async () => {
    const ctx = unplanned();
    await run("propose_lore_plan", {
      steps: [{ action: "update", entity: "Ava", file: "index.md", detail: "改 summary" }],
    }, ctx);

    // "阿瓦" is Ava's alias — the same entity, so the gate must not refuse it.
    const alias = await run("update_lore_file", { entity: "阿瓦", content: NEW_INDEX }, ctx);
    expect(alias.content).toContain("Wrote index.md");

    const otherFile = await run("update_lore_file", {
      entity: "Ava", file: "armor.md",
      content: `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n换成银色。`,
    }, ctx);
    expect(otherFile.content).toContain("does not cover");
    expect(fs.get(`${dirOf("characters", "ava")}/armor.md`)).toBe(FACET_MD);
  });

  it("does not let a file-scoped step authorise a whole-entity action", async () => {
    const ctx = unplanned();
    await run("propose_lore_plan", {
      steps: [{ action: "delete", entity: "Ava", file: "armor.md", detail: "退役战甲特征" }],
    }, ctx);

    // Approving "drop this one facet" must never green-light "drop Ava".
    const entity = await run("delete_lore_entity", { entity: "Ava" }, ctx);
    expect(entity.content).toContain("does not cover");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);

    const facet = await run("delete_lore_file", { entity: "Ava", file: "armor.md" }, ctx);
    expect(facet.content).toContain("Deleted armor.md");
  });

  it("hands a rejection back verbatim and keeps the gate shut", async () => {
    const ctx = unplanned({
      requestPlanApproval: async () => ({ approved: false, reason: "别删阿瓦" }),
    });
    const res = await run("propose_lore_plan", {
      steps: [{ action: "delete", entity: "Ava", detail: "重复条目" }],
    }, ctx);

    expect(res.content).toContain("REJECTED");
    expect(res.content).toContain("别删阿瓦");
    const blocked = await run("delete_lore_entity", { entity: "Ava" }, ctx);
    expect(blocked.content).toContain("was not approved");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
  });

  it("appends a second approved plan instead of revoking the first", async () => {
    const ctx = unplanned();
    await run("propose_lore_plan", {
      steps: [{ action: "update", entity: "Ava", detail: "改 summary" }],
    }, ctx);
    const second = await run("propose_lore_plan", {
      steps: [{ action: "create", entity: "Kael", detail: "新增对手" }],
    }, ctx);
    // The unfinished step rides along so the fresh list doesn't bury it.
    expect(second.content).toContain("Still outstanding from earlier");
    expect(second.content).toContain("update Ava — 改 summary");

    expect((await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival", content: "# Kael",
    }, ctx)).content).toContain("Created lore entity");
    expect((await run("update_lore_file", { entity: "Ava", content: NEW_INDEX }, ctx)).content)
      .toContain("Wrote index.md");
  });

  it("validates the steps payload before troubling the author", async () => {
    let asked = 0;
    const ctx = unplanned({
      requestPlanApproval: async () => { asked++; return { approved: true }; },
    });

    expect((await run("propose_lore_plan", { steps: [] }, ctx)).content)
      .toContain("at least one change");
    expect((await run("propose_lore_plan", {
      steps: [{ action: "rewrite", entity: "Ava", detail: "x" }],
    }, ctx)).content).toContain("must be one of");
    expect((await run("propose_lore_plan", {
      steps: [{ action: "update", entity: "Ava" }],
    }, ctx)).content).toContain("missing 'detail'");
    expect(asked).toBe(0);
  });
});

// ─── move_lore_entity ────────────────────────────────────────────────────────

describe("move_lore_entity", () => {
  it("renames with a folder re-slug, keeps the old name as an alias, and backs up index.md", async () => {
    const ctx = makeCtx();
    const res = await run("move_lore_entity", { entity: "Ava", new_name: "Ava Reyne" }, ctx);

    expect(res.content).toContain('renamed to "Ava Reyne"');
    // The folder follows the name (saveEntityMetaAndBody re-slugs on rename),
    // and the result says where the entity now lives.
    expect(res.content).toContain(dirOf("characters", "ava_reyne"));
    expect(fs.has(`${dirOf("characters", "ava")}/index.md`)).toBe(false);
    const written = fs.get(`${dirOf("characters", "ava_reyne")}/index.md`)!;
    expect(written).toContain('name: "Ava Reyne"');
    expect(written).toContain('"Ava"'); // old name still matches earlier chapters
    expect(written).toContain('"阿瓦"'); // pre-existing alias survived
    expect(fs.get(`${dirOf("characters", "ava_reyne")}/armor.md`)).toBe(FACET_MD); // siblings travelled
    expect(ctx.loreIndex.characters[0].dirPath).toBe(dirOf("characters", "ava_reyne"));
    expect(fs.get(backupsOf()[0])).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(1);
  });

  it("drops the old name when the author is fixing a mistake", async () => {
    const ctx = makeCtx();
    await run("move_lore_entity", {
      entity: "Ava", new_name: "Ada", keep_old_name_as_alias: false,
    }, ctx);
    expect(fs.get(`${dirOf("characters", "ada")}/index.md`)).not.toContain('"Ava"');
  });

  it("moves the whole folder on a category change and keeps the run's snapshot usable", async () => {
    const ctx = makeCtx();
    const res = await run("move_lore_entity", { entity: "Ava", new_category: "factions" }, ctx);

    expect(res.content).toContain("characters → factions");
    expect(fs.has(`${dirOf("characters", "ava")}/index.md`)).toBe(false);
    expect(fs.get(`${dirOf("factions", "ava")}/index.md`)).toContain("category: factions");
    expect(fs.get(`${dirOf("factions", "ava")}/armor.md`)).toBe(FACET_MD); // siblings travelled
    expect(ctx.loreIndex.characters).toHaveLength(0);
    expect(ctx.loreIndex.factions[0].dirPath).toBe(dirOf("factions", "ava"));

    // The next call in the same run must still land — the snapshot moved too.
    const next = await run("update_lore_file", {
      entity: "Ava", file: "armor.md",
      content: `---\nfacet: "战甲"\nkeys: ["战甲"]\n---\n\n换成银色。`,
    }, ctx);
    expect(next.content).toContain("Wrote armor.md");
    expect(fs.get(`${dirOf("factions", "ava")}/armor.md`)).toContain("银色");
  });

  it("rejects an empty move, an unknown category, and a name another entity answers to", async () => {
    const ctx = makeCtx();
    ctx.loreIndex.characters.push({
      ...ctx.loreIndex.characters[0], id: "kael", name: "Kael", aliases: ["凯尔"],
      dirPath: dirOf("characters", "kael"),
    });

    const noop = await run("move_lore_entity", { entity: "Ava" }, ctx);
    expect(noop.content).toContain("nothing to move");

    const badCat = await run("move_lore_entity", { entity: "Ava", new_category: "nope" }, ctx);
    expect(badCat.content).toContain("'new_category' must be one of");

    const clash = await run("move_lore_entity", { entity: "Ava", new_name: "凯尔" }, ctx);
    expect(clash.content).toContain('already resolves to entity "Kael"');

    expect(fs.get(`${dirOf("characters", "ava")}/index.md`)).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(0);
  });
});

/**
 * 一张卡替掉十二行：把一批条目搬进同一个分类，方案上是**一条** target 为 category
 * 的步骤，`move_lore_entity` 逐条兑现它。
 *
 * 这一组守的是 `moveGate`：分类步骤能授权搬家，但只授权它列出的那些条目，也从不
 * 授权改名——一个分类步骤说的是「谁搬进来」，从来不是「顺便改个名字」。
 */
describe("move_lore_entity — 由一条分类步骤授权", () => {
  const categoryPlan = (members: string[]): LorePlanStep[] => [
    { action: "move", target: "category", entity: "势力", members, detail: "把这几条归到势力" },
  ];

  function ctxWithCategoryPlan(members: string[]) {
    const gate = createPlanGate();
    gate.steps.push(...categoryPlan(members));
    return makeCtx({ lorePlan: gate });
  }

  it("卡上写「势力」，工具传 factions —— 同一个分类，放行", async () => {
    const ctx = ctxWithCategoryPlan(["Ava", "Kael"]);
    const res = await run("move_lore_entity", { entity: "Ava", new_category: "factions" }, ctx);

    expect(res.content).toContain("characters → factions");
    expect(fs.get(dirOf("factions", "ava") + "/index.md")).toContain("category: factions");
    expect(ctx.loreChanged).toBe(1);
  });

  it("members 没列到的条目照样拒绝 —— 批准 12 条不是批准第 13 条", async () => {
    const ctx = ctxWithCategoryPlan(["Kael"]);
    const res = await run("move_lore_entity", { entity: "Ava", new_category: "factions" }, ctx);

    expect(res.content).toContain("does not cover");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
    expect(ctx.loreChanged).toBe(0);
  });

  it("改名不走这条路 —— 分类步骤说的是谁搬进来，不是顺便改个名字", async () => {
    const ctx = ctxWithCategoryPlan(["Ava"]);
    const res = await run("move_lore_entity", { entity: "Ava", new_name: "Ava Reyne" }, ctx);

    expect(res.content).toContain("does not cover");
    expect(fs.get(AVA_INDEX)).toBe(INDEX_MD);
  });

  it("两条路都不通时，报错要告诉模型那条一行的路存在", async () => {
    const ctx = makeCtx({ lorePlan: createPlanGate() });
    ctx.lorePlan!.steps.push({ action: "update", entity: "Ava", detail: "只批准了改正文" });
    const res = await run("move_lore_entity", { entity: "Ava", new_category: "factions" }, ctx);

    expect(res.content).toContain("does not cover");
    // 否则模型只会把同一个调用原样重发一遍。
    expect(res.content).toContain('target "category"');
    expect(res.content).toContain("members");
  });
});

// ─── delete_lore_entity ──────────────────────────────────────────────────────

describe("delete_lore_entity", () => {
  const trashed = () => [...fs.keys()].filter((p) => p.includes("/backups/deleted-"));

  it("moves the folder into backups (not an unlink) and drops it from the snapshot", async () => {
    const ctx = makeCtx();
    const res = await run("delete_lore_entity", { entity: "Ava", reason: "duplicate of Kael" }, ctx);

    expect(res.content).toContain('Deleted lore entity "Ava"');
    expect(res.content).toContain("can be restored");
    expect(fs.has(`${dirOf("characters", "ava")}/index.md`)).toBe(false);
    // Both files came along, so nothing about the entity is unrecoverable.
    expect(trashed()).toHaveLength(2);
    expect(trashed().some((p) => fs.get(p) === INDEX_MD)).toBe(true);
    expect(ctx.loreIndex.characters).toHaveLength(0);
    expect(ctx.loreChanged).toBe(1);
  });

  it("errors on an unknown entity without touching the project", async () => {
    const ctx = makeCtx();
    const res = await run("delete_lore_entity", { entity: "Nobody" }, ctx);
    expect(res.content).toContain("not found");
    expect(fs.get(`${dirOf("characters", "ava")}/index.md`)).toBe(INDEX_MD);
    expect(trashed()).toHaveLength(0);
    expect(ctx.loreChanged).toBe(0);
  });
});

// ─── read_memory / update_memory ─────────────────────────────────────────────

describe("read_memory / update_memory", () => {
  const DOC = `${PROJECT}/writing/ch1.md`;
  const MEMORY: DocMemory = {
    sourcePath: "writing/ch1.md",
    coveredChars: 200,
    updatedAt: "2026-07-01T00:00:00.000Z",
    segments: [
      { from: 0, to: 100, hash: "aaaa0000", summary: "Ava leaves home." },
      { from: 100, to: 200, hash: "bbbb1111", summary: "Ava meets Kael." },
    ],
  };

  beforeEach(() => {
    fs.set(`${PROJECT}/.ai-writer/memory/writing/ch1.md`, serializeMemory(MEMORY));
  });

  it("read_memory lists segments with indices and ranges", async () => {
    const res = await run("read_memory", { path: DOC }, makeCtx());
    expect(res.content).toContain("[segment 0] chars 0–100");
    expect(res.content).toContain("Ava meets Kael.");
  });

  it("update_memory rewrites one summary, keeps ranges/hashes, backs up first", async () => {
    const ctx = makeCtx();
    const res = await run("update_memory", {
      path: DOC, segment_index: 1, summary: "Ava befriends Kael instead.",
    }, ctx);

    expect(res.content).toContain("Updated memory segment 1");
    expect(res.content).toContain("backed up to");
    expect(ctx.memoryChanged).toBe(1);

    const raw = fs.get(`${PROJECT}/.ai-writer/memory/writing/ch1.md`)!;
    expect(raw).toContain("Ava befriends Kael instead.");
    expect(raw).toContain("Ava leaves home."); // other segment untouched
    expect(raw).toContain('"hash":"bbbb1111"'); // protocol preserved
    expect(fs.get(backupsOf()[0])).toContain("Ava meets Kael."); // original recoverable

    // And the same write hands the log what it changed. No entity name: a
    // memory file belongs to a document, which `path` is already naming.
    expect(res.change).toMatchObject({
      path: ".ai-writer/memory/writing/ch1.md",
      action: "update",
    });
    expect(res.change?.entity).toBeUndefined();
    expect(res.change?.before).toContain("Ava meets Kael.");
    expect(res.change?.after).toContain("Ava befriends Kael instead.");
  });

  it("update_memory errors on a bad index and on documents without memory", async () => {
    const bad = await run("update_memory", { path: DOC, segment_index: 9, summary: "x" }, makeCtx());
    expect(bad.content).toContain("out of range");

    const none = await run("update_memory", {
      path: `${PROJECT}/writing/ch2.md`, segment_index: 0, summary: "x",
    }, makeCtx());
    expect(none.content).toContain("No story memory");
  });

  it("rejects paths outside the project", async () => {
    const res = await run("read_memory", { path: "/elsewhere/ch1.md" }, makeCtx());
    expect(res.content).toContain("outside the project");
  });
});

// ─── rewrite_document ────────────────────────────────────────────────────────

describe("rewrite_document", () => {
  const DOC = `${PROJECT}/writing/ch1.md`;

  beforeEach(() => {
    fs.set(DOC, "第一段。\n第二段。\n第三段。\n");
  });

  it("carries the text it replaces, not only its length", async () => {
    const proposals: object[] = [];
    const ctx = makeCtx({
      requestApproval: async (p) => {
        proposals.push(p);
        return { approved: true };
      },
    });
    await run("rewrite_document", { path: DOC, content: "第一段。\n第三段。\n", reason: "合并" }, ctx);

    // "少了 5 字" is what the card can say without this; which five is what it
    // cannot, and that is the whole failure mode of a whole-file rewrite.
    expect(proposals[0]).toMatchObject({
      kind: "rewrite",
      path: DOC,
      content: "第一段。\n第三段。\n",
      original: "第一段。\n第二段。\n第三段。\n",
    });
  });

  it("hands the log the change once approved, and marks one nobody read", async () => {
    const auto = await run("rewrite_document", { path: DOC, content: "第一段。\n第三段。\n" }, makeCtx({
      requestApproval: async () => ({ approved: true, backupPath: "/proj/.ai-writer/backups/x", auto: true }),
    }));
    expect(auto.change).toMatchObject({
      path: "writing/ch1.md",
      action: "update",
      before: "第一段。\n第二段。\n第三段。\n",
      backupPath: "/proj/.ai-writer/backups/x",
    });
    expect(auto.autoApproved).toBe(true);

    const read = await run("rewrite_document", { path: DOC, content: "第一段。\n第三段。\n" }, makeCtx({
      requestApproval: async () => ({ approved: true }),
    }));
    expect(read.autoApproved).toBeUndefined();

    const rejected = await run("rewrite_document", { path: DOC, content: "第一段。\n第三段。\n" }, makeCtx({
      requestApproval: async () => ({ approved: false }),
    }));
    expect(rejected.change).toBeUndefined();
  });
});

// ─── propose_edit ────────────────────────────────────────────────────────────

describe("propose_edit", () => {
  const DOC = `${PROJECT}/writing/ch1.md`;

  beforeEach(() => {
    fs.set(DOC, "Ava walked into the hall. The hall was dark. She waited.");
  });

  it("blocks on approval; approved → success message (approver applies, not the tool)", async () => {
    const approvals: object[] = [];
    const ctx = makeCtx({
      requestApproval: async (p) => {
        approvals.push(p);
        return { approved: true, backupPath: "/proj/.ai-writer/backups/x" };
      },
    });
    const res = await run("propose_edit", {
      path: DOC, find: "She waited.", replace: "She ran.", reason: "pacing",
    }, ctx);

    expect(approvals).toHaveLength(1);
    // The approver dispatches on `kind`; an untagged proposal would never apply.
    expect(approvals[0]).toMatchObject({
      kind: "edit", path: DOC, find: "She waited.", replace: "She ran.", reason: "pacing",
    });
    // Where it lands, not only what it says — an edit card without this can
    // show the replacement and not the place it goes.
    expect(approvals[0]).toMatchObject({
      matches: [{ line: 1, endLine: 1, before: [], after: [] }],
    });
    expect(res.content).toContain("approved and applied");
    expect(res.content).toContain("/proj/.ai-writer/backups/x");
    // The tool itself never writes — that's the approver's job.
    expect(fs.get(DOC)).toContain("She waited.");
  });

  it("feeds the user's rejection reason back to the model", async () => {
    const ctx = makeCtx({
      requestApproval: async () => ({ approved: false, reason: "keep the slow pacing" }),
    });
    const res = await run("propose_edit", { path: DOC, find: "She waited.", replace: "She ran." }, ctx);
    expect(res.content).toContain("REJECTED");
    expect(res.content).toContain("keep the slow pacing");
  });

  it("works on a file anywhere in the project, not just under writing/", async () => {
    const proposals: object[] = [];
    const ctx = makeCtx({
      requestApproval: async (p) => {
        proposals.push(p);
        return { approved: true };
      },
    });
    fs.set(`${PROJECT}/大纲.md`, "总纲。待补。");

    const res = await run("propose_edit", {
      path: `${PROJECT}/大纲.md`, find: "待补。", replace: "已定稿。",
    }, ctx);

    expect(proposals).toHaveLength(1);
    expect(res.content).toContain("approved and applied");
  });

  it("validates path containment, find uniqueness, and the approval channel", async () => {
    const ctxOk = makeCtx({ requestApproval: async () => ({ approved: true }) });

    // The .ai-writer refusal is the regression guard for the lore plan gate:
    // letting propose_edit in here would bypass propose_lore_plan wholesale.
    const outside = await run("propose_edit", {
      path: `${PROJECT}/.ai-writer/lore/characters/ava/index.md`, find: "x", replace: "y",
    }, ctxOk);
    expect(outside.content).toContain(".ai-writer");

    const missing = await run("propose_edit", { path: DOC, find: "no such text", replace: "y" }, ctxOk);
    expect(missing.content).toContain("not found");

    const ambiguous = await run("propose_edit", { path: DOC, find: "hall", replace: "cave" }, ctxOk);
    expect(ambiguous.content).toContain("2 times");
    // A bare refusal used to leave rewrite_document as the only move — the
    // error has to name the ways out, or the model takes the expensive one.
    expect(ambiguous.content).toContain("occurrence=N");
    expect(ambiguous.content).toContain("replace_all=true");

    const noChannel = await run("propose_edit", { path: DOC, find: "She waited.", replace: "y" }, makeCtx());
    expect(noChannel.content).toContain("cannot review");
  });
});

// ─── propose_edit targeting (occurrence / replace_all) ───────────────────────

describe("propose_edit targeting", () => {
  const DECK = `${PROJECT}/路演.html`;
  const captured: object[] = [];
  const ctx = () => {
    captured.length = 0;
    return makeCtx({
      requestApproval: async (p) => {
        captured.push(p);
        return { approved: true };
      },
    });
  };

  beforeEach(() => {
    // Three structurally identical slides — the shape that has no unique
    // `find` at all, and used to force a whole-file rewrite.
    fs.set(DECK, "<section><h1>标题</h1></section>".repeat(3));
  });

  it("records the occurrence count and the chosen target on the proposal", async () => {
    const c = ctx();
    const res = await run("propose_edit", {
      path: DECK, find: "<h1>标题</h1>", replace: "<h1>第二页</h1>", occurrence: 2,
    }, c);

    expect(captured[0]).toMatchObject({ kind: "edit", occurrences: 3, target: 2 });
    expect(res.content).toContain("occurrence 2 of 3");
  });

  it("carries replace_all through as target 'all'", async () => {
    const c = ctx();
    const res = await run("propose_edit", {
      path: DECK, find: "<h1>标题</h1>", replace: "<h1>新标题</h1>", replace_all: true,
    }, c);

    expect(captured[0]).toMatchObject({ occurrences: 3, target: "all" });
    expect(res.content).toContain("all 3 occurrences");
  });

  it("leaves a single match untargeted, however it was addressed", async () => {
    fs.set(DECK, "<section><h1>唯一</h1></section>");
    const c = ctx();
    await run("propose_edit", { path: DECK, find: "唯一", replace: "x", occurrence: 1 }, c);
    // occurrences === 1 is the plain case: the card should not say "1 of 1".
    expect(captured[0]).toMatchObject({ occurrences: 1 });
    expect(captured[0]).not.toHaveProperty("target", 1);
  });

  it("refuses both selectors at once, and an occurrence past the end", async () => {
    const c = ctx();
    const both = await run("propose_edit", {
      path: DECK, find: "<h1>标题</h1>", replace: "x", occurrence: 1, replace_all: true,
    }, c);
    expect(both.content).toContain("not both");

    const past = await run("propose_edit", {
      path: DECK, find: "<h1>标题</h1>", replace: "x", occurrence: 9,
    }, c);
    expect(past.content).toContain("occurrence 9 does not exist");

    const zero = await run("propose_edit", {
      path: DECK, find: "<h1>标题</h1>", replace: "x", occurrence: 0,
    }, c);
    expect(zero.content).toContain("whole number");

    expect(captured).toHaveLength(0);
  });
});

// ─── the applied-region echo ─────────────────────────────────────────────────

/**
 * What an approved write hands back (docs/feature/agent/edit-loop-plan.md §4.3).
 *
 * The approver here writes before resolving, exactly as agentStore's
 * `settleApproval` does — the echo reads the file *after* the apply, so a
 * fake that only said "approved" would test the wrong file.
 */
describe("write receipts", () => {
  const DOC = `${PROJECT}/deck.html`;
  const applying = () =>
    makeCtx({
      requestApproval: async (p) => {
        const proposal = p as { path: string; find?: string; replace?: string };
        if (proposal.find !== undefined) {
          fs.set(proposal.path, fs.get(proposal.path)!.replace(proposal.find, proposal.replace!));
        }
        return { approved: true };
      },
    });

  it("rewrite_lines reports the new range, the shift, and the applied text", async () => {
    fs.set(DOC, "一\n二\n三\n四\n五\n");

    const res = await run("rewrite_lines", {
      path: DOC, start_line: 2, end_line: 3, content: "贰\n叁\n肆",
    }, applying());

    // The three things that replace a re-read: where it is now, what moved,
    // and what it says.
    expect(res.content).toContain("It now occupies lines 2-4");
    expect(res.content).toContain("+1 line(s)");
    expect(res.content).toContain("     2\t贰");
    expect(res.content).toContain("     4\t肆");
    // Context either side, so the next range can be named without reading.
    expect(res.content).toContain("     1\t一");
    expect(res.content).toContain("     5\t四");
    // And the instruction it replaces is gone.
    expect(res.content).not.toContain("re-read around the region");
  });

  it("says nothing moved when the replacement is the same height", async () => {
    fs.set(DOC, "一\n二\n三\n");
    const res = await run("rewrite_lines", { path: DOC, start_line: 2, end_line: 2, content: "貳" }, applying());
    expect(res.content).toContain("no line number below it moved");
  });

  // Building a page section by section means the next call often edits what
  // this one wrote — and the point of appending is that the model never read
  // the file to do it, so it has no idea where the file now ends.
  it("append_file reports the file's new end line", async () => {
    fs.set(DOC, "<h1>一</h1>\n");
    const ctx = makeCtx({
      requestApproval: async (p) => {
        const proposal = p as { path: string; content: string };
        fs.set(proposal.path, fs.get(proposal.path)! + proposal.content);
        return { approved: true };
      },
    });

    const res = await run("append_file", { path: DOC, content: "<h2>二</h2>\n<p>三</p>\n" }, ctx);

    expect(res.content).toContain("ends at line 3");
    expect(res.content).toContain("nothing before the addition moved");
  });

  it("propose_edit reports where its change landed", async () => {
    fs.set(DOC, "<h1>标题</h1>\n<p>正文</p>\n<p>结尾</p>\n");

    const res = await run("propose_edit", {
      path: DOC, find: "<p>正文</p>", replace: "<p>正文</p>\n<p>补充</p>",
    }, applying());

    expect(res.content).toContain("It now occupies lines 2-3");
    expect(res.content).toContain("     3\t<p>补充</p>");
  });

  // The one case with no single answer: the shifts accumulate down the file,
  // so an invented number would point the next edit at the wrong place.
  it("propose_edit refuses to guess after replace_all over several hits", async () => {
    fs.set(DOC, "<p>x</p>\n<p>x</p>\n<p>x</p>\n");

    const res = await run("propose_edit", {
      path: DOC, find: "<p>x</p>", replace: "<p>y</p>\n<p>z</p>", replace_all: true,
    }, applying());

    expect(res.content).toContain("3 places changed");
    expect(res.content).toContain("read the file again");
    expect(res.content).not.toContain("It now occupies");
  });

  /**
   * A create is the one write whose content the model knows perfectly and whose
   * coordinates it does not know at all — so the map rides back with it rather
   * than costing a round to read a file the model just wrote itself.
   */
  describe("a create hands back the map of what it made", () => {
    const writing = () =>
      makeCtx({
        requestApproval: async (p) => {
          const proposal = p as { path: string; content?: string };
          fs.set(proposal.path, proposal.content ?? "");
          return { approved: true };
        },
      });

    const SKELETON = "# 报告\n\n## 背景\n\n## 风险\n\n## 结论\n";

    it("create_file: the line count and where the headings landed", async () => {
      const res = await run(
        "create_file", { path: `${PROJECT}/报告.html`, content: SKELETON }, writing(),
      );

      expect(res.content).toContain("It is 7 lines long.");
      expect(res.content).toContain("L3  背景");
      expect(res.content).toContain("L7  结论");
    });

    it("create_chapter: the same map, so a section can be named either way", async () => {
      const res = await run(
        "create_chapter", { path: `${PROJECT}/writing/新章.md`, content: SKELETON }, writing(),
      );

      expect(res.content).toContain("It is 7 lines long.");
      expect(res.content).toContain("L5  风险");
    });

    // Below `INDEX_MIN_HEADINGS`, and for .json/.csv, an index is noise — but
    // the line count is what `rewrite_lines` needs and is always worth its ~5
    // tokens.
    it("gives the count alone when there is no heading structure to map", async () => {
      const res = await run(
        "create_file", { path: `${PROJECT}/data.csv`, content: "a,b\n1,2\n" }, writing(),
      );

      expect(res.content).toContain("It is 2 lines long.");
      expect(res.content).not.toContain("Headings in this file");
    });

    // Measured from the file, not counted off the argument: the two differ
    // whenever a trailing newline is normalised, and being off by one here is
    // silent (edit-loop-plan.md I3).
    it("counts the file that landed, not the string that was sent", async () => {
      const ctx = makeCtx({
        requestApproval: async (p) => {
          const proposal = p as { path: string; content?: string };
          fs.set(proposal.path, `${(proposal.content ?? "").trimEnd()}\n\n<!-- stamped -->\n`);
          return { approved: true };
        },
      });

      const res = await run("create_file", { path: `${PROJECT}/x.html`, content: "一\n二\n" }, ctx);

      expect(res.content).toContain("It is 4 lines long.");
    });

    it("says nothing about a file the author rejected", async () => {
      const ctx = makeCtx({ requestApproval: async () => ({ approved: false, reason: "不用了" }) });

      const res = await run("create_file", { path: `${PROJECT}/x.md`, content: SKELETON }, ctx);

      expect(res.content).toContain("REJECTED");
      expect(res.content).not.toContain("lines long");
    });
  });
});

// ─── rewrite_lines ───────────────────────────────────────────────────────────

describe("rewrite_lines", () => {
  const DOC = `${PROJECT}/writing/ch1.md`;
  const BODY = "# 第一章\n\n她推开门。\n屋里很暗。\n她等着。\n";
  const captured: object[] = [];
  const ctx = () => {
    captured.length = 0;
    return makeCtx({
      requestApproval: async (p) => {
        captured.push(p);
        return { approved: true };
      },
    });
  };

  beforeEach(() => {
    fs.set(DOC, BODY);
  });

  it("proposes an ordinary edit whose find is read from disk, not quoted", async () => {
    const c = ctx();
    const res = await run("rewrite_lines", {
      path: DOC, start_line: 3, end_line: 4, content: "她推开门，屋里一片漆黑。",
    }, c);

    // The whole point: the model sent only the replacement, and the proposal
    // still carries the exact original for the apply step to re-locate.
    expect(captured[0]).toMatchObject({
      kind: "edit",
      find: "她推开门。\n屋里很暗。\n",
      replace: "她推开门，屋里一片漆黑。\n",
      range: { from: 3, to: 4 },
    });
    expect(res.content).toContain("Rewrote lines 3-4");
  });

  it("restores the line terminator the replacement forgot", async () => {
    const c = ctx();
    await run("rewrite_lines", { path: DOC, start_line: 5, end_line: 5, content: "她走了。" }, c);
    // Without this the next line would be welded onto the replacement.
    expect(captured[0]).toMatchObject({ replace: "她走了。\n" });
  });

  it("clamps an end past the file and reports the real range", async () => {
    const c = ctx();
    const res = await run("rewrite_lines", { path: DOC, start_line: 4, end_line: 99, content: "完。" }, c);
    expect(captured[0]).toMatchObject({ range: { from: 4, to: 5 } });
    expect(res.content).toContain("Rewrote lines 4-5");
  });

  it("deletes the range on an empty content", async () => {
    const c = ctx();
    await run("rewrite_lines", { path: DOC, start_line: 4, end_line: 4, content: "" }, c);
    expect(captured[0]).toMatchObject({ find: "屋里很暗。\n", replace: "" });
  });

  it("records which identical region it took", async () => {
    fs.set(DOC, "<section>x</section>\n<section>x</section>\n");
    const c = ctx();
    await run("rewrite_lines", { path: DOC, start_line: 2, end_line: 2, content: "<section>y</section>" }, c);
    // Two byte-identical slides: without the index, applying would re-locate
    // to the first one and rewrite the wrong slide.
    expect(captured[0]).toMatchObject({ occurrences: 2, target: 2 });
  });

  it("refuses a start past the end, a bad range, and .ai-writer", async () => {
    const c = ctx();
    const past = await run("rewrite_lines", { path: DOC, start_line: 99, end_line: 99, content: "x" }, c);
    expect(past.content).toContain("past the end");

    const backwards = await run("rewrite_lines", { path: DOC, start_line: 4, end_line: 2, content: "x" }, c);
    expect(backwards.content).toContain("end_line ≥ start_line");

    const lore = await run("rewrite_lines", {
      path: `${PROJECT}/.ai-writer/lore/characters/ava/index.md`, start_line: 1, end_line: 1, content: "x",
    }, c);
    expect(lore.content).toContain(".ai-writer");

    expect(captured).toHaveLength(0);
    expect(fs.get(DOC)).toBe(BODY);
  });

  it("refuses an empty file, where there is no line to locate", async () => {
    // find would be "" — a proposal nothing could ever re-locate.
    fs.set(DOC, "");
    const c = ctx();
    const res = await run("rewrite_lines", { path: DOC, start_line: 1, end_line: 1, content: "x" }, c);
    expect(res.content).toContain("is empty");
    expect(captured).toHaveLength(0);
  });

  it("counts lines the way the slicer does, so the error names a real range", async () => {
    // "…等着。\n" is 5 lines, not the 6 a naive split would report — and line 6
    // must be refused rather than silently accepted.
    const c = ctx();
    const res = await run("rewrite_lines", { path: DOC, start_line: 6, end_line: 6, content: "x" }, c);
    expect(res.content).toContain("which has 5 line(s)");
  });

  it("says so instead of proposing a no-op", async () => {
    const c = ctx();
    const res = await run("rewrite_lines", { path: DOC, start_line: 5, end_line: 5, content: "她等着。" }, c);
    expect(res.content).toContain("nothing to do");
    expect(captured).toHaveLength(0);
  });
});

// ─── create_chapter / move_chapter / delete_chapter ──────────────────────────
//
// These tools only *propose*; the approver applies. So the assertions are about
// what reaches the card (and what is refused before it ever gets there), never
// about the filesystem changing.

describe("chapter structure tools", () => {
  const CH1 = `${PROJECT}/writing/卷一/第1章.md`;
  const proposals: Record<string, unknown>[] = [];

  /** Approves everything, recording what it was asked to approve. */
  const approving = () =>
    makeCtx({
      requestApproval: async (p) => {
        proposals.push(p as unknown as Record<string, unknown>);
        return { approved: true, backupPath: null };
      },
    });

  beforeEach(() => {
    proposals.length = 0;
    fs.set(CH1, "第一章的正文。");
    fs.set(`${PROJECT}/writing/卷一/第2章.md`, "第二章的正文。");
  });

  describe("create_chapter", () => {
    it("proposes a new chapter with its content, normalising a missing extension", async () => {
      const res = await run(
        "create_chapter",
        { path: `${PROJECT}/writing/卷一/第3章`, content: "第三章开篇。", reason: "接上一章" },
        approving(),
      );

      expect(proposals[0]).toMatchObject({
        kind: "create",
        path: `${PROJECT}/writing/卷一/第3章.md`,
        content: "第三章开篇。",
        reason: "接上一章",
      });
      expect(res.content).toContain("Created");
      // The tool never writes — that is the approver's job.
      expect(fs.has(`${PROJECT}/writing/卷一/第3章.md`)).toBe(false);
    });

    it("accepts an empty chapter but requires the argument", async () => {
      await run("create_chapter", { path: `${PROJECT}/writing/新章.md`, content: "" }, approving());
      expect(proposals).toHaveLength(1);

      const missing = await run("create_chapter", { path: `${PROJECT}/writing/新章2.md` }, approving());
      expect(missing.content).toContain("'content' argument is required");
    });

    it("refuses to overwrite an existing chapter", async () => {
      const res = await run("create_chapter", { path: CH1, content: "x" }, approving());
      expect(res.content).toContain("already exists");
      expect(proposals).toHaveLength(0);
    });

    it("refuses a non-manuscript extension", async () => {
      const res = await run(
        "create_chapter",
        { path: `${PROJECT}/writing/cover.png`, content: "x" },
        approving(),
      );
      expect(res.content).toContain("not a manuscript file");
    });

    it("refuses .ai-writer paths and surfaces a missing approval channel", async () => {
      const outside = await run(
        "create_chapter",
        { path: `${PROJECT}/.ai-writer/lore/x.md`, content: "x" },
        approving(),
      );
      expect(outside.content).toContain(".ai-writer");

      const noChannel = await run(
        "create_chapter",
        { path: `${PROJECT}/writing/新章.md`, content: "x" },
        makeCtx(),
      );
      expect(noChannel.content).toContain("cannot review");
    });

    it("creates a chapter at the project root — free organisation", async () => {
      await run(
        "create_chapter",
        { path: `${PROJECT}/随笔/杂记`, content: "自由组织。" },
        approving(),
      );
      expect(proposals[0]).toMatchObject({
        kind: "create",
        path: `${PROJECT}/随笔/杂记.md`,
      });
    });
  });

  describe("move_chapter", () => {
    it("proposes a move with both paths and whether the source is a folder", async () => {
      const res = await run(
        "move_chapter",
        { path: CH1, new_path: `${PROJECT}/writing/卷二/第1章.md`, reason: "归卷" },
        approving(),
      );

      expect(proposals[0]).toMatchObject({
        kind: "move",
        path: CH1,
        newPath: `${PROJECT}/writing/卷二/第1章.md`,
        isDir: false,
      });
      expect(res.content).toContain("Moved");
    });

    it("recognises a volume folder as the source", async () => {
      await run(
        "move_chapter",
        { path: `${PROJECT}/writing/卷一`, new_path: `${PROJECT}/writing/第一卷` },
        approving(),
      );
      expect(proposals[0]).toMatchObject({ kind: "move", isDir: true });
    });

    it("refuses a destination that already exists, so a move cannot overwrite", async () => {
      const res = await run(
        "move_chapter",
        { path: CH1, new_path: `${PROJECT}/writing/卷一/第2章.md` },
        approving(),
      );
      expect(res.content).toContain("already exists");
      expect(proposals).toHaveLength(0);
    });

    it("refuses moving a folder into its own subtree", async () => {
      const res = await run(
        "move_chapter",
        { path: `${PROJECT}/writing/卷一`, new_path: `${PROJECT}/writing/卷一/子卷` },
        approving(),
      );
      expect(res.content).toContain("into itself");
    });

    it("defaults .md only for manuscript sources — a data file's bare destination is refused", async () => {
      fs.set(`${PROJECT}/资料/数据.csv`, "a,b");

      // Manuscript source + extensionless destination: .md appended, as ever.
      await run(
        "move_chapter",
        { path: CH1, new_path: `${PROJECT}/writing/卷一/开篇` },
        approving(),
      );
      expect(proposals[0]).toMatchObject({ newPath: `${PROJECT}/writing/卷一/开篇.md` });

      // Non-manuscript source + extensionless destination: refused, not
      // silently rewritten into 数据.md (that would change the file's kind).
      const bare = await run(
        "move_chapter",
        { path: `${PROJECT}/资料/数据.csv`, new_path: `${PROJECT}/资料/数据2` },
        approving(),
      );
      expect(bare.content).toContain("no file extension");
      expect(proposals).toHaveLength(1);

      // With the extension spelled out, the same move goes through untouched.
      await run(
        "move_chapter",
        { path: `${PROJECT}/资料/数据.csv`, new_path: `${PROJECT}/资料/数据2.csv` },
        approving(),
      );
      expect(proposals[1]).toMatchObject({ newPath: `${PROJECT}/资料/数据2.csv` });
    });

    it("refuses a missing source, a same-path move, and a destination in .ai-writer", async () => {
      const missing = await run(
        "move_chapter",
        { path: `${PROJECT}/writing/无.md`, new_path: `${PROJECT}/writing/有.md` },
        approving(),
      );
      expect(missing.content).toContain("does not exist");

      const same = await run("move_chapter", { path: CH1, new_path: CH1 }, approving());
      expect(same.content).toContain("same as the source");

      const outside = await run(
        "move_chapter",
        { path: CH1, new_path: `${PROJECT}/.ai-writer/第1章.md` },
        approving(),
      );
      expect(outside.content).toContain(".ai-writer");
    });
  });

  describe("delete_chapter", () => {
    it("proposes a deletion carrying the file's size", async () => {
      const res = await run("delete_chapter", { path: CH1, reason: "与第2章重复" }, approving());

      expect(proposals[0]).toMatchObject({
        kind: "delete",
        path: CH1,
        chars: "第一章的正文。".length,
        lines: 1,
        // The card has to be able to show what goes; a size is not something
        // an author can check a deletion against.
        excerpt: "第一章的正文。",
        // The one fact that stops being knowable the moment the file is gone.
        backlinks: [],
        reason: "与第2章重复",
      });
      expect(res.content).toContain("backups");
      expect(fs.has(CH1)).toBe(true); // the approver deletes, not the tool
    });

    it("says when the file last changed — the card's 最后改于", async () => {
      await run("delete_chapter", { path: CH1, reason: "重复" }, approving());
      expect(proposals[0]).toMatchObject({ kind: "delete", modifiedAt: 1_725_000_000_000 });
    });

    it("hands the log what it deleted, with the backup the approval made", async () => {
      const res = await run("delete_chapter", { path: CH1, reason: "重复" }, makeCtx({
        requestApproval: async () => ({ approved: true, backupPath: "/proj/.ai-writer/backups/deleted-1-ch1.md" }),
      }));
      expect(res.change).toMatchObject({
        action: "delete",
        before: "第一章的正文。",
        backupPath: "/proj/.ai-writer/backups/deleted-1-ch1.md",
      });
    });

    it("names the documents that link to it", async () => {
      fs.set(`${PROJECT}/大纲.md`, "见 [第一章](writing/卷一/第1章.md)。");

      await run("delete_chapter", { path: CH1, reason: "与第2章重复" }, approving());

      expect(proposals[0].backlinks).toEqual(["大纲.md"]);
    });

    it("refuses a volume folder — that is the author's own call", async () => {
      const res = await run(
        "delete_chapter",
        { path: `${PROJECT}/writing/卷一`, reason: "整卷废弃" },
        approving(),
      );
      expect(res.content).toContain("not a volume folder");
      expect(proposals).toHaveLength(0);
    });

    it("requires a reason — the author decides from that line alone", async () => {
      const res = await run("delete_chapter", { path: CH1 }, approving());
      expect(res.content).toContain("'reason' argument is required");
    });

    it("refuses a path that does not exist", async () => {
      const res = await run("delete_chapter", { path: `${PROJECT}/writing/无.md`, reason: "x" }, approving());
      expect(res.content).toContain("does not exist");
    });
  });

  describe("create_file", () => {
    it("proposes a file of any type, at any depth in the project", async () => {
      const res = await run(
        "create_file",
        { path: `${PROJECT}/资料/人物表.csv`, content: "名字,身份", reason: "整理人物" },
        approving(),
      );
      expect(proposals[0]).toMatchObject({
        kind: "create",
        path: `${PROJECT}/资料/人物表.csv`,
        content: "名字,身份",
      });
      expect(proposals[0].isDir).toBeUndefined();
      expect(res.content).toContain("Created");
    });

    it("requires an explicit extension rather than silently defaulting", async () => {
      const res = await run("create_file", { path: `${PROJECT}/资料/备注`, content: "x" }, approving());
      expect(res.content).toContain("no file extension");
      expect(res.content).toContain("create_chapter");
      expect(proposals).toHaveLength(0);
    });

    it("names the real reason a dotfile is refused", async () => {
      const res = await run("create_file", { path: `${PROJECT}/.gitignore`, content: "x" }, approving());
      expect(res.content).toContain("hidden file");
      expect(res.content).not.toContain("no file extension");
      expect(proposals).toHaveLength(0);
    });

    it("refuses .ai-writer paths and existing files", async () => {
      const outside = await run(
        "create_file",
        { path: `${PROJECT}/.ai-writer/profile.json`, content: "{}" },
        approving(),
      );
      expect(outside.content).toContain(".ai-writer");

      const dup = await run("create_file", { path: CH1, content: "x" }, approving());
      expect(dup.content).toContain("already exists");
      expect(proposals).toHaveLength(0);
    });

    // The reported bug: the prompt's 【当前文件】 block carries a
    // project-relative path, so the model answers in kind — and every write
    // tool used to reject that as "outside the project folder".
    it("accepts a project-relative path", async () => {
      const res = await run(
        "create_file",
        { path: "资料/人物表.csv", content: "名字,身份" },
        approving(),
      );
      expect(res.content).toContain("Created");
      expect(proposals[0]).toMatchObject({ path: `${PROJECT}/资料/人物表.csv` });
    });

    it("still refuses a relative path that climbs out of the project", async () => {
      const res = await run("create_file", { path: "../外面.md", content: "x" }, approving());
      expect(res.content).toContain("inside the project folder");
      expect(proposals).toHaveLength(0);
    });
  });

  describe("append_file", () => {
    it("proposes only the new text, and reports the resulting size", async () => {
      const res = await run(
        "append_file",
        { path: CH1, content: "\n\n## 二\n灯还亮着。", reason: "补第二节" },
        approving(),
      );
      expect(proposals[0]).toMatchObject({
        kind: "append",
        path: CH1,
        content: "\n\n## 二\n灯还亮着。",
      });
      // The existing body is never re-sent — that is the whole point of the
      // tool: per-call size is decoupled from file size.
      expect(proposals[0].content).not.toContain(fs.get(CH1)!.slice(0, 10));
      expect(res.content).toContain("Appended");
    });

    it("refuses a file that does not exist — that would be a disguised create", async () => {
      const res = await run(
        "append_file",
        { path: `${PROJECT}/卷一/第九章.md`, content: "x" },
        approving(),
      );
      expect(res.content).toContain("create_file");
      expect(proposals).toHaveLength(0);
    });

    it("refuses empty content and .ai-writer paths", async () => {
      const empty = await run("append_file", { path: CH1, content: "" }, approving());
      expect(empty.content).toContain("'content'");

      const outside = await run(
        "append_file",
        { path: `${PROJECT}/.ai-writer/profile.json`, content: "x" },
        approving(),
      );
      expect(outside.content).toContain(".ai-writer");
      expect(proposals).toHaveLength(0);
    });
  });

  describe("create_directory", () => {
    it("proposes an empty folder, flagged isDir for the card and the apply step", async () => {
      const res = await run(
        "create_directory",
        { path: `${PROJECT}/素材/访谈记录`, reason: "备料" },
        approving(),
      );
      expect(proposals[0]).toMatchObject({
        kind: "create",
        path: `${PROJECT}/素材/访谈记录`,
        content: "",
        isDir: true,
      });
      expect(res.content).toContain("Created folder");
    });

    it("refuses when something already exists there", async () => {
      const res = await run("create_directory", { path: CH1 }, approving());
      expect(res.content).toContain("already exists");
      expect(proposals).toHaveLength(0);
    });
  });

  describe("copy_file", () => {
    it("proposes a copy carrying source, destination and isDir", async () => {
      const res = await run(
        "copy_file",
        { path: CH1, dest_dir: `${PROJECT}/writing/卷一`, reason: "留个底稿" },
        approving(),
      );
      expect(proposals[0]).toMatchObject({
        kind: "copy",
        path: CH1,
        destDir: `${PROJECT}/writing/卷一`,
        isDir: false,
      });
      expect(res.content).toContain("Copied");
    });

    it("reports where the copy actually landed when the decision carries resultPath", async () => {
      const ctx = makeCtx({
        requestApproval: async () => ({
          approved: true,
          resultPath: `${PROJECT}/writing/卷一/第1章 (1).md`,
        }),
      });
      const res = await run("copy_file", { path: CH1, dest_dir: `${PROJECT}/writing/卷一` }, ctx);
      expect(res.content).toContain("第1章 (1).md");
    });

    it("accepts the project root itself as the destination", async () => {
      await run("copy_file", { path: CH1, dest_dir: PROJECT }, approving());
      expect(proposals[0]).toMatchObject({ kind: "copy", destDir: PROJECT });
    });

    it("refuses a missing source, a missing destination folder, and .ai-writer", async () => {
      const missing = await run(
        "copy_file",
        { path: `${PROJECT}/writing/无.md`, dest_dir: `${PROJECT}/writing/卷一` },
        approving(),
      );
      expect(missing.content).toContain("does not exist");

      const noDest = await run("copy_file", { path: CH1, dest_dir: `${PROJECT}/不存在` }, approving());
      expect(noDest.content).toContain("create_directory");

      const outside = await run("copy_file", { path: CH1, dest_dir: `${PROJECT}/.ai-writer` }, approving());
      expect(outside.content).toContain(".ai-writer");
      expect(proposals).toHaveLength(0);
    });

    it("refuses copying a folder into its own subtree", async () => {
      const res = await run(
        "copy_file",
        { path: `${PROJECT}/writing/卷一`, dest_dir: `${PROJECT}/writing/卷一` },
        approving(),
      );
      expect(res.content).toContain("into itself");
    });

    it("renames the copy in the same step through new_name", async () => {
      await run(
        "copy_file",
        { path: CH1, dest_dir: `${PROJECT}/writing/卷一`, new_name: "第1章-底稿.md" },
        approving(),
      );
      expect(proposals[0]).toMatchObject({
        kind: "copy",
        newName: "第1章-底稿.md",
        destDir: `${PROJECT}/writing/卷一`,
      });
    });

    it("vets new_name: no paths, and a file copy must keep a full extension", async () => {
      const pathy = await run(
        "copy_file",
        { path: CH1, dest_dir: PROJECT, new_name: "卷二/第1章.md" },
        approving(),
      );
      expect(pathy.content).toContain("no paths");

      const bare = await run(
        "copy_file",
        { path: CH1, dest_dir: PROJECT, new_name: "底稿" },
        approving(),
      );
      expect(bare.content).toContain("extension");
      expect(proposals).toHaveLength(0);
    });
  });

  describe("delete_directory", () => {
    it("proposes a folder deletion flagged isDir, with a recursive file count", async () => {
      fs.set(`${PROJECT}/writing/卷一/番外/彩蛋.md`, "x");

      const res = await run(
        "delete_directory",
        { path: `${PROJECT}/writing/卷一`, reason: "整卷废弃" },
        approving(),
      );

      expect(proposals[0]).toMatchObject({
        kind: "delete",
        path: `${PROJECT}/writing/卷一`,
        isDir: true,
        fileCount: 3, // 第1章 + 第2章 + 番外/彩蛋
        dirCount: 1, // 番外
        reason: "整卷废弃",
      });
      // Folder-relative paths, biggest first: what an author checks a bulk
      // deletion against is whether something large is in it.
      const entries = (proposals[0] as { entries: { path: string; chars: number }[] }).entries;
      expect(entries.map((e) => e.path)).toEqual(["第1章.md", "第2章.md", "番外/彩蛋.md"]);
      expect(entries[0].chars).toBe("第一章的正文。".length);
      expect(entries[2].chars).toBe(1);
      expect(proposals[0].chars).toBe("第一章的正文。".length * 2 + 1);
      expect(res.content).toContain("backups");
      expect(fs.has(CH1)).toBe(true); // the approver deletes, not the tool
    });

    it("says which of the folder's files something else links to", async () => {
      fs.set(`${PROJECT}/大纲.md`, "见 [第一章](writing/卷一/第1章.md)。");

      await run("delete_directory", { path: `${PROJECT}/writing/卷一`, reason: "整卷废弃" }, approving());

      const entries = (proposals[0] as { entries: { path: string; backlinks?: string[] }[] }).entries;
      expect(entries.find((e) => e.path === "第1章.md")?.backlinks).toEqual(["大纲.md"]);
      expect(entries.find((e) => e.path === "第2章.md")?.backlinks).toBeUndefined();
    });

    it("refuses the project root — that is the workspace, not a folder in it", async () => {
      const res = await run("delete_directory", { path: PROJECT, reason: "x" }, approving());
      expect(res.content).toContain("project folder itself");
      expect(proposals).toHaveLength(0);
    });

    it("refuses files (delete_chapter's job), missing paths, and .ai-writer", async () => {
      const file = await run("delete_directory", { path: CH1, reason: "x" }, approving());
      expect(file.content).toContain("delete_chapter");

      const missing = await run("delete_directory", { path: `${PROJECT}/无`, reason: "x" }, approving());
      expect(missing.content).toContain("does not exist");

      const protectedPath = await run(
        "delete_directory",
        { path: `${PROJECT}/.ai-writer/lore`, reason: "x" },
        approving(),
      );
      expect(protectedPath.content).toContain(".ai-writer");
      expect(proposals).toHaveLength(0);
    });

    it("requires a reason — the author decides from that line alone", async () => {
      const res = await run("delete_directory", { path: `${PROJECT}/writing/卷一` }, approving());
      expect(res.content).toContain("'reason' argument is required");
    });
  });

  it("feeds a rejection reason back to the model for every kind", async () => {
    const rejecting = makeCtx({
      requestApproval: async () => ({ approved: false, reason: "先别动结构" }),
    });

    for (const [tool, args] of [
      ["create_chapter", { path: `${PROJECT}/writing/新.md`, content: "x" }],
      ["create_file", { path: `${PROJECT}/新.json`, content: "{}" }],
      ["create_directory", { path: `${PROJECT}/新目录` }],
      ["move_chapter", { path: CH1, new_path: `${PROJECT}/writing/别处.md` }],
      ["copy_file", { path: CH1, dest_dir: `${PROJECT}/writing/卷一` }],
      ["delete_chapter", { path: CH1, reason: "重复" }],
      ["delete_directory", { path: `${PROJECT}/writing/卷一`, reason: "整卷废弃" }],
    ] as const) {
      const res = await run(tool, args, rejecting);
      expect(res.content).toContain("REJECTED");
      expect(res.content).toContain("先别动结构");
    }
  });
});

/**
 * The run's lore snapshot vs. disk.
 *
 * `ToolContext.loreIndex` is captured once per run and shared by reference
 * across every tool call, so a write that changes what entities exist has to be
 * folded back into it. It used not to be for `create_lore_entity`, and the
 * symptom was the reported bug: the model creates an entity, immediately tries
 * to write its body, and is told the entity does not exist — while the create's
 * own result text claims the index was refreshed.
 */
describe("run snapshot stays in step with disk", () => {
  it("resolves an entity the same run just created (the reported bug)", async () => {
    const ctx = makeRescanCtx();
    // The realistic shape of the reported run: one plan authorising both steps.
    ctx.lorePlan!.steps.push({ action: "update", entity: "Kael", detail: "write the body" });

    const created = await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n",
    }, ctx);
    expect(created.content).toContain("Created lore entity");

    const updated = await run("update_lore_file", {
      entity: "Kael",
      file: "index.md",
      content: `---\nname: Kael\naliases: []\ncategory: characters\nsummary: "the rival"\n---\n\n# Kael\n改写过的正文\n`,
    }, ctx);

    expect(updated.content).not.toContain("not found");
    expect(updated.content).toContain('Wrote index.md of entity "Kael"');
    expect(fs.get(`${PROJECT}/.ai-writer/lore/characters/kael/index.md`)).toContain("改写过的正文");
  });

  it("lists and reads a just-created entity without waiting for the next run", async () => {
    const ctx = makeRescanCtx();
    await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n",
    }, ctx);

    expect((await run("list_lore_entities", {}, ctx)).content).toContain("Kael");
    expect((await run("read_lore_entity", { name: "Kael" }, ctx)).content).not.toContain("not found");
  });

  it("reads back a file the same run added to an existing entity", async () => {
    // update_lore_file creating a *new* file never reached the snapshot's
    // mdFiles, so read_lore_entity — which iterates exactly that list — could
    // not see it.
    const ctx = makeRescanCtx();
    await run("update_lore_file", { entity: "Ava", file: "outfit.md", content: FACET_MD }, ctx);

    expect((await run("read_lore_entity", { name: "Ava" }, ctx)).content).toContain("=== outfit.md ===");
  });

  it("refuses a duplicate create instead of quietly making a second folder", async () => {
    const ctx = makeRescanCtx();
    const args = { name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n" };

    await run("create_lore_entity", args, ctx);
    const again = await run("create_lore_entity", args, ctx);

    expect(again.content).toContain("already exists");
    expect(fs.has(`${PROJECT}/.ai-writer/lore/characters/kael-2/index.md`)).toBe(false);
  });

  it("reports a successful write even when the rescan throws", async () => {
    // executeRegisteredTool converts a throw into "Error: …", so a rescan that
    // fails after the write landed would make the model redo the create.
    const ctx = makeRescanCtx({
      onLoreChanged: () => { throw new Error("scan exploded"); },
    });

    const created = await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n",
    }, ctx);

    expect(created.content).toContain("Created lore entity");
    expect(created.content).not.toContain("Error");
    // The local snapshot patch is the fallback that keeps the run usable.
    expect((await run("read_lore_entity", { name: "Kael" }, ctx)).content).not.toContain("not found");
  });

  it("keeps the new entity resolvable on a surface that cannot rescan", async () => {
    // lore/generator and lore/splitter pass `loreIndex: {}` and no callback.
    const ctx = makeCtx({ onLoreChanged: undefined });

    await run("create_lore_entity", {
      name: "Kael", category: "characters", summary: "the rival", content: "# Kael\n",
    }, ctx);

    expect((await run("read_lore_entity", { name: "Kael" }, ctx)).content).not.toContain("not found");
  });

  it("leaves the caller's index object untouched — the run mutates its own copy", async () => {
    // runAgent clones on the way in; these tools are called directly here, so
    // this asserts the tools do not reach outside the object they were handed.
    const ctx = makeRescanCtx();
    const before = JSON.stringify(makeLoreIndex());

    await run("move_lore_entity", { entity: "Ava", new_category: "world" }, ctx);

    expect(JSON.stringify(makeLoreIndex())).toBe(before);
  });
});

// ─── 归属与封面：不是正文，任何整份重写都不能顺手抹掉 ────────────────────────

/** 盘上写着归属和封面的 index.md；快照故意留旧，好证明读的是盘不是快照。 */
function withFiling(ctx: ReturnType<typeof makeCtx>) {
  fs.set(
    `${AVA_DIR}/index.md`,
    [
      "---",
      'name: "Ava"',
      "aliases: []",
      "category: characters",
      'summary: "the protagonist"',
      'cover: "portrait.png"',
      'collections: ["小说A", "共享设定"]',
      "---",
      "",
      "# Ava",
      "",
    ].join("\n"),
  );
  // 运行快照停在归集之前——正是「同一次运行里先归集、后改简介」的那一刻。
  ctx.loreIndex.characters[0].collections = [];
  ctx.loreIndex.characters[0].cover = null;
  return ctx;
}

describe("update_lore_meta 不抹掉归属与封面", () => {
  it("改简介之后，盘上的 collections / cover 原样还在（而不是退回快照那份旧值）", async () => {
    const ctx = withFiling(makeCtx());
    const res = await run("update_lore_meta", { entity: "Ava", summary: "now a queen" }, ctx);
    expect(res.content).not.toContain("Error");
    const written = fs.get(`${AVA_DIR}/index.md`)!;
    expect(written).toContain('collections: ["小说A", "共享设定"]');
    expect(written).toContain('cover: "portrait.png"');
    expect(written).toContain("now a queen");
    // 快照也跟着对齐，否则同一次运行里的下一次写入又会把旧值带回来。
    expect(ctx.loreIndex.characters[0].collections).toEqual(["小说A", "共享设定"]);
    expect(ctx.loreIndex.characters[0].cover).toBe("portrait.png");
  });

  it("盘上没有归属时也不会凭空写出一行", async () => {
    const ctx = makeCtx();
    await run("update_lore_meta", { entity: "Ava", summary: "x" }, ctx);
    expect(fs.get(`${AVA_DIR}/index.md`)).not.toContain("collections:");
  });
});

describe("update_lore_file 守住归属与封面", () => {
  const body = (extra: string[]) =>
    [
      "---",
      'name: "Ava"',
      "aliases: []",
      "category: characters",
      'summary: "the protagonist"',
      ...extra,
      "---",
      "",
      "# Ava",
      "",
      "新的正文。",
      "",
    ].join("\n");

  it("漏掉 collections 一行会被拒绝，并把该照抄的那一行原样交回去", async () => {
    const ctx = withFiling(makeCtx());
    const before = fs.get(`${AVA_DIR}/index.md`)!;
    const res = await run("update_lore_file", { entity: "Ava", content: body(['cover: "portrait.png"']) }, ctx);
    expect(res.content).toContain("would change the entry's collections");
    expect(res.content).toContain('collections: ["小说A", "共享设定"]');
    expect(res.content).toContain("file_lore_entries");
    // 拒绝发生在任何写盘之前。
    expect(fs.get(`${AVA_DIR}/index.md`)).toBe(before);
    expect(ctx.loreChanged).toBe(0);
  });

  it("照抄了两行就照常写", async () => {
    const ctx = withFiling(makeCtx());
    const res = await run("update_lore_file", {
      entity: "Ava",
      content: body(['cover: "portrait.png"', 'collections: ["小说A", "共享设定"]']),
    }, ctx);
    expect(res.content).not.toContain("Error");
    expect(fs.get(`${AVA_DIR}/index.md`)).toContain("新的正文。");
  });

  it("改掉 cover 同样被拒绝——那是作者在 lightbox 里设的", async () => {
    const ctx = withFiling(makeCtx());
    const res = await run("update_lore_file", {
      entity: "Ava",
      content: body(['cover: "battle.png"', 'collections: ["小说A", "共享设定"]']),
    }, ctx);
    expect(res.content).toContain("cover");
    expect(res.content).toContain('Keep `cover: "portrait.png"`');
  });

  it("本来就未归集的条目，不写这一行是对的", async () => {
    const ctx = makeCtx();
    const res = await run("update_lore_file", { entity: "Ava", content: body([]) }, ctx);
    expect(res.content).not.toContain("Error");
  });
});

describe("delete_lore_image 摘掉头像", () => {
  it("把头像移进 backups、清空 avatarPath，图库一张不动", async () => {
    const ctx = withGallery(makeCtx());
    fs.set(`${AVA_DIR}/avatar.png`, "OLD_AVATAR");
    ctx.loreIndex.characters[0].avatarPath = `${AVA_DIR}/avatar.png`;

    const res = await run("delete_lore_image", { entity: "Ava", file: "avatar", reason: "设错了" }, ctx);
    expect(res.content).toContain('Removed the avatar of entity "Ava"');
    expect(fs.has(`${AVA_DIR}/avatar.png`)).toBe(false);
    expect(backupsOf().some((p) => fs.get(p) === "OLD_AVATAR")).toBe(true);
    expect(ctx.loreIndex.characters[0].avatarPath).toBe(null);
    // 图库是另一回事：摘头像不该顺手动 images.md。
    expect(fs.get(`${AVA_DIR}/images.md`)).toBe(IMAGES_MD);
    expect(ctx.loreIndex.characters[0].images.map((i) => i.file)).toEqual(["portrait.png", "battle.png"]);
    expect(ctx.loreChanged).toBe(1);
  });

  it("认那个真文件名，不只认 avatar 这个词", async () => {
    const ctx = withGallery(makeCtx());
    fs.set(`${AVA_DIR}/avatar.webp`, "OLD");
    ctx.loreIndex.characters[0].avatarPath = `${AVA_DIR}/avatar.webp`;
    const res = await run("delete_lore_image", { entity: "Ava", file: "avatar.webp" }, ctx);
    expect(res.content).toContain("Removed the avatar");
    expect(fs.has(`${AVA_DIR}/avatar.webp`)).toBe(false);
  });

  it("本来就没有头像时说清楚，而不是静静成功", async () => {
    const ctx = withGallery(makeCtx());
    const res = await run("delete_lore_image", { entity: "Ava", file: "avatar" }, ctx);
    expect(res.content).toContain("has no avatar");
    expect(ctx.loreChanged).toBe(0);
  });

  it("图库里真有一张叫这个名字的图时，删的还是那张图", async () => {
    // 兼容性：图库项先认，所以这条路上的老行为一个字都没变。
    const ctx = withGallery(makeCtx());
    fs.set(`${AVA_DIR}/avatar.png`, "GALLERY_PIC");
    ctx.loreIndex.characters[0].images.push(
      { file: "avatar.png", desc: "同名的图库图", slot: null, absPath: `${AVA_DIR}/avatar.png` },
    );
    fs.set(`${AVA_DIR}/images.md`, `${IMAGES_MD}\n## avatar.png\n同名的图库图\n`);
    const res = await run("delete_lore_image", { entity: "Ava", file: "avatar.png" }, ctx);
    expect(res.content).toContain("Deleted gallery image avatar.png");
  });

  it("找不到的文件名，在这条有头像时顺带指出摘头像的写法", async () => {
    const ctx = withGallery(makeCtx());
    ctx.loreIndex.characters[0].avatarPath = `${AVA_DIR}/avatar.png`;
    const res = await run("delete_lore_image", { entity: "Ava", file: "ghost.png" }, ctx);
    expect(res.content).toContain("not in the gallery");
    expect(res.content).toContain('file: "avatar"');
  });
});

describe("move_lore_entity 不抹掉归属与封面", () => {
  // #552 修了 update_lore_meta 和 update_lore_file，漏了第三个整份重写 frontmatter
  // 的写入方。窗口是真的：一次长运行进行中作者在面板里归了一条集，这次运行随后给
  // 它改个名，归属就没了——和那两个一模一样的形状。
  it("改名之后，盘上的 collections / cover 原样还在", async () => {
    const ctx = withFiling(makeCtx());
    const res = await run("move_lore_entity", { entity: "Ava", new_name: "Ava Reyes" }, ctx);
    expect(res.content).not.toContain("Error");
    // 落点的 id 由 slugifyEntityId 决定，测试不猜它——找那份唯一的 index.md。
    const path = [...fs.keys()].find((k) => k.includes("/characters/") && k.endsWith("/index.md"))!;
    const written = fs.get(path)!;
    expect(written).toContain('collections: ["小说A", "共享设定"]');
    expect(written).toContain('cover: "portrait.png"');
  });

  it("换分类同样带着走", async () => {
    const ctx = withFiling(makeCtx());
    const res = await run("move_lore_entity", { entity: "Ava", new_category: "world" }, ctx);
    expect(res.content).not.toContain("Error");
    const written = fs.get(`${dirOf("world", "ava")}/index.md`)!;
    expect(written).toContain('collections: ["小说A", "共享设定"]');
  });
});

describe("归集走不通时说得出下一步", () => {
  // 真实事故：派单建条目 → 想把它归进集合 → 改 frontmatter 被拒、file_lore_entries
  // 报 Unknown tool → 模型报告「工具包里没有归集手段」并回头问作者。拒绝信息里
  // 必须写着那条真正的出路。
  it("collections 拒绝里点名了怎么把 file_lore_entries 拿到手", async () => {
    const ctx = withFiling(makeCtx());
    const content = [
      "---",
      'name: "Ava"',
      "aliases: []",
      "category: characters",
      'summary: "the protagonist"',
      'cover: "portrait.png"',
      "---",
      "",
      "# Ava",
      "",
    ].join("\n");
    const res = await run("update_lore_file", { entity: "Ava", content }, ctx);
    expect(res.content).toContain("file_lore_entries");
    expect(res.content).toContain("propose_lore_plan");
    expect(res.content).toContain("'collection'");
  });
});
