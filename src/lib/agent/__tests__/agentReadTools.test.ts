/**
 * The manuscript read tools against an in-memory project:
 *   - list_files  — recursive grouped listing, natural order, caps
 *   - read_file   — line-based paging and its budget
 *   - search_text — recursive scan, snippet windowing, result caps
 *   - read_image  — path resolution, the multimodal gate, and the size ceiling
 *   - read_slides — the .pptx guard rails and the slide-paging trailer
 * plus the path containment that keeps a model-supplied `folder`/`path` inside
 * the project.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── In-memory manuscript standing in for the Tauri-backed fs ─────────────────
const fs = new Map<string, string>();
/** Paths the directory listing reports but readFile refuses — permission errors. */
const unreadable = new Set<string>();

vi.mock("../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => {
    if (unreadable.has(p)) throw new Error(`EACCES: ${p}`);
    if (!fs.has(p)) throw new Error(`ENOENT: ${p}`);
    return fs.get(p)!;
  }),
  writeFile: vi.fn(async () => {}),
  makeDir: vi.fn(async () => {}),
  fileExists: vi.fn(async (p: string) => fs.has(p)),
}));

/**
 * Rebuild the FileNode tree read_dir_recursive would return, from the flat
 * in-memory paths — so tests declare files, not directory objects. Mirrors the
 * Rust side's dotfile filter: `.ai-writer` (and any dot-entry) never appears.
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
        const leaf = i === segments.length - 1;
        if (leaf) {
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

/**
 * Real classification and limits, fake reading: `imageForModel` goes through
 * the Tauri fs plugin and then a canvas, neither of which exists in a node
 * test. Sizes come from the in-memory content's length so the tool's own
 * ceiling can still be exercised — what that ceiling now means is "even after
 * downscaling", and the downscaling itself is tested in imageDownscale.test.
 * Partial so `downscaleNote` stays real, since the tool result quotes it.
 */
vi.mock("../../image/normalize", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../image/normalize")>()),
  imageForModel: vi.fn(async (p: string) => {
    if (!fs.has(p)) throw new Error(`ENOENT: ${p}`);
    const bytes = new Uint8Array(fs.get(p)!.length);
    return { dataUrl: `data:image/png;base64,${p}`, ext: "png", bytes };
  }),
}));

/**
 * Real classification, fake conversion: the parser is Rust behind an IPC call
 * that does not exist in a node test. The fake deck returns what the Rust side
 * would, so the trailer this file asserts is the real protocol.
 */
const deck = { total: 0 };
vi.mock("../../fs/pptx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../fs/pptx")>()),
  readPptxSlides: vi.fn(async (path: string, startSlide?: number) => {
    if (!fs.has(path)) throw new Error(`ENOENT: ${path}`);
    const from = startSlide ?? 1;
    if (from > deck.total) throw new Error(`start_slide ${from} is past the end`);
    const to = Math.min(deck.total, from + 4);
    return {
      markdown: Array.from({ length: to - from + 1 }, (_, i) => `<!-- slide ${from + i} -->`).join(
        "\n\n",
      ),
      total_slides: deck.total,
      from_slide: from,
      to_slide: to,
      next_slide: to < deck.total ? to + 1 : null,
    };
  }),
}));

import { readFile } from "../../fs/fileio";
import { executeRegisteredTool, type ToolContext, type ToolId } from "../registry";
import { formatLoreIndex, readLoreEntity, type ToolResult } from "../tools";
import { MAX_IMAGE_BYTES } from "../../fs/images";

const PROJECT = "/proj";
const ALLOWED: ToolId[] = ["list_files", "read_file", "search_text", "read_image", "read_slides"];

const ctx: ToolContext = {
  projectPath: PROJECT,
  loreIndex: {},
  multimodal: false,
};

async function callFull(
  name: ToolId,
  args: Record<string, unknown>,
  over: Partial<ToolContext> = {},
): Promise<ToolResult> {
  return executeRegisteredTool(
    { id: "c1", name, arguments: JSON.stringify(args) },
    ALLOWED,
    { ...ctx, ...over },
  );
}

async function call(name: ToolId, args: Record<string, unknown>): Promise<string> {
  return (await callFull(name, args)).content;
}

const search = (args: Record<string, unknown>) => call("search_text", args);
const list = (args: Record<string, unknown> = {}) => call("list_files", args);
const read = (args: Record<string, unknown>) => call("read_file", args);

beforeEach(() => {
  fs.clear();
  unreadable.clear();
});

describe("list_files", () => {
  it("recurses into volume folders, grouped by absolute folder path", async () => {
    fs.set(`${PROJECT}/序章.md`, "x");
    fs.set(`${PROJECT}/卷一/第1章.md`, "x");
    fs.set(`${PROJECT}/卷一/第2章.md`, "x");
    fs.set(`${PROJECT}/卷二/第3章.md`, "x");

    const out = await list();

    expect(out).toContain("4 files in 3 folders under the project folder");
    expect(out).toContain(`${PROJECT}\n  序章.md`);
    expect(out).toContain(`${PROJECT}/卷一\n  第1章.md\n  第2章.md`);
    expect(out).toContain(`${PROJECT}/卷二\n  第3章.md`);
  });

  it("never lists the app's .ai-writer data", async () => {
    fs.set(`${PROJECT}/第1章.md`, "x");
    fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/index.md`, "x");

    const out = await list();

    expect(out).toContain("第1章.md");
    expect(out).not.toContain(".ai-writer");
  });

  it("orders files and folders numerically", async () => {
    fs.set(`${PROJECT}/writing/卷10/第1章.md`, "x");
    fs.set(`${PROJECT}/writing/卷2/第1章.md`, "x");
    fs.set(`${PROJECT}/writing/第10章.md`, "x");
    fs.set(`${PROJECT}/writing/第2章.md`, "x");

    const out = await list();

    expect(out.indexOf("第2章.md")).toBeLessThan(out.indexOf("第10章.md"));
    expect(out.indexOf("卷2")).toBeLessThan(out.indexOf("卷10"));
  });

  it("scopes to a subfolder", async () => {
    fs.set(`${PROJECT}/卷一/第1章.md`, "x");
    fs.set(`${PROJECT}/卷二/第2章.md`, "x");

    const out = await list({ folder: "卷一" });

    expect(out).toContain("第1章.md");
    expect(out).not.toContain("第2章.md");
  });

  it("rejects a folder that escapes the project or enters .ai-writer", async () => {
    expect(await list({ folder: "../elsewhere" })).toContain(
      "Error: Folder is outside the project",
    );
    expect(await list({ folder: ".ai-writer/lore" })).toContain(
      "Error: Folder is outside the project",
    );
  });

  it("rejects everything on a surface with no project", async () => {
    // An empty projectPath would prefix-match any absolute path — the refusal
    // has to come before the listing is attempted. Since the fence moved to the
    // registry's door (RegisteredTool.projectFree) that is where it comes from,
    // and it now reads the same for every tool rather than per-handler.
    const out = await callFull("list_files", {}, { projectPath: "" });

    expect(out.content).toContain("Error: no folder is open");
  });

  it("reports an empty manuscript", async () => {
    expect(await list()).toContain("No files found in the project folder.");
  });

  /**
   * The folder note (lib/fs/folderNote, docs/feature/lore/folder-note-plan.md).
   * Two invariants borrowed from the 取材范围 fence: it narrows automatic
   * discovery only, and what it hides is counted.
   */
  describe("folder notes", () => {
    it("quotes a folder's index.md under its line, with the draft mark when it has one", async () => {
      fs.set(`${PROJECT}/卷一/index.md`, "# 卷一\n\n主线的前十章，人物设定以此为准。\n\n* [第1章.md](第1章.md) - 开场");
      fs.set(`${PROJECT}/卷一/第1章.md`, "x");
      fs.set(`${PROJECT}/草稿/index.md`, "---\nstatus: draft\n---\n随手记的片段。");
      fs.set(`${PROJECT}/草稿/片段.md`, "x");

      const out = await list();

      expect(out).toContain(`${PROJECT}/卷一\n  (index.md: 主线的前十章，人物设定以此为准。)\n  index.md\n  第1章.md`);
      expect(out).toContain(`${PROJECT}/草稿\n  (index.md: draft — 随手记的片段。)\n`);
    });

    it("says nothing for a note with no prose yet — the unfilled template is not a description", async () => {
      fs.set(`${PROJECT}/卷一/index.md`, "# 卷一\n\n<!-- 怎么填 -->\n");
      fs.set(`${PROJECT}/卷一/第1章.md`, "x");

      const out = await list();

      expect(out).toContain(`${PROJECT}/卷一\n  index.md\n  第1章.md`);
      expect(out).not.toContain("(index.md:");
    });

    it("does not expand a deprecated folder, but counts what it holds and says the way through", async () => {
      fs.set(`${PROJECT}/第1章.md`, "x");
      fs.set(`${PROJECT}/废稿/index.md`, "---\nstatus: deprecated\n---\n第一版旧稿，人设以 v2 为准。");
      fs.set(`${PROJECT}/废稿/第1章.md`, "x");
      fs.set(`${PROJECT}/废稿/卷一/第2章.md`, "x");

      const out = await list();

      expect(out).toContain("1 file in 2 folders");
      expect(out).toContain(
        // Two, not three: the note itself was read and quoted, so it is not "not listed".
        `${PROJECT}/废稿\n  (index.md: deprecated — 第一版旧稿，人设以 v2 为准。 · 2 files here not listed; read_file still opens any of them by path`,
      );
      expect(out).not.toContain(`${PROJECT}/废稿/卷一`);
      expect(out).not.toContain("第2章.md");
      expect(out).toContain("[2 files in 1 folder marked deprecated in its index.md was not listed");
    });

    it("lists a deprecated folder in full when it is the folder the model asked for", async () => {
      fs.set(`${PROJECT}/废稿/index.md`, "---\nstatus: deprecated\n---\n旧稿。");
      fs.set(`${PROJECT}/废稿/第1章.md`, "x");
      fs.set(`${PROJECT}/废稿/卷一/第2章.md`, "x");

      const out = await list({ folder: "废稿" });

      expect(out).toContain("3 files in 2 folders under 废稿");
      expect(out).toContain("第1章.md");
      expect(out).toContain(`${PROJECT}/废稿/卷一\n  第2章.md`);
      // Listed in full, so no "not listed" count and no advice to do what it just did.
      expect(out).toContain("(index.md: deprecated — 旧稿。)\n  index.md");
      expect(out).not.toContain("not listed");
      expect(out).not.toContain("lists it anyway");
    });

    it("says a deprecated folder holding nothing but its note is empty, and is not 'no files'", async () => {
      fs.set(`${PROJECT}/废稿/index.md`, "---\nstatus: deprecated\n---\n旧稿。");

      const out = await list();

      expect(out).not.toContain("No files found");
      expect(out).toContain("(index.md: deprecated — 旧稿。 · nothing else here)");
      expect(out).not.toContain("marked deprecated");
    });

    it("is not 'no files' when everything is in a deprecated folder", async () => {
      fs.set(`${PROJECT}/废稿/index.md`, "---\nstatus: deprecated\n---\n旧稿。");
      fs.set(`${PROJECT}/废稿/第1章.md`, "x");

      const out = await list();

      expect(out).not.toContain("No files found");
      expect(out).toContain("1 file in 1 folder marked deprecated");
    });
  });
});

describe("read_file", () => {
  it("reads and searches the focused run snapshot while other documents stay live", async () => {
    const path = `${PROJECT}/writing/current.md`;
    fs.set(path, "adopted competitor output");
    fs.set(`${PROJECT}/writing/reference.md`, "adopted competitor output");
    const over = { writingFileSnapshot: { path, text: "original manuscript" } };

    const current = await callFull("read_file", { path: "writing/current.md" }, over);
    expect(current.content).toContain("original manuscript");
    expect(current.content).not.toContain("adopted competitor output");
    const search = await callFull("search_text", { query: "adopted competitor output" }, over);
    expect(search.content).toContain("reference.md");
    expect(search.content).not.toContain("current.md");
    expect((await callFull("search_text", { query: "original manuscript" }, over)).content).toContain("current.md");

    const outside = await callFull("read_file", { path: "/outside.md" }, {
      writingFileSnapshot: { path: "/outside.md", text: "private" },
    });
    expect(outside.content).toContain("outside the project");
    expect(outside.content).not.toContain("private");
  });

  it("lists and searches folder contents according to the focused run snapshot of its note", async () => {
    const path = `${PROJECT}/writing/index.md`;
    fs.set(path, "---\nstatus: deprecated\n---\n\nAdopted note.");
    fs.set(`${PROJECT}/writing/ch1.md`, "A searchable passage.");
    const over = { writingFileSnapshot: { path, text: "---\nstatus: draft\n---\n\nOriginal note." } };

    const listed = await callFull("list_files", {}, over);
    expect(listed.content).toContain("index.md: draft — Original note.");
    expect(listed.content).toContain("ch1.md");
    expect(listed.content).not.toContain("Adopted note.");
    const searched = await callFull("search_text", { query: "searchable passage" }, over);
    expect(searched.content).toContain("ch1.md");
    expect(searched.content).not.toContain("deprecated");
  });

  // The line numbers are the whole point of the contract rewrite_lines and
  // propose_edit depend on (docs/feature/agent/edit-loop-plan.md §4.1): a model
  // that has to COUNT lines in 4000 unnumbered characters cannot name a region,
  // and a `find` rebuilt from memory loses a space and fails the match.
  it("numbers every line and says the numbers are not file content", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "第一行\n第二行");

    const out = await read({ path: `${PROJECT}/writing/ch1.md` });

    expect(out).toContain("     1\t第一行\n     2\t第二行");
    expect(out).toContain("whole file, 2 lines");
    expect(out).toContain("never copy it into an edit");
  });

  // Uniform, not conditional: "read_file output has line numbers" is a fact the
  // model can rely on; "long reads have line numbers" is a judgement it has to
  // make first, and it would make it while writing the very argument that then
  // fails to match.
  it("numbers a whole short file too, not just a paged one", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "只有一行");

    expect(await read({ path: `${PROJECT}/writing/ch1.md` })).toContain("     1\t只有一行");
  });

  // 【当前文件】 hands the model a project-relative path, so it answers with
  // one; a tool that only accepted absolute paths made that file unreadable.
  it("accepts a project-relative path", async () => {
    fs.set(`${PROJECT}/卷一/第1章.md`, "第一行");

    expect(await read({ path: "卷一/第1章.md" })).toContain("     1\t第一行");
  });

  it("pages a long file on line boundaries and hands back the next start_line", async () => {
    const line = "甲".repeat(199); // 200 chars with its newline
    fs.set(`${PROJECT}/writing/ch1.md`, Array.from({ length: 50 }, () => line).join("\n"));

    const out = await read({ path: `${PROJECT}/writing/ch1.md` });

    expect(out).toContain("lines 1-20 of 50 shown");
    // The exact phrase read_lore_entity's paging emits too — one pageLines
    // implementation, so the continue hint cannot fork between the tools.
    expect(out).toContain("pass start_line=21 to continue");
    // Cut on a line boundary — no partial line before the note.
    expect(out.split("\n\n[...")[0].split("\n")).toHaveLength(20);
  });

  // The numbers a continued read carries are the file's, not the page's —
  // otherwise every rewrite_lines after the first page would name a region
  // 20 lines above the one the model meant.
  it("continues from a given start_line and numbers from there", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "一\n二\n三\n四");

    const out = await read({ path: `${PROJECT}/writing/ch1.md`, start_line: 3 });

    expect(out).toContain("     3\t三\n     4\t四");
    expect(out).not.toContain("一");
    expect(out).toContain("lines 3-4 of 4 shown");
  });

  it("still returns content when a single line exceeds the budget", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "甲".repeat(9000));

    const out = await read({ path: `${PROJECT}/writing/ch1.md` });

    expect(out).toContain("cut mid-line");
    // The budget is spent on file content; the gutter rides on top of it, so
    // the cut is still exactly 4000 characters of the file itself.
    expect(out.split("\n\n[...")[0]).toHaveLength(4000 + "     1\t".length);
  });

  // Before the cursor, "cut mid-line" was the end of the road: no coordinate
  // to continue from, and the whole-line continuation note was gated on there
  // being a further LINE. So a file that is one long line — a minified page, a
  // saved web page, an exported report — could not be read past its first 4000
  // characters, and a model that then rewrote that line dropped the rest
  // without anything erroring (html-read-edit-plan.md §6).
  describe("paging inside one long line", () => {
    /** Strip the gutter back off, so a round-trip can be compared to the file. */
    const unnumber = (out: string) =>
      out
        .split("\n\n[...")[0]
        .split("\n")
        .map((l) => l.replace(/^ *\d+\t/, ""))
        .join("\n");

    it("reads a one-line file to its end, following the cursor", async () => {
      const body = Array.from({ length: 30_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
      fs.set(`${PROJECT}/落地页.html`, body);

      let cursor: number | undefined;
      let got = "";
      let calls = 0;
      for (;;) {
        const out = await read({ path: `${PROJECT}/落地页.html`, start_line: cursor });
        calls++;
        got += unnumber(out);
        const next = out.match(/pass start_line=([\d.]+)/);
        if (!next) break;
        cursor = Number(next[1]);
        expect(calls).toBeLessThan(20); // a cursor that does not advance would spin
      }

      expect(got).toBe(body);
      expect(calls).toBe(Math.ceil(30_000 / 4000));
    });

    it("names the cursor to continue inside the line, and how many pages are left", async () => {
      fs.set(`${PROJECT}/落地页.html`, "甲".repeat(9000));

      const out = await read({ path: `${PROJECT}/落地页.html` });

      expect(out).toContain("cut mid-line");
      expect(out).toContain("pass start_line=1.0001");
      expect(out).toContain("not a line number");
      // 9000 chars is three pages; two of them are still to come.
      expect(out).toContain("2 more page(s) finish it (1.0001 … 1.0002)");
    });

    it("says which characters of the line a continuation page holds", async () => {
      fs.set(`${PROJECT}/落地页.html`, "甲".repeat(10_000));

      const out = await read({ path: `${PROJECT}/落地页.html`, start_line: 1.0001 });

      expect(out).toContain("lines 1-1 of 1 shown (line 1, characters 4001-8000 of 10000)");
      expect(out).toContain("pass start_line=1.0002");
    });

    // The tail of a long line used to be unreachable in a multi-line file too:
    // paging advanced past it to the next whole line and never came back.
    it("finishes a long line mid-file and then packs the lines after it", async () => {
      const lines = ["短一", "短二", "长".repeat(10_000), "短四", "短五"];
      fs.set(`${PROJECT}/mixed.md`, lines.join("\n"));

      let cursor: number | undefined;
      let got = "";
      for (;;) {
        const out = await read({ path: `${PROJECT}/mixed.md`, start_line: cursor });
        got += unnumber(out);
        const next = out.match(/pass start_line=([\d.]+)/);
        if (!next) break;
        // A whole-line boundary joins with a newline; a mid-line one does not.
        if (!next[1].includes(".")) got += "\n";
        cursor = Number(next[1]);
      }

      expect(got).toBe(lines.join("\n"));
    });

    it("answers an invented cursor with the right one", async () => {
      fs.set(`${PROJECT}/mixed.md`, `短一\n${"长".repeat(10_000)}`);

      expect(await read({ path: `${PROJECT}/mixed.md`, start_line: 1.0009 })).toContain(
        "Line 1 fits in one page — pass start_line=1.",
      );
      expect(await read({ path: `${PROJECT}/mixed.md`, start_line: 2.0009 })).toContain(
        "Its last page is start_line=2.0002.",
      );
    });

    // A model that stringifies its arguments would otherwise silently get
    // line 1 — the fractional part is where that stops being harmless.
    it("accepts the cursor as a string", async () => {
      fs.set(`${PROJECT}/落地页.html`, "甲".repeat(10_000));

      expect(await read({ path: `${PROJECT}/落地页.html`, start_line: "1.0001" })).toContain(
        "characters 4001-8000",
      );
    });

    it("warns that a range rewrite would take the part not shown", async () => {
      fs.set(`${PROJECT}/落地页.html`, "甲".repeat(9000));
      const args = { path: `${PROJECT}/落地页.html` };

      const withEdit = (
        await executeRegisteredTool(
          { id: "c1", name: "read_file", arguments: JSON.stringify(args) },
          ["read_file", "propose_edit"],
          ctx,
        )
      ).content;
      const without = await read(args);

      expect(withEdit).toContain("quote a distinctive fragment into propose_edit's 'find'");
      // Not on a run that cannot call it, and not on an ordinary page.
      expect(without).not.toContain("propose_edit");
      fs.set(`${PROJECT}/短.md`, "一\n二");
      expect(await read({ path: `${PROJECT}/短.md` })).not.toContain("longer than one page");
    });
  });

  // The counterpart of read_slides' deck index: a map of the file arrives with
  // the page that could not hold it, so "rewrite the 风险 section" does not
  // begin by paging 4000 characters at a time until that section goes by.
  describe("heading index", () => {
    // Seven lines per section, so the fourth heading is well past one page.
    const long = (headings: string[]) =>
      headings.map((h) => `${h}\n${`${"文".repeat(199)}\n`.repeat(6)}`).join("");

    it("leads a paged document with its headings and their line numbers", async () => {
      fs.set(`${PROJECT}/报告.md`, long(["# 总述", "## 现状", "## 风险", "## 建议"]));

      const out = await read({ path: `${PROJECT}/报告.md` });

      expect(out).toContain("Headings in this file");
      expect(out).toContain("L1  总述");
      expect(out).toContain("L15  风险");
      // Nesting is visible, so the model can tell a section from a subsection.
      expect(out).toContain("  L8  现状");
      // And it comes before the page it indexes.
      expect(out.indexOf("L22  建议")).toBeLessThan(out.indexOf("     1\t# 总述"));
    });

    it("omits the index when the whole file came back", async () => {
      fs.set(`${PROJECT}/短.md`, "# 一\n正文\n## 二\n正文");
      expect(await read({ path: `${PROJECT}/短.md` })).not.toContain("Headings in this file");
    });

    it("omits it for a document with nothing to index", async () => {
      fs.set(`${PROJECT}/白.txt`, `${"字".repeat(199)}\n`.repeat(40));
      const out = await read({ path: `${PROJECT}/白.txt` });
      expect(out).toContain("lines 1-20 of");
      expect(out).not.toContain("Headings in this file");
    });

    // extractHeadings skips fenced code, which is what keeps a shell prompt or
    // a CSS id in an .html page from being indexed as a section.
    it("does not index a '#' inside a code fence", async () => {
      fs.set(
        `${PROJECT}/手册.md`,
        `# 标题\n\n\`\`\`sh\n# 这是注释\n\`\`\`\n\n## 小节\n${`${"文".repeat(199)}\n`.repeat(30)}`,
      );

      const out = await read({ path: `${PROJECT}/手册.md` });
      const index = out.split("     1\t")[0];

      expect(index).toContain("L1  标题");
      expect(index).toContain("L7  小节");
      // The comment is in the page below, of course — what matters is that it
      // is not offered as a section anyone could name.
      expect(index).not.toContain("这是注释");
    });
  });

  /**
   * The map for the file the heading index cannot map — and that is not an edge
   * case, it is the document someone asks an agent to ADD headings to. Before
   * this, "give this wall of text some structure" began with paging the whole
   * thing 4,000 characters at a time, because the one map read_file offered
   * needed the structure that was missing.
   */
  describe("paragraph index", () => {
    /** `n` paragraphs of one long line each, blank-line separated. */
    const paragraphs = (n: number) =>
      Array.from({ length: n }, (_, i) => `第${i + 1}段起头，${"文".repeat(195)}`).join("\n\n");

    it("maps a headingless document by its paragraph starts", async () => {
      fs.set(`${PROJECT}/长文.md`, paragraphs(30));

      const out = await read({ path: `${PROJECT}/长文.md` });

      expect(out).toContain("This file has no headings");
      // Blank-line separated, so paragraph k starts on line 2k-1.
      expect(out).toContain("L1  第1段起头");
      expect(out).toContain("L21  第11段起头");
      // The opening is clipped — this is a map, not a second copy of the file.
      expect(out).toContain("…");
      // And it precedes the page it indexes.
      expect(out.indexOf("L21  第11段起头")).toBeLessThan(out.indexOf("     1\t第1段起头"));
    });

    it("yields to the heading index when there is one", async () => {
      const headed = `# 总述\n\n${paragraphs(20)}\n\n## 小节\n\n${paragraphs(20)}`;
      fs.set(`${PROJECT}/有标题.md`, headed);

      const out = await read({ path: `${PROJECT}/有标题.md` });
      expect(out).toContain("Headings in this file");
      expect(out).not.toContain("This file has no headings");
    });

    it("omits the map when the whole file came back", async () => {
      fs.set(`${PROJECT}/短.md`, "一段\n\n二段");
      expect(await read({ path: `${PROJECT}/短.md` })).not.toContain("This file has no headings");
    });

    it("says nothing about a file with only one paragraph", async () => {
      // One row is not a map of anything.
      fs.set(`${PROJECT}/一整段.txt`, `${"字".repeat(199)}\n`.repeat(40));
      expect(await read({ path: `${PROJECT}/一整段.txt` })).not.toContain("This file has no headings");
    });

    /**
     * The property that makes the map worth having on the files it exists for.
     * Taking the first sixty paragraphs of a 400-paragraph manuscript maps its
     * first sixth and leaves the model paging for everything else — the map
     * would have bought nothing on precisely the largest documents.
     */
    it("samples across the WHOLE file rather than listing the first sixty", async () => {
      fs.set(`${PROJECT}/巨长.md`, paragraphs(400));

      const out = await read({ path: `${PROJECT}/巨长.md` });
      const index = out.split("     1\t")[0];

      expect(index).toContain("400 paragraphs");
      expect(index).toContain("every 7th one");
      // Reaches the far end of the document, which is the whole point.
      expect(index).toContain("第393段起头");
      // And stays inside its row budget.
      expect(index.split("\n").filter((l) => /^L\d+ /.test(l)).length).toBeLessThanOrEqual(60);
    });

    it("does not treat a blank line inside a code fence as a paragraph break", async () => {
      // Same rule extractHeadings keeps: a map that says otherwise sends an
      // edit into the middle of a code block.
      fs.set(
        `${PROJECT}/带围栏.md`,
        `开头一段\n\n\`\`\`js\nconst a = 1;\n\nconst b = 2;\n\`\`\`\n\n${paragraphs(30)}`,
      );

      const index = (await read({ path: `${PROJECT}/带围栏.md` })).split("     1\t")[0];
      expect(index).not.toContain("const b");
    });
  });

  // The map an .html deck gets instead. edit-loop-plan.md §5.1 argued no
  // file-type test was needed because ".html has read_slides' index instead" —
  // true of read_slides, and never wired into read_file, which is the tool a
  // model reaches for first. Without this, "change slide 3" starts by paging
  // 4000 characters at a time (docs/feature/agent/html-read-edit-plan.md §4).
  describe("the .html deck index", () => {
    /** A deck long enough that one read cannot carry it. */
    const deck = (n: number) =>
      `<!DOCTYPE html>\n<html>\n<body>\n${Array.from(
        { length: n },
        (_, i) =>
          `<section class="slide">\n<h2>第 ${i + 1} 页</h2>\n<p>${"内容".repeat(300)}</p>\n</section>`,
      ).join("\n")}\n</body>\n</html>`;

    it("maps a paged deck by slide, with the lines each one occupies", async () => {
      fs.set(`${PROJECT}/图示/发布.html`, deck(12));

      const out = await read({ path: `${PROJECT}/图示/发布.html` });

      expect(out).toContain("This deck has 12 slide(s)");
      expect(out).toContain("1. 第 1 页 (lines ");
      expect(out).toContain("12. 第 12 页 (lines ");
      // The map is in front of the page, like every other index here.
      expect(out.indexOf("This deck has")).toBeLessThan(out.indexOf("     1\t"));
    });

    it("points at read_slides when the run holds it", async () => {
      fs.set(`${PROJECT}/图示/发布.html`, deck(12));

      expect(await read({ path: `${PROJECT}/图示/发布.html` })).toContain(
        "Read one slide with read_slides (start_slide=N)",
      );
    });

    // docs/reference/tool-presence.md: WRITER_PRESET and NARRATOR_PRESET both
    // carry read_file without read_slides. The map still earns its place — the
    // line ranges are coordinates whoever reads them — but naming a tool this
    // run cannot call would spend a round on an unknown-tool error.
    it("keeps the map but names no tool when the run has no read_slides", async () => {
      fs.set(`${PROJECT}/图示/发布.html`, deck(12));

      const out = (
        await executeRegisteredTool(
          { id: "c1", name: "read_file", arguments: JSON.stringify({ path: `${PROJECT}/图示/发布.html` }) },
          ["read_file"],
          ctx,
        )
      ).content;

      expect(out).toContain("This deck has 12 slide(s)");
      expect(out).not.toContain("read_slides");
    });

    it("samples rather than truncates a deck past the row cap", async () => {
      fs.set(`${PROJECT}/图示/大.html`, deck(200));

      const out = await read({ path: `${PROJECT}/图示/大.html` });
      const rows = out.split("\n").filter((l) => /^\d+\. 第 \d+ 页 \(lines /.test(l));

      expect(out).toContain("This deck has 200 slide(s)");
      expect(rows.length).toBeLessThanOrEqual(60);
      // The point of sampling: the map covers the END of the deck too, which a
      // "first 60" truncation would not.
      expect(rows[rows.length - 1]).toMatch(/^19[0-9]\./);
    });

    // A page the selectors could not divide is one slide the size of the whole
    // page; "this deck has 1 slide" maps nothing. It is mapped by its markup
    // instead, so that "rewrite the 三个季度 section" arrives as a range.
    it("maps a page with no slide sections by its landmarks", async () => {
      fs.set(
        `${PROJECT}/落地页.html`,
        `<!DOCTYPE html>\n<html>\n<body>\n<main>\n<div id="hero">\n<h1>产品发布计划</h1>\n` +
          `<p>${"内容".repeat(1500)}</p>\n</div>\n<div id="quarters">\n<h2>三个季度</h2>\n` +
          `<p>${"细节".repeat(1500)}</p>\n</div>\n</main>\n</body>\n</html>`,
      );

      const out = await read({ path: `${PROJECT}/落地页.html` });

      expect(out).toContain("This page has no slide sections");
      expect(out).toContain('<div id="quarters"> 三个季度 (lines 9-12)');
      // It is a deck index's alternative, not an addition to it.
      expect(out).not.toContain("This deck has");
      expect(out).not.toContain("read_slides");
      // And it goes in front of the page, like every other map here.
      expect(out.indexOf("This page has no slide")).toBeLessThan(out.indexOf("     1\t"));
    });

    it("falls back to the paragraph map when a page has no landmarks either", async () => {
      fs.set(
        `${PROJECT}/无结构.html`,
        `<!DOCTYPE html>\n<html>\n<body>\n<div>${"长文".repeat(3000)}</div>\n</body>\n</html>`,
      );

      const out = await read({ path: `${PROJECT}/无结构.html` });

      expect(out).not.toContain("This page has no slide sections");
      expect(out).not.toContain("This deck has");
    });

    it("does not map a deck the response carries whole", async () => {
      fs.set(`${PROJECT}/图示/小.html`, "<body>\n<section class=\"slide\">A</section>\n<section class=\"slide\">B</section>\n</body>");

      const out = await read({ path: `${PROJECT}/图示/小.html` });

      expect(out).toContain("whole file, ");
      expect(out).not.toContain("This deck has");
    });
  });

  it("errors when start_line is past the end", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "一\n二");

    expect(await read({ path: `${PROJECT}/writing/ch1.md`, start_line: 9 })).toContain(
      "Error: start_line 9 is past the end of the file, which has 2 line(s).",
    );
  });

  it("reads a file anywhere in the project, not just under writing/", async () => {
    fs.set(`${PROJECT}/大纲.md`, "自由组织");

    expect(await read({ path: `${PROJECT}/大纲.md` })).toContain("自由组织");
  });

  it("rejects a path outside the project", async () => {
    expect(await read({ path: "/etc/passwd" })).toContain(
      "Error: Path is outside the project",
    );
  });

  it("rejects the app's .ai-writer data", async () => {
    // Reading profile.json or lore text here would hand it to whoever planted
    // a prompt injection — those files have their own tools.
    fs.set(`${PROJECT}/.ai-writer/profile.json`, "{}");
    fs.set(`${PROJECT}/.ai-writer/tmp/chat/s1/a.json`, "{}");

    expect(await read({ path: `${PROJECT}/.ai-writer/profile.json` })).toContain(
      "Error: Path is outside the project",
    );
    expect(await read({ path: `${PROJECT}/.ai-writer/tmp/chat/s1/a.json` })).toContain(
      "Error: Path is outside the project",
    );
    expect(await read({ path: `${PROJECT}/.ai-writer/tmp/chat/../../profile.json` })).toContain(
      "Error: Path is outside the project",
    );
  });

  it("allows reading dropped .txt files inside .ai-writer/tmp/chat/ and .ai-writer/tmp/roleplay/", async () => {
    fs.set(`${PROJECT}/.ai-writer/tmp/chat/s1/abc123def456.txt`, "第一行\n第二行");
    fs.set(`${PROJECT}/.ai-writer/tmp/roleplay/rp-1/notes.txt`, "剧场补充说明");
    fs.set(`${PROJECT}/.ai-writer/tmp/roleplay/rp-1/pic.png`, "png");
    fs.set(`${PROJECT}/.ai-writer/roleplay/agents.json`, "{}");

    const chatOut = await read({ path: ".ai-writer/tmp/chat/s1/abc123def456.txt" });
    expect(chatOut).toContain("1\t第一行");
    expect(chatOut).toContain("2\t第二行");

    const rpOut = await read({ path: ".ai-writer/tmp/roleplay/rp-1/notes.txt" });
    expect(rpOut).toContain("1\t剧场补充说明");

    expect(await read({ path: ".ai-writer/tmp/roleplay/rp-1/pic.png" })).toContain(
      "Error: Path is outside the project",
    );
    expect(await read({ path: ".ai-writer/roleplay/agents.json" })).toContain(
      "Error: Path is outside the project",
    );
  });

  it("rejects everything on a surface with no project", async () => {
    fs.set("/etc/passwd", "root");

    const out = await callFull(
      "read_file",
      { path: "/etc/passwd" },
      { projectPath: "" },
    );

    expect(out.content).toContain("Error: no folder is open");
  });
});

describe("search_text", () => {
  it("finds a phrase across volume subfolders with path and line number", async () => {
    fs.set(`${PROJECT}/writing/卷一/第1章.md`, "开场。\n他握紧那柄断剑。\n结束。");
    fs.set(`${PROJECT}/writing/卷二/第10章.md`, "断剑终于换了主人。");
    fs.set(`${PROJECT}/writing/卷二/第2章.md`, "无关内容。");

    const out = await search({ query: "断剑" });

    expect(out).toContain("2 matching lines in 2 documents");
    expect(out).toContain(`${PROJECT}/writing/卷一/第1章.md`);
    expect(out).toContain("L2: 他握紧那柄断剑。");
    expect(out).toContain(`${PROJECT}/writing/卷二/第10章.md`);
    expect(out).toContain("L1: 断剑终于换了主人。");
    expect(out).not.toContain("第2章");
  });

  it("orders files numerically so 第2章 comes before 第10章", async () => {
    fs.set(`${PROJECT}/writing/第10章.md`, "剑");
    fs.set(`${PROJECT}/writing/第2章.md`, "剑");

    const out = await search({ query: "剑" });

    expect(out.indexOf("第2章")).toBeLessThan(out.indexOf("第10章"));
  });

  it("matches case-insensitively", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "The Broken Sword lay there.");

    expect(await search({ query: "broken sword" })).toContain("L1: The Broken Sword lay there.");
  });

  it("skips a deprecated folder's documents and reports how many, with the way through", async () => {
    fs.set(`${PROJECT}/卷一/第1章.md`, "他握紧那柄断剑。");
    fs.set(`${PROJECT}/废稿/index.md`, "---\nstatus: deprecated\n---\n旧稿。断剑在这里出现过。");
    fs.set(`${PROJECT}/废稿/第1章.md`, "断剑。");
    fs.set(`${PROJECT}/废稿/卷一/第2章.md`, "断剑又出现了。");

    const out = await search({ query: "断剑" });

    expect(out).toContain("1 matching line in 1 document");
    expect(out).not.toContain("废稿");
    expect(out).toContain("(3 documents in 1 folder marked deprecated in its index.md was not searched. Pass that folder as 'folder' to search it anyway.)");
  });

  it("searches a deprecated folder when it is the folder asked for, the note included", async () => {
    fs.set(`${PROJECT}/废稿/index.md`, "---\nstatus: deprecated\n---\n旧稿。断剑在这里出现过。");
    fs.set(`${PROJECT}/废稿/第1章.md`, "断剑。");

    const out = await search({ query: "断剑", folder: "废稿" });

    expect(out).toContain("2 matching lines in 2 documents");
    expect(out).toContain(`${PROJECT}/废稿/index.md`);
    expect(out).not.toContain("was not searched");
  });

  it("finds what a stable folder's note says — the note is a document too", async () => {
    fs.set(`${PROJECT}/卷一/index.md`, "人设以 v2 为准。");

    expect(await search({ query: "v2" })).toContain(`${PROJECT}/卷一/index.md`);
  });

  it("scopes to a subfolder when 'folder' is given", async () => {
    fs.set(`${PROJECT}/卷一/第1章.md`, "断剑");
    fs.set(`${PROJECT}/卷二/第1章.md`, "断剑");

    const out = await search({ query: "断剑", folder: "卷一" });

    expect(out).toContain("in 1 document");
    expect(out).toContain("卷一");
    expect(out).not.toContain("卷二");
  });

  it("skips non-manuscript files", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "sword");
    fs.set(`${PROJECT}/writing/cover.png`, "sword");
    fs.set(`${PROJECT}/writing/notes.txt`, "sword");

    const out = await search({ query: "sword" });

    expect(out).toContain("in 2 documents"); // .md and .txt count; .png doesn't
    expect(out).not.toContain("cover.png");
  });

  it("windows long paragraphs around the match instead of dumping the line", async () => {
    const long = "甲".repeat(400) + "断剑" + "乙".repeat(400);
    fs.set(`${PROJECT}/writing/ch1.md`, long);

    const out = await search({ query: "断剑" });
    const snippet = out.split("L1: ")[1].split("\n")[0];

    expect(snippet).toContain("断剑");
    expect(snippet.length).toBeLessThan(220);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
  });

  // "L1" is a complete answer for prose, where a line is a sentence. On a
  // minified page line 1 IS the document, so it tells the model the match is
  // somewhere in 200,000 characters and gives it no way to ask for that part.
  // With the cursor, finding a region in such a file is one search and one
  // read rather than unbounded paging.
  it("hands a jump cursor when the hit sits on a line too long to read whole", async () => {
    fs.set(`${PROJECT}/落地页.html`, `${"甲".repeat(9000)}断剑${"乙".repeat(2000)}`);

    const out = await search({ query: "断剑" });

    expect(out).toContain("character 9001 of 11002");
    expect(out).toContain("read from it with start_line=1.0002");
  });

  it("leaves an ordinary hit's coordinate alone", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "一\n他握紧那柄断剑。");

    const out = await search({ query: "断剑" });

    expect(out).toContain("L2: 他握紧那柄断剑。");
    expect(out).not.toContain("read from it with");
  });

  // A handful of hits means the search FOUND the place, and what happens next
  // is an edit there — which needs the surrounding text. Without this it is
  // another read_file round for a passage this call already had in memory.
  describe("context around a hit", () => {
    it("gives the neighbouring lines when there are few hits", async () => {
      fs.set(`${PROJECT}/writing/ch1.md`, "一\n二\n他握紧那柄断剑。\n四\n五");

      const out = await search({ query: "断剑" });

      expect(out).toContain("> L3: 他握紧那柄断剑。");
      expect(out).toContain("  L1: 一");
      expect(out).toContain("  L5: 五");
      expect(out).toContain('">" marks the matching line');
    });

    it("does not run off the top or bottom of the file", async () => {
      fs.set(`${PROJECT}/writing/ch1.md`, "断剑\n二");
      const out = await search({ query: "断剑" });
      expect(out).toContain("> L1: 断剑");
      expect(out).toContain("  L2: 二");
    });

    // Thirty hits means the query has not found anything yet — the answer is a
    // narrower query, not five times more text.
    it("stays terse when the hits are many", async () => {
      fs.set(`${PROJECT}/writing/ch1.md`, Array.from({ length: 12 }, (_, i) => `剑 ${i}`).join("\n"));

      const out = await search({ query: "剑" });

      expect(out).not.toContain("> L");
      expect(out).toContain("  L1: 剑 0");
    });
  });

  it("caps hits per file and reports how many were omitted", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, Array.from({ length: 20 }, (_, i) => `剑 ${i}`).join("\n"));

    const out = await search({ query: "剑" });

    expect(out).toContain("20 matching lines in 1 document");
    expect(out).toContain("[... 12 more in this file ...]");
    expect(out).toContain("L8:");
    expect(out).not.toContain("L9:");
  });

  it("caps total hits across files and says so", async () => {
    for (let f = 0; f < 10; f++) {
      fs.set(`${PROJECT}/writing/ch${f}.md`, Array.from({ length: 8 }, () => "剑").join("\n"));
    }

    const out = await search({ query: "剑" });

    expect(out).toContain("80 matching lines in 10 documents");
    expect(out).toContain("40 more matching lines in documents not shown");
  });

  it("reports no matches without pretending to have searched nothing", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "无关内容");

    const out = await search({ query: "断剑" });

    expect(out).toContain('No matches for "断剑"');
    expect(out).toContain("1 document and 0 knowledge-base files searched");
  });

  it("requires a non-empty query", async () => {
    expect(await search({ query: "   " })).toContain("Error: 'query' argument is required.");
    expect(await search({})).toContain("Error: 'query' argument is required.");
  });

  it("rejects a folder that escapes the project or enters .ai-writer", async () => {
    fs.set(`${PROJECT}/.ai-writer/lore/characters/ava/index.md`, "断剑");

    expect(await search({ query: "断剑", folder: "../elsewhere" })).toContain(
      "Error: Folder is outside the project",
    );
    expect(await search({ query: "断剑", folder: ".ai-writer/lore" })).toContain(
      "Error: Folder is outside the project",
    );
  });

  it("skips an unreadable file rather than failing the whole search", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "断剑");
    fs.set(`${PROJECT}/writing/ch2.md`, "断剑");
    unreadable.add(`${PROJECT}/writing/ch2.md`);

    const out = await search({ query: "断剑" });

    expect(out).toContain("in 1 document");
    expect(out).toContain("ch1.md");
  });
});

describe("read_image", () => {
  const readImage = (path: string) => callFull("read_image", { path }, { multimodal: true });
  /** A document's illustration, where `saveDocumentAsset` actually puts one. */
  const ILLUSTRATION = `${PROJECT}/writing/卷一/assets/第三章/img-1.png`;

  it("refuses on a text-only model instead of sending pixels it can't read", async () => {
    fs.set(ILLUSTRATION, "x");

    const out = await call("read_image", { path: ILLUSTRATION });

    expect(out).toContain("text-only");
  });

  it("hands an image back as visual input, not as text", async () => {
    fs.set(ILLUSTRATION, "x");

    const out = await readImage(ILLUSTRATION);

    expect(out.imageDataUrls).toEqual([`data:image/png;base64,${ILLUSTRATION}`]);
    // The path too: the model needs it to talk about the picture afterwards
    // (and to ask for an edit of it).
    expect(out.content).toContain(ILLUSTRATION);
  });

  it("resolves a project-relative path", async () => {
    fs.set(ILLUSTRATION, "x");

    const out = await readImage("writing/卷一/assets/第三章/img-1.png");

    expect(out.imageDataUrls).toHaveLength(1);
  });

  it("decodes a link copied out of a document", async () => {
    // `imageMarkdown` percent-encodes each segment, so the link the model reads
    // in a chapter names no file on disk until it is decoded.
    fs.set(ILLUSTRATION, "x");
    const encoded = ILLUSTRATION.split("/").map(encodeURIComponent).join("/");

    const out = await readImage(`/${encoded.slice(1)}`);

    expect(out.imageDataUrls).toHaveLength(1);
  });

  it("reads reference art from anywhere in the project, not just writing/", async () => {
    // Unlike read_file: an image tool can't leak the lore's or the profile's
    // text back to whoever planted an instruction, and the author's reference
    // folder is the ordinary case.
    fs.set(`${PROJECT}/参考图/外套.png`, "x");

    const out = await readImage(`${PROJECT}/参考图/外套.png`);

    expect(out.imageDataUrls).toHaveLength(1);
  });

  it("refuses outright on a surface with no project", async () => {
    // Containment is a prefix test, and every absolute path is inside the
    // empty prefix — so this must be refused before it is reached. This tool is
    // where that was first noticed; the registry's door now says it for all of
    // them, and `readProjectImage` keeps its own guard behind it.
    fs.set("/etc/secret.png", "x");

    const out = await callFull(
      "read_image",
      { path: "/etc/secret.png" },
      { multimodal: true, projectPath: "" },
    );

    expect(out.content).toContain("Error: no folder is open");
    expect(out.imageDataUrls).toBeUndefined();
  });

  it("refuses a path that escapes the project", async () => {
    fs.set("/etc/secret.png", "x");

    const out = await readImage(`${PROJECT}/../etc/secret.png`);

    expect(out.content).toContain("outside the project");
    expect(out.imageDataUrls).toBeUndefined();
  });

  it("sends a text file to read_file rather than trying to decode it", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "断剑");

    const out = await readImage(`${PROJECT}/writing/ch1.md`);

    expect(out.content).toContain("not an image");
    expect(out.content).toContain("read_file");
  });

  it("says how to build a correct path when the file isn't there", async () => {
    // A bare "not found" leaves the model retrying the same wrong spelling —
    // and the two ways to name an image differ.
    const out = await readImage(`${PROJECT}/writing/assets/nope.png`);

    expect(out.content).toContain("list_files");
    expect(out.content).toMatch(/relative to that document/);
  });

  it("refuses a picture too big to send", async () => {
    fs.set(ILLUSTRATION, "x".repeat(MAX_IMAGE_BYTES + 1));

    const out = await readImage(ILLUSTRATION);

    expect(out.content).toContain("too large");
    expect(out.imageDataUrls).toBeUndefined();
  });
});

describe("read_slides", () => {
  const DECK = `${PROJECT}/材料/路演.pptx`;
  const slides = (args: Record<string, unknown>) => call("read_slides", args);

  beforeEach(() => {
    fs.set(DECK, "PK\u0003\u0004…");
    deck.total = 12;
  });

  it("hands back the whole deck with no paging note when it fits", async () => {
    deck.total = 3;

    const out = await slides({ path: DECK });

    expect(out).toContain("<!-- slide 1 -->");
    expect(out).toContain("<!-- slide 3 -->");
    expect(out).not.toContain("[...");
  });

  it("says where it stopped and what to pass next", async () => {
    const out = await slides({ path: DECK });

    expect(out).toContain("slides 1-5 of 12 shown");
    expect(out).toContain("start_slide=6");
  });

  it("resumes from a slide number without re-reporting the start of the deck", async () => {
    const out = await slides({ path: DECK, start_slide: 6 });

    expect(out).toContain("<!-- slide 6 -->");
    expect(out).not.toContain("<!-- slide 1 -->");
    expect(out).toContain("slides 6-10 of 12 shown");
  });

  it("drops the resume note on the last page", async () => {
    const out = await slides({ path: DECK, start_slide: 11 });

    expect(out).toContain("slides 11-12 of 12 shown");
    expect(out).not.toContain("start_slide=");
  });

  it("refuses a file that is not a presentation, naming the tool that reads it", async () => {
    fs.set(`${PROJECT}/notes.md`, "hi");

    const out = await slides({ path: `${PROJECT}/notes.md` });

    expect(out).toContain("read_file");
  });

  it("says legacy .ppt cannot be read rather than failing on the parse", async () => {
    // The zip reader genuinely cannot open an OLE compound file, so the honest
    // answer comes up front — not a mangled result that reads like a short deck.
    const out = await slides({ path: `${PROJECT}/材料/旧稿.ppt` });

    expect(out).toContain(".pptx");
  });

  it("keeps the app's own data off-limits, like read_file", async () => {
    const out = await slides({ path: `${PROJECT}/.ai-writer/lore/x.pptx` });

    expect(out).toContain("outside the project");
  });

  it("sends a model reading a presentation with read_file to the right tool", async () => {
    // Without this the model spends a round on binary noise and concludes the
    // deck is empty.
    const out = await read({ path: DECK });

    expect(out).toContain("read_slides");
  });
});

/**
 * `list_lore_entities`' rendering. The interesting case is an **orphan**
 * category (lib/lore/categories): its entries are readable and editable, but
 * `create_lore_entity` / `move_lore_entity` refuse it, so the listing has to say
 * so — otherwise the model only finds out by having a call rejected.
 */
describe("formatLoreIndex", () => {
  it("marks a category no enabled pack declares, and leaves declared ones bare", () => {
    const out = formatLoreIndex({
      characters: [{ name: "Aria", summary: "骑士" } as never],
      npcs: [{ name: "Guard", summary: "" } as never],
      world: [],
    });
    expect(out).toContain("[characters]\n");
    expect(out).toContain("  - Aria: 骑士");
    expect(out).toMatch(/\[npcs\] {2}\(no enabled capability pack declares this category/);
    expect(out).toContain("  - Guard: (no summary)");
    // An empty category gets no header of its own — it moves to the one-line
    // "no entries yet" summary instead (asserted below).
    expect(out).not.toContain("[world]");
    expect(out).toMatch(/Categories with no entries yet[^\n]*world/);
  });

  /**
   * id↔标签对照。模型看到的一直只有英文文件夹 id，作者说的却是标签——「characters
   * 就是人物」这件事在这里说出来之前，模型的正解是新建一个「人物」分类（真实事故，
   * 见 docs/feature/agent/lore-category-visibility-plan.md）。
   */
  it("pairs a declared category with the label the author actually sees", () => {
    const out = formatLoreIndex(
      { characters: [{ name: "Aria", summary: "骑士" } as never] },
      null,
      undefined,
      true,
    );
    expect(out).toContain("[characters(人物)]");
    // The pairing sentence rides along: parameters take the id, not the label.
    expect(out).toContain("take the id, never the label");
  });

  it("quotes a category's note after its header, and only for categories that have one", () => {
    const out = formatLoreIndex(
      {
        characters: [{ name: "Aria", summary: "骑士" } as never],
        npcs: [{ name: "Guard", summary: "" } as never],
      },
      null,
      undefined,
      true,
      { characters: "有名字、会推动剧情的人。" },
    );
    expect(out).toContain("[characters(人物)] — 有名字、会推动剧情的人。\n");
    expect(out).toMatch(/\[npcs\] {2}\(no enabled capability pack/);
  });

  it("lists declared-but-empty categories as valid targets instead of hiding them", () => {
    const out = formatLoreIndex(
      { characters: [{ name: "Aria", summary: "" } as never] },
      null,
      undefined,
      true,
    );
    expect(out).toContain("Categories with no entries yet");
    expect(out).toContain("world(世界观)");
  });

  it("tells an empty project where entries may go, not just that nothing is here", () => {
    const out = formatLoreIndex({}, null, undefined, true);
    expect(out).toContain("No lore entities found in this project.");
    expect(out).toContain("characters(人物)");
  });

  it("does not call a category emptied by the 取材范围 empty", () => {
    // Under a fence the fence note explains the narrowing; a category whose
    // entries are merely out of scope must not read as "no entries yet".
    const index = {
      characters: [{ name: "Aria", summary: "", collections: ["小说A"] }] as never[],
      world: [] as never[],
    };
    expect(formatLoreIndex(index, ["小说A"])).not.toContain("Categories with no entries yet");
  });

  /**
   * 取材范围（lib/lore/collections）。被挡掉的条目要**报出数量**：一份安静缩短过的
   * 清单读起来就是「这个项目只有这几条」，模型于是理直气壮地告诉作者他的人物不存在。
   */
  it("narrows to the active collection and says how many it left out", () => {
    const index = {
      characters: [
        { name: "Aria", summary: "骑士", collections: ["小说A"] },
        { name: "Bran", summary: "游侠", collections: ["小说B"] },
        { name: "Dorn", summary: "", collections: [] },
      ] as never[],
    };
    const out = formatLoreIndex(index, ["小说A"]);
    expect(out).toContain("  - Aria [小说A]: 骑士");
    expect(out).not.toContain("Bran");
    expect(out).toContain('collection "小说A"');
    expect(out).toContain("2 further entries are filed elsewhere");
  });

  /**
   * 归属要出现在清单里。模型要归档得**一致**，就得先看得见现有的归档长什么样——
   * 否则它只能一条条 read_lore_entity 读过去，那才是真的贵。
   */
  it("lists the collections and tags each entry with its own", () => {
    const index = {
      characters: [
        { name: "Aria", summary: "骑士", collections: ["小说A", "出版方案"] },
        { name: "Dorn", summary: "", collections: [] },
      ] as never[],
    };
    const out = formatLoreIndex(index, null, ["小说A", "出版方案", "空集合"]);
    expect(out).toContain("Collections: 小说A (1) · 出版方案 (1) · 空集合 (0)");
    expect(out).toContain("  - Aria [小说A, 出版方案]: 骑士");
    // 未归集什么都不标：「没有方括号」就是答案，比写一个 (unfiled) 便宜，而且让
    // 还没分家的条目一眼扫得出来。
    expect(out).toContain("  - Dorn: (no summary)");
  });

  it("costs a project with no collections nothing at all", () => {
    const index = { characters: [{ name: "Aria", summary: "骑士", collections: [] }] as never[] };
    expect(formatLoreIndex(index)).not.toContain("Collections:");
  });

  it("says so when the active collection is empty rather than looking like an empty project", () => {
    const index = { characters: [{ name: "Aria", summary: "", collections: ["小说A"] }] as never[] };
    expect(formatLoreIndex(index, ["小说B"])).toContain('No lore entities in the collection "小说B"');
  });
});

describe("search_text — 知识库这一侧", () => {
  /**
   * 在这一片之前，`.ai-writer/lore/` 对任何搜索都不可见（Rust 的 read_dir_recursive
   * 跳点目录），于是「哪一条条目提到了青铜钥匙」只能靠逐条 read_lore_entity 试——
   * 五十条条目就是最多五十轮，每轮重发整份工具 schema。
   */
  const LORE = "/proj/.ai-writer/lore";
  const entity = (
    name: string,
    id: string,
    mdFiles: string[],
    collections: string[] = [],
  ) => ({ name, dirPath: `${LORE}/characters/${id}`, mdFiles, images: [], facets: [], collections });

  const KEY = entity("云锦", "yunjin", ["index.md", "outfit.md"]);
  const OTHER = entity("陆沉", "luchen", ["index.md"]);
  const withLore = (args: Record<string, unknown>, over: Partial<ToolContext> = {}) =>
    callFull("search_text", args, { loreIndex: { characters: [KEY, OTHER] } as never, ...over })
      .then((r) => r.content);

  beforeEach(() => {
    fs.set(`${KEY.dirPath}/index.md`, "她收着一枚青铜钥匙。");
    fs.set(`${KEY.dirPath}/outfit.md`, "素色长衫。");
    fs.set(`${OTHER.dirPath}/index.md`, "无关。");
  });

  it("finds the entry that mentions a term, without opening entries one by one", async () => {
    const out = await withLore({ query: "青铜钥匙" });

    expect(out).toContain("Knowledge base — 1 matching line in 1 entry file");
    expect(out).toContain("云锦 · index.md");
    expect(out).toContain("> L1: 她收着一枚青铜钥匙。");
  });

  /**
   * The label is the whole point: `edit_lore_file` takes entity + file, so a
   * hit reported as a path would be a coordinate no write tool on that side
   * accepts — and the model would reach for propose_edit, which refuses
   * .ai-writer.
   */
  it("names the two arguments edit_lore_file actually takes", async () => {
    const out = await withLore({ query: "青铜钥匙" });

    expect(out).toContain("edit_lore_file's 'entity' and 'file' arguments");
    expect(out).not.toContain(`${LORE}/characters/yunjin/index.md`);
  });

  it("keeps the two sides in their own blocks, each with its own counts", async () => {
    fs.set(`${PROJECT}/writing/ch1.md`, "青铜钥匙躺在桌上。");

    const out = await withLore({ query: "青铜钥匙" });

    expect(out).toContain("1 matching line in 1 document");
    expect(out).toContain("Knowledge base — 1 matching line in 1 entry file");
    expect(out.indexOf("/proj/writing/ch1.md")).toBeLessThan(out.indexOf("云锦 · index.md"));
  });

  /**
   * A shared cap would let a common word in the manuscript spend the whole
   * allowance before the entry that *defines* it is ever reported.
   */
  it("does not let a flooded manuscript starve the knowledge base", async () => {
    for (let f = 0; f < 10; f++) {
      fs.set(`${PROJECT}/writing/ch${f}.md`, Array.from({ length: 8 }, () => "钥匙").join("\n"));
    }
    fs.set(`${KEY.dirPath}/index.md`, "她收着一枚钥匙。");

    const out = await withLore({ query: "钥匙" });

    expect(out).toContain("40 more matching lines in documents not shown");
    expect(out).toContain("云锦 · index.md");
  });

  /**
   * The context decision is per section: the manuscript here is past the
   * threshold and the knowledge base is not, so only one side loses it.
   */
  it("still gives the lore hit its context when the manuscript is drowning", async () => {
    for (let f = 0; f < 10; f++) {
      fs.set(`${PROJECT}/writing/ch${f}.md`, Array.from({ length: 8 }, () => "钥匙").join("\n"));
    }
    fs.set(`${KEY.dirPath}/index.md`, "上一行\n她收着一枚钥匙。\n下一行");

    const out = await withLore({ query: "钥匙" });

    expect(out).toContain("> L2: 她收着一枚钥匙。");
    expect(out).toContain("  L1: 上一行");
    expect(out).toContain("  L3: 下一行");
  });

  it("skips the gallery manifest, which is not prose", async () => {
    const g = entity("图鉴", "tujian", ["index.md", "images.md"]);
    fs.set(`${g.dirPath}/index.md`, "无关。");
    fs.set(`${g.dirPath}/images.md`, "## a.png\n青铜钥匙");

    const out = await callFull(
      "search_text", { query: "青铜钥匙" }, { loreIndex: { items: [g] } as never },
    ).then((r) => r.content);

    expect(out).toContain('No matches for "青铜钥匙"');
  });

  /**
   * A scan is automatic discovery, which is the one thing 取材范围 narrows —
   * so the fence holds, and the count of what it held back is reported rather
   * than hidden (an entry can still be read by name).
   */
  it("honours 取材范围 and says how many entries it did not search", async () => {
    const inScope = entity("云锦", "yunjin", ["index.md"], ["小说A"]);
    const out = await callFull(
      "search_text",
      { query: "青铜钥匙" },
      { loreIndex: { characters: [inScope, OTHER] } as never, loreScope: ["小说A"] },
    ).then((r) => r.content);

    expect(out).toContain("云锦 · index.md");
    expect(out).toContain('limited to the collection "小说A"');
    expect(out).toContain("1 further entry is filed elsewhere");
  });

  /**
   * A folder is a manuscript path, so narrowing to one is narrowing to that
   * subtree — not "narrow one side and quietly ignore it on the other". The
   * miss says so, because that is where the wrong conclusion gets drawn.
   */
  it("skips the knowledge base when 'folder' narrows the call, and says it did", async () => {
    fs.set(`${PROJECT}/卷一/ch1.md`, "无关。");

    const out = await withLore({ query: "青铜钥匙", folder: "卷一" });

    expect(out).toContain('No matches for "青铜钥匙"');
    expect(out).toContain("The knowledge base was not searched");
    expect(out).not.toContain("云锦");
  });
});

describe("search_text — 进度", () => {
  const LORE = "/proj/.ai-writer/lore";
  const entry = (id: string) => ({
    name: id,
    dirPath: `${LORE}/characters/${id}`,
    mdFiles: ["index.md"],
    images: [],
    facets: [],
    collections: [],
  });

  /** N documents plus M knowledge-base entries, all readable, none matching. */
  function seed(docs: number, entries: number) {
    for (let i = 0; i < docs; i++) fs.set(`${PROJECT}/ch${i}.md`, "无关。");
    const index = { characters: [] as ReturnType<typeof entry>[] };
    for (let i = 0; i < entries; i++) {
      const e = entry(`e${i}`);
      fs.set(`${e.dirPath}/index.md`, "无关。");
      index.characters.push(e);
    }
    return index;
  }

  it("一次很快的搜索一个字都不报", async () => {
    // The whole point of throttling on time rather than on a file count: the
    // search that finishes before the first period never repaints the row, so
    // nothing has to guess a "large project" threshold.
    seed(6, 2);
    const onProgress = vi.fn();
    await callFull("search_text", { query: "青铜钥匙" }, { onProgress });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("慢下来之后才报，分母含知识库那一侧", async () => {
    const index = seed(2, 2);
    const real = vi.mocked(readFile).getMockImplementation()!;
    vi.useFakeTimers();
    // Every read costs 100ms of wall clock; the period is 150ms.
    vi.mocked(readFile).mockImplementation(async (p: string) => {
      vi.advanceTimersByTime(100);
      return real(p);
    });
    try {
      const onProgress = vi.fn();
      await callFull("search_text", { query: "青铜钥匙" }, {
        loreIndex: index as never,
        onProgress,
      });
      // 4 files at 100ms against a 150ms period: reports land on #2 and #4.
      expect(onProgress.mock.calls.map(([p]) => p.ratio)).toEqual([0.5, 1]);
      expect(onProgress.mock.calls[0][0].label).toContain("2/4");
      expect(onProgress.mock.calls[1][0].label).toContain("4/4");
    } finally {
      vi.mocked(readFile).mockImplementation(real);
      vi.useRealTimers();
    }
  });

  it("读不出来的文件照样计入已扫，否则进度会停在那儿", async () => {
    // A permission error skips the scan, not the count — the wait for that file
    // is over either way, and a denominator the numerator can never reach is
    // worse than no progress at all.
    seed(4, 0);
    unreadable.add(`${PROJECT}/ch1.md`);
    const real = vi.mocked(readFile).getMockImplementation()!;
    vi.useFakeTimers();
    vi.mocked(readFile).mockImplementation(async (p: string) => {
      vi.advanceTimersByTime(200);
      return real(p);
    });
    try {
      const onProgress = vi.fn();
      await callFull("search_text", { query: "青铜钥匙" }, { onProgress });
      const last = onProgress.mock.calls[onProgress.mock.calls.length - 1];
      expect(last[0].ratio).toBe(1);
    } finally {
      vi.mocked(readFile).mockImplementation(real);
      vi.useRealTimers();
    }
  });
});

describe("read_lore_entity — 状态组标注", () => {
  const KAEL = "/proj/.ai-writer/lore/characters/kael";
  const index = {
    characters: [{
      name: "Kael",
      dirPath: KAEL,
      mdFiles: ["index.md", "outfit-armor.md", "outfit-casual.md", "backstory.md"],
      images: [],
      stateGroups: [{ id: "outfit", name: "装扮", description: "以实际穿着为准。" }],
      facets: [
        { file: "outfit-armor.md", title: "战甲", group: "outfit" },
        { file: "outfit-casual.md", title: "便装", group: "outfit" },
        { file: "backstory.md", title: "背景", group: null },
      ],
    }],
  } as never;

  beforeEach(() => {
    fs.set(KAEL + "/index.md", "A knight.");
    fs.set(KAEL + "/outfit-armor.md", "Silver plate.");
    fs.set(KAEL + "/outfit-casual.md", "Linen dress.");
    fs.set(KAEL + "/backstory.md", "Orphaned young.");
  });

  it("随组内成员返回组名与判断条件", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none");
    expect(content).toContain("=== outfit-armor.md === [state group: outfit · 装扮 · 以实际穿着为准。]");
    expect(content).toContain("=== outfit-casual.md === [state group: outfit · 装扮 · 以实际穿着为准。]");
    expect(content).toContain("=== backstory.md ===\n     1\tOrphaned young.");
    expect(content).not.toContain("=== index.md === [state group");
  });

  it("两套服装照旧都读得到——标注是提示，不是过滤", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none");
    expect(content).toContain("Silver plate.");
    expect(content).toContain("Linen dress.");
  });

  it("行号契约的那句话跟在结果末尾——规则在它生效的地方到达", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none");
    expect(content).toContain("line numbers count from the top of each FILE");
  });

  it("行号提示不点名 rewrite_lore_lines——除非本次运行真的持有它", async () => {
    // 八个 preset 带 read_lore_entity 却没有任何 lore 写工具（续写/设定改进/
    // facet/写手/扮演/orchestrator 档）：向它们宣传一个不可调用的工具，模型照做
    // 就是一轮 Unknown tool。持有与否由 registry 从 allowed 表传入。
    const bare = await readLoreEntity("c1", "Kael", index, "none");
    expect(bare.content).not.toContain("rewrite_lore_lines");
    const armed = await readLoreEntity("c1", "Kael", index, "none", undefined, undefined, true);
    expect(armed.content).toContain("what rewrite_lore_lines takes");
  });

  it("registry 把 allowed 表接进 ctx——工具在场时提示点名它", async () => {
    const res = await executeRegisteredTool(
      { id: "c1", name: "read_lore_entity", arguments: JSON.stringify({ entity: "Kael" }) },
      ["read_lore_entity", "rewrite_lore_lines"],
      { ...ctx, loreIndex: index },
    );
    expect(res.content).toContain("what rewrite_lore_lines takes");

    const without = await executeRegisteredTool(
      { id: "c2", name: "read_lore_entity", arguments: JSON.stringify({ entity: "Kael" }) },
      ["read_lore_entity"],
      { ...ctx, loreIndex: index },
    );
    expect(without.content).not.toContain("rewrite_lore_lines");
  });
});

describe("read_lore_entity — 大条目的分页（edit-loop-plan.md §14 L2）", () => {
  /**
   * 在这一片之前，读一条条目 = 读它的全部：一个八特征的人物每次随手一查都要付
   * 几万字符。上限之内维持整条返回（一轮拿到全部是省轮数的正形状）；超了才降级
   * 成 index.md + 文件表，靠 `file` 参数按名点读。
   */
  const BIG = "/proj/.ai-writer/lore/characters/big";
  const FAT = "线索。".repeat(4_000); // 12,000 chars — alone past the 10k cap
  const index = {
    characters: [{
      name: "Big",
      dirPath: BIG,
      mdFiles: ["index.md", "history.md", "outfit.md"],
      images: [],
      facets: [
        { file: "history.md", title: "过往", group: null },
        { file: "outfit.md", title: "常服", group: "outfit" },
      ],
    }],
  } as never;

  beforeEach(() => {
    fs.set(BIG + "/index.md", "# Big\n\n主角。");
    fs.set(BIG + "/history.md", FAT);
    fs.set(BIG + "/outfit.md", "素色长衫。");
  });

  it("超上限时给 index.md + 文件表，而不是全文", async () => {
    const { content } = await readLoreEntity("c1", "Big", index, "none");

    expect(content).toContain("     3\t主角。"); // index.md still arrives, numbered
    expect(content).toContain("too large to return whole");
    expect(content).toContain('- history.md: "过往", 1 lines, 12000 chars');
    expect(content).toContain('- outfit.md: "常服"');
    expect(content).not.toContain("线索。线索。"); // the fat body itself stays out
  });

  it("file 参数点读一个文件，按 read_file 的同一套分页", async () => {
    fs.set(BIG + "/history.md", Array.from({ length: 300 }, (_, i) => `第${i + 1}行线索。${"废".repeat(20)}`).join("\n"));

    const first = await readLoreEntity("c1", "Big", index, "none", "history.md");
    expect(first.content).toContain("=== history.md ===");
    expect(first.content).toContain("     1\t第1行线索。");
    expect(first.content).toMatch(/lines 1-(\d+) of 300 shown/);
    const next = Number(first.content.match(/pass start_line=(\d+) to continue/)![1]);

    const second = await readLoreEntity("c1", "Big", index, "none", "history.md", next);
    expect(second.content).toContain(`${String(next).padStart(6)}\t第${next}行线索。`);
  });

  // One pageLines implementation, so the long-line cursor is not a read_file
  // feature — a facet written as one enormous line pages the same way, with
  // the same literal. This is the property that made putting the cursor in
  // `start_line` worth it over a parameter on one tool.
  it("超长单行的续读游标在知识库这边同样成立", async () => {
    fs.set(BIG + "/history.md", "线".repeat(9000));

    const first = await readLoreEntity("c1", "Big", index, "none", "history.md");
    expect(first.content).toContain("cut mid-line");
    expect(first.content).toContain("pass start_line=1.0001");

    const second = await readLoreEntity("c1", "Big", index, "none", "history.md", 1.0001);
    expect(second.content).toContain("characters 4001-8000 of 9000");
  });

  it("file 拼错时报出这条条目真有的文件", async () => {
    const { content } = await readLoreEntity("c1", "Big", index, "none", "histroy.md");
    expect(content).toContain('"histroy.md" does not exist');
    expect(content).toContain("index.md, history.md, outfit.md");
  });

  it("images.md 拒读——图集另有自己的通道", async () => {
    const { content } = await readLoreEntity("c1", "Big", index, "none", "images.md");
    expect(content).toContain("read_lore_image");
  });

  it("小条目一个字都不降级——整条返回仍是常态", async () => {
    fs.set(BIG + "/history.md", "短短的过往。");
    const { content } = await readLoreEntity("c1", "Big", index, "none");
    expect(content).toContain("短短的过往。");
    expect(content).not.toContain("too large");
  });
});

describe("read_lore_entity — file 参数的路径包含", () => {
  /**
   * `file` 是模型控制的字符串，和写侧的 checkEntityFilename 走同一道门：任何能
   * 导航的东西（'/'、'\'、'..'）在拼路径之前就拒绝。没有这道门，`../` 能把读
   * 范围扩到整个项目根——包括 read_file/search_text 特意封死的 .ai-writer 内部。
   */
  const KAEL = "/proj/.ai-writer/lore/characters/kael";
  const index = {
    characters: [{
      name: "Kael",
      dirPath: KAEL,
      mdFiles: ["index.md", "backstory.md"],
      images: [],
      facets: [{ file: "backstory.md", title: "背景", group: null }],
    }],
  } as never;

  beforeEach(() => {
    fs.set(KAEL + "/index.md", "A knight.");
    fs.set(KAEL + "/backstory.md", "Orphaned young.");
    // A resolving filesystem would serve this key for the traversal below —
    // the gate must refuse before the path is ever built.
    fs.set(KAEL + "/../../../tasks/t1/task.md", "SECRET TASK NOTES");
  });

  it("拒绝 ../ 穿越，机密一个字不过界", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none", "../../../tasks/t1/task.md");
    expect(content).toContain("must be a plain .md filename");
    expect(content).not.toContain("SECRET TASK NOTES");
  });

  it("拒绝反斜杠形式的穿越", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none", "..\\..\\project.md");
    expect(content).toContain("must be a plain .md filename");
  });

  it("拒绝 ./images.md——图集拒读不吃前缀绕过", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none", "./images.md");
    expect(content).toContain("must be a plain .md filename");
  });

  it("Images.md 也按图集拒读——装机盘是大小写不敏感的", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none", "Images.md");
    expect(content).toContain("read_lore_image");
  });

  it("拒绝信息里列出这条条目真有的文件", async () => {
    const { content } = await readLoreEntity("c1", "Kael", index, "none", "../other.md");
    expect(content).toContain("index.md, backstory.md");
  });
});

/**
 * 图集清单末尾那句「谁能打开它们」。
 *
 * 它曾经只看 `multimodal`，于是两种情况同时说错：识图子代理开着时
 * `read_lore_image` 已经被 `routeTools` 摘掉，清单还在教模型调它；而主模型是
 * 纯文本、识图子代理开着时，清单说「本模型读不了图」——图其实读得到，只是要
 * 换一条路，于是那次运行再也没去要那张图。
 */
describe("read_lore_entity — 图集清单指的是真的走得通的那条路", () => {
  const NELL = "/proj/.ai-writer/lore/characters/nell";
  const index = {
    characters: [{
      name: "Nell",
      dirPath: NELL,
      mdFiles: ["index.md"],
      avatarPath: NELL + "/avatar.png",
      images: [{ file: "coat.png", desc: "红大衣", absPath: NELL + "/coat.png" }],
      facets: [],
    }],
  } as never;

  beforeEach(() => {
    fs.set(NELL + "/index.md", "A courier.");
  });

  it("本模型能看图且工具在场时，点名 read_lore_image", async () => {
    const { content } = await readLoreEntity("c1", "Nell", index, "here");
    expect(content).toContain("call read_lore_image");
    expect(content).toContain("- coat.png: 红大衣");
  });

  /**
   * 把整条 delegate 调用拼出来，是因为 `references` 要的是**全路径**，而下面
   * 那几行是光秃秃的文件名——清单本身给不出可用形式的那个参数。
   */
  it("识图子代理接手时，给出的是 delegate 那条路和它要的全路径", async () => {
    const { content } = await readLoreEntity("c1", "Nell", index, "delegate");
    expect(content).not.toContain("call read_lore_image");
    expect(content).toContain('delegate(kind: "vision"');
    expect(content).toContain(`["${NELL}/<filename>"]`);
  });

  it("谁都读不了时，不点名任何工具", async () => {
    const { content } = await readLoreEntity("c1", "Nell", index, "none");
    expect(content).toContain("nothing on this run can view a picture");
    expect(content).not.toContain("read_lore_image");
    expect(content).not.toContain("delegate(");
  });

  // 三档都要带上目录：作者要看图时，回复里嵌的那个链接必须解析得到。
  it("每一档都带着条目目录", async () => {
    for (const viewer of ["here", "delegate", "none"] as const) {
      const { content } = await readLoreEntity("c1", "Nell", index, viewer);
      expect(content).toContain(NELL);
    }
  });
});

/**
 * 判定本身住在 registry（`galleryViewer`），而它两条都查 `allowedTools`——
 * 这才是修复，不是保险：`WRITER_PRESET` 带 `read_lore_entity` 却不带
 * `read_lore_image`，多模态模型上以前照样被教着去调那个不存在的工具。
 */
describe("galleryViewer — 由本次运行真正持有的工具决定", () => {
  const NELL = "/proj/.ai-writer/lore/characters/nell";
  const index = {
    characters: [{
      name: "Nell", dirPath: NELL, mdFiles: ["index.md"],
      images: [{ file: "coat.png", desc: "红大衣", absPath: NELL + "/coat.png" }],
      facets: [],
    }],
  } as never;
  const read = (allowed: ToolId[], over: Partial<ToolContext>) => executeRegisteredTool(
    { id: "c1", name: "read_lore_entity", arguments: JSON.stringify({ entity: "Nell" }) },
    ["read_lore_entity", ...allowed],
    { ...ctx, loreIndex: index, ...over },
  );

  beforeEach(() => {
    fs.set(NELL + "/index.md", "A courier.");
  });

  it("多模态但工具不在场——不点名它", async () => {
    const res = await read([], { multimodal: true });
    expect(res.content).not.toContain("call read_lore_image");
  });

  it("多模态且工具在场——点名它", async () => {
    const res = await read(["read_lore_image"], { multimodal: true });
    expect(res.content).toContain("call read_lore_image");
  });

  /**
   * 纯文本主模型 + 识图子代理：正是那种「能力还在，只是换了条路」的运行，
   * 而旧写法在这里说的是「本模型读不了图」。
   */
  it("识图子代理接手时给 delegate，哪怕主模型是纯文本", async () => {
    const res = await read(["delegate"], { multimodal: false, visionDelegate: true });
    expect(res.content).toContain('delegate(kind: "vision"');
  });

  // 标志位在、工具不在（本轮没有 workspace，delegate 就没被追加）：别指路。
  it("delegate 不在工具集里时，标志位不算数", async () => {
    const res = await read([], { multimodal: false, visionDelegate: true });
    expect(res.content).toContain("nothing on this run can view a picture");
  });
});
