/**
 * `applyProposal`: one test per proposal kind, with the app handed in as
 * `ProposalApplyDeps` — which is the point of the module living in `lib/`
 * (docs/feature/code-structure-plan.md P5): the store only wires, and the
 * write half of every approval card is testable on its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const channel = vi.hoisted(() => ({ terminal: true }));
vi.mock("../../distribution", () => ({ terminalAvailable: () => channel.terminal, distributionAllows: () => true }));

const disk = new Map<string, string>();
const workspaceIo = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), backup: vi.fn() }));
vi.mock("../../context/workspaceInstructions", async (load) => ({
  ...await load<typeof import("../../context/workspaceInstructions")>(),
  readWorkspaceInstructionsFile: workspaceIo.read,
  writeWorkspaceInstructionsFile: workspaceIo.write,
}));
vi.mock("../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => {
    if (!disk.has(p)) throw new Error(`ENOENT ${p}`);
    return disk.get(p)!;
  }),
  writeFile: vi.fn(async (p: string, c: string) => void disk.set(p, c)),
}));
vi.mock("../backup", () => ({
  backupFile: vi.fn(async (_root: string, p: string) => `/p/.ai-writer/backups/${p.split("/").pop()}`),
  backupText: workspaceIo.backup,
}));

const materializeConversion = vi.fn(async () => "/p/doc.md");
vi.mock("../../import/materialize", () => ({ materializeConversion: (...a: unknown[]) => materializeConversion(...(a as [])) }));
const runCommand = vi.fn(async () => ({ report: "exit 0" }));
vi.mock("../../cli/run", () => ({ runCommand: (...a: unknown[]) => runCommand(...(a as [])) }));
const runIllustration = vi.fn(async () => ({ path: "/p/pic.png", markdown: "![](pic.png)", degraded: false }));
vi.mock("../../image/illustrate", () => ({ runIllustration: (...a: unknown[]) => runIllustration(...(a as [])) }));
vi.mock("../../pptx", () => ({ exportHtmlToPptx: vi.fn(async (_s: string, out: string) => ({ path: out, slides: 3, degraded: [] })) }));
vi.mock("../../docx", () => ({ exportMarkdownToDocx: vi.fn(async (_s: string, _f: unknown, out: string) => ({ path: out, blocks: 7, degraded: [] })) }));
const writeWorkbook = vi.fn(async () => {});
vi.mock("../../xlsx", () => ({ writeWorkbook: (...a: unknown[]) => writeWorkbook(...(a as [])) }));
const asrConn = { modelId: "qwen-asr", model: { id: "m-asr" } };
const transcribeFile = vi.fn(async () => ({
  transcript: { durationMs: 61_000, sentences: [{}, {}], speakers: false },
  billedSeconds: 61,
  cached: false,
}));
vi.mock("../../asr", () => ({
  resolveAsrConn: vi.fn(async () => asrConn),
  isAsrUnavailable: () => false,
  formatBytes: () => "1 MB",
  formatClock: () => "01:01",
  transcribeModelGroup: vi.fn(async () => ({ conn: asrConn, outcome: await transcribeFile() })),
  isAsrTimestampsEnabled: () => false,
  writeTranscript: vi.fn(async () => "/p/talk.md"),
  recordTranscriptionUsage: vi.fn(async () => {}),
  speakersMissing: () => false,
}));

const nativeApply = vi.fn(async () => "/p/.ai-writer/backups/old.pptx");
let pptxEnabled = true;
vi.mock("../../pptx/flag", () => ({ isPptxExportEnabled: () => pptxEnabled }));
vi.mock("../../pptx/native/approval", () => ({ applyNativePptx: (...a: unknown[]) => nativeApply(...(a as [])) }));

import { applyProposal, type ProposalApplyDeps } from "../proposalApply";
import type { Proposal } from "../registry";

const OPEN = "/p/ch1.md";
const CLOSED = "/p/ch2.md";

function makeDeps(open: string | null = OPEN) {
  const buffer = { content: "", isDirty: false, setContent: vi.fn(), saveNow: vi.fn(async () => {}), adoptSavedContent: vi.fn() };
  buffer.setContent.mockImplementation((c: string) => { buffer.content = c; });
  const entries = {
    createEntry: vi.fn(async () => "/p/new.md"),
    moveEntry: vi.fn(async () => {}),
    copyEntry: vi.fn(async () => "/p/ch1 (1).md"),
    deleteEntry: vi.fn(async () => "/p/.ai-writer/backups/ch2.md"),
  };
  const lore = { index: {}, refreshEntities: vi.fn(async () => {}), scanProject: vi.fn(async () => {}) };
  const deps: ProposalApplyDeps = {
    projectPath: () => "/p",
    activeFilePath: () => open,
    editor: () => buffer,
    entries: () => entries,
    refreshFileTree: vi.fn(async () => {}),
    aiSettings: () => ({ models: [], providers: [], subAgents: {} as never }),
    lore: () => lore,
  };
  return { deps, buffer, entries, lore };
}

const apply = (p: object, deps: ProposalApplyDeps) => applyProposal(p as Proposal, deps);

beforeEach(() => {
  disk.clear();
  vi.clearAllMocks();
  workspaceIo.read.mockReset().mockImplementation(async (project: string) => {
    const content = disk.get(`${project}/AGENTS.md`);
    return content === undefined ? null : { content, truncated: false };
  });
  workspaceIo.write.mockReset().mockImplementation(async (project: string, expected: string | null, content: string) => {
    const path = `${project}/AGENTS.md`;
    if ((disk.get(path) ?? null) !== expected) throw new Error("AGENTS.md changed");
    disk.set(path, content);
  });
  workspaceIo.backup.mockReset().mockResolvedValue("/p/.ai-writer/backups/AGENTS.md");
});

describe("applyProposal — manuscript writes", () => {
  it("edit on the open file goes through the editor buffer and is flushed", async () => {
    const { deps, buffer } = makeDeps();
    buffer.content = "甲乙丙";
    const out = await apply({ kind: "edit", path: OPEN, find: "乙", replace: "丁", occurrences: 1 }, deps);
    expect(buffer.content).toBe("甲丁丙");
    expect(buffer.saveNow).toHaveBeenCalled();
    expect(out.report).toContain("backups/ch1.md");
  });

  it("edit on a closed file is written to disk", async () => {
    const { deps, buffer } = makeDeps();
    disk.set(CLOSED, "甲乙丙");
    await apply({ kind: "edit", path: CLOSED, find: "乙", replace: "丁", occurrences: 1 }, deps);
    expect(disk.get(CLOSED)).toBe("甲丁丙");
    expect(buffer.setContent).not.toHaveBeenCalled();
  });

  it("rewrite replaces the whole file", async () => {
    const { deps } = makeDeps();
    disk.set(CLOSED, "old");
    await apply({ kind: "rewrite", path: CLOSED, content: "new" }, deps);
    expect(disk.get(CLOSED)).toBe("new");
  });

  it("refuses to rewrite workspace rules that changed while approval was pending", async () => {
    const path = "/p/AGENTS.md";
    const { deps } = makeDeps();
    disk.set(path, "new author edits");
    const proposal = { kind: "rewrite", path, original: "old rules", content: "proposed rules" };
    await expect(apply(proposal, deps)).rejects.toThrow("AGENTS.md changed");
    expect(disk.get(path)).toBe("new author edits");

    await apply({ ...proposal, original: "new author edits" }, deps);
    expect(disk.get(path)).toBe("proposed rules");
  });

  it("serializes concurrent workspace rewrites before checking the original text", async () => {
    const path = "/p/AGENTS.md";
    const { deps } = makeDeps();
    disk.set(path, "old rules");
    const first = { kind: "rewrite", path, original: "old rules", content: "first approved rewrite" };
    const second = { ...first, content: "second approved rewrite" };
    const writes = await Promise.allSettled([apply(first, deps), apply(second, deps)]);
    expect(writes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(disk.get(path)).toBe(first.content);
  });

  it("checks the editor again after backup and never reports a failed write as saved", async () => {
    const path = "/p/AGENTS.md";
    const { deps, buffer } = makeDeps(path);
    buffer.content = "old rules";
    disk.set(path, buffer.content);
    const proposal = { kind: "rewrite", path, original: buffer.content, content: "new rules" };
    workspaceIo.backup.mockImplementationOnce(async () => {
      buffer.content = "changed while backing up";
      buffer.isDirty = true;
      return "/backup";
    });
    await expect(apply(proposal, deps)).rejects.toThrow("changed in the editor");
    expect(workspaceIo.write).not.toHaveBeenCalled();

    buffer.content = proposal.original;
    buffer.isDirty = false;
    workspaceIo.write.mockRejectedValueOnce(new Error("disk write failed"));
    await expect(apply(proposal, deps)).rejects.toThrow("disk write failed");
    expect(buffer.adoptSavedContent).not.toHaveBeenCalled();
    expect(disk.get(path)).toBe(proposal.original);
  });

  it("append adds after whatever the file holds now", async () => {
    const { deps, buffer } = makeDeps();
    buffer.content = "一\n";
    await apply({ kind: "append", path: OPEN, content: "二\n" }, deps);
    expect(buffer.content).toBe("一\n二\n");
  });

  it("insert splices lines against the recorded line count", async () => {
    const { deps } = makeDeps();
    disk.set(CLOSED, "a\nb");
    await apply({ kind: "insert", path: CLOSED, lineCount: 2, insertions: [{ line: 2, text: "x" }] }, deps);
    expect(disk.get(CLOSED)).toBe("a\nx\nb");
  });
});

describe("applyProposal — file operations", () => {
  it("create splits the path into folder + name", async () => {
    const { deps, entries } = makeDeps();
    const out = await apply({ kind: "create", path: "/p/notes/a.md", content: "hi" }, deps);
    expect(entries.createEntry).toHaveBeenCalledWith("/p/notes", "a.md", "file", "hi");
    expect(out.report).toBeNull();
  });

  it("move", async () => {
    const { deps, entries } = makeDeps();
    await apply({ kind: "move", path: CLOSED, newPath: "/p/b.md" }, deps);
    expect(entries.moveEntry).toHaveBeenCalledWith(CLOSED, "/p/b.md");
  });

  it("copy reports where the copy actually landed", async () => {
    const { deps } = makeDeps();
    const out = await apply({ kind: "copy", path: OPEN, destDir: "/p", isDir: false }, deps);
    expect(out.resultPath).toBe("/p/ch1 (1).md");
  });

  it("delete always takes a backup", async () => {
    const { deps, entries } = makeDeps();
    const out = await apply({ kind: "delete", path: CLOSED }, deps);
    expect(entries.deleteEntry).toHaveBeenCalledWith(CLOSED, false, { backup: true });
    expect(out.report).toContain("backups");
  });

  it("convert materializes the cached conversion and refreshes the tree", async () => {
    const { deps } = makeDeps();
    const out = await apply({ kind: "convert", sourcePath: "/p/doc.docx", cacheDir: "/c", chars: 10, pictures: 0, scanned: false }, deps);
    expect(materializeConversion).toHaveBeenCalledWith("/p/doc.docx", "/c");
    expect(deps.refreshFileTree).toHaveBeenCalled();
    expect(out.resultPath).toBe("/p/doc.md");
  });

  it("loreStep applies nothing — the tool that raised it writes on yes", async () => {
    const { deps, entries } = makeDeps();
    expect(await apply({ kind: "loreStep" }, deps)).toEqual({ report: null });
    expect(entries.createEntry).not.toHaveBeenCalled();
  });
});

describe("applyProposal — kinds whose approval is the work", () => {
  it("command runs in the project with the proposal's cwd", async () => {
    const { deps } = makeDeps();
    const out = await apply({ kind: "command", command: "ls", path: "/p/sub", timeoutMs: 1000 }, deps);
    expect(runCommand).toHaveBeenCalledWith(expect.objectContaining({ projectPath: "/p", command: "ls", cwd: "/p/sub" }));
    expect(out.report).toBe("exit 0");
  });

  it("does not upload or bill if the approved transport has changed", async () => {
    const { deps } = makeDeps();
    await expect(apply({
      kind: "transcribe", sourcePath: "/p/talk.mp3", bytes: 1, diarization: false, sync: true,
    }, deps)).rejects.toThrow();
    const asr = await import("../../asr");
    expect(transcribeFile).not.toHaveBeenCalled();
    expect(asr.recordTranscriptionUsage).not.toHaveBeenCalled();
    expect(asr.writeTranscript).not.toHaveBeenCalled();
  });

  it("transcribe resolves the ASR connection from the handed-in settings", async () => {
    const { deps } = makeDeps();
    const out = await apply({ kind: "transcribe", sourcePath: "/p/talk.mp3", bytes: 1, diarization: false }, deps);
    const asr = await import("../../asr");
    expect(transcribeFile).toHaveBeenCalledTimes(1);
    expect(asr.recordTranscriptionUsage).toHaveBeenCalledExactlyOnceWith("/p", asrConn.model,
      expect.objectContaining({ billedSeconds: 61 }));
    expect(asr.writeTranscript).toHaveBeenCalledTimes(1);
    expect(out.resultPath).toBe("/p/talk.md");
    expect(out.report).toContain("Billed 61 seconds");
  });

  it("illustrate into a document refreshes the file tree", async () => {
    const { deps } = makeDeps();
    const out = await apply({ kind: "illustrate", dest: { kind: "document", path: OPEN } }, deps);
    expect(runIllustration).toHaveBeenCalled();
    expect(deps.refreshFileTree).toHaveBeenCalled();
    expect(out.imagePath).toBe("/p/pic.png");
  });

  it("reports text-only fallback for this request without declaring permanent model incapability", async () => {
    const { deps } = makeDeps();
    runIllustration.mockResolvedValueOnce({ path: "/p/pic.png", markdown: "", degraded: true });
    const out = await apply({ kind: "illustrate", dest: { kind: "document", path: OPEN } }, deps);
    expect(out.report).toContain("this request was regenerated from text without its input images");
    expect(out.report).toContain("does not establish");
    expect(out.report).not.toContain("this model cannot edit");
  });

  it("illustrate into the knowledge base rescans when the index has lost the folder", async () => {
    const { deps, lore } = makeDeps();
    await apply({ kind: "illustrate", dest: { kind: "lore", entityDir: "/p/.ai-writer/lore/x" } }, deps);
    expect(lore.scanProject).toHaveBeenCalledWith("/p", expect.any(Function));
  });

  it("does not submit after the original workspace was reopened during ASR resolution", async () => {
    const asr = await import("../../asr");
    const { deps } = makeDeps();
    let session = 1;
    deps.inProject = () => session === 1;
    vi.mocked(asr.resolveAsrConn).mockImplementationOnce(async () => {
      session = 3;
      return asrConn as never;
    });
    await expect(apply({ kind: "transcribe", sourcePath: "/p/talk.mp3" }, deps)).rejects.toThrow("workspace");
    expect(transcribeFile).not.toHaveBeenCalled();
  });

  it("aborts before illustration while the module is loading", async () => {
    const { deps } = makeDeps();
    const c = new AbortController();
    const result = applyProposal({ kind: "illustrate" } as Proposal, deps, c.signal);
    c.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(runIllustration).not.toHaveBeenCalled();
  });

  it("accounts a finished ASR request to its original project and skips stale refresh", async () => {
    const { deps } = makeDeps();
    const asr = await import("../../asr");
    let path = "/p";
    deps.projectPath = () => path;
    vi.mocked(asr.transcribeModelGroup).mockImplementationOnce(async (request) => {
      expect(request.projectPath).toBe("/p");
      path = "/other";
      return { conn: asrConn, outcome: await transcribeFile() } as never;
    });
    await apply({ kind: "transcribe", sourcePath: "/p/talk.mp3" }, deps);
    expect(asr.recordTranscriptionUsage).toHaveBeenCalledWith("/p", asrConn.model, expect.anything());
    expect(deps.refreshFileTree).not.toHaveBeenCalled();
  });

  it("does not refresh another session after a paid picture lands", async () => {
    const { deps, lore } = makeDeps();
    let active = true;
    deps.inProject = () => active;
    runIllustration.mockImplementationOnce(async () => {
      active = false;
      return { path: "/p/pic.png", markdown: "", degraded: false };
    });
    const result = await apply({ kind: "illustrate", dest: { kind: "lore", entityDir: "/p/x" } }, deps);
    expect(result.imagePath).toBe("/p/pic.png");
    expect(lore.scanProject).not.toHaveBeenCalled();
  });

  it("keeps both paid receipts even if the view fails to refresh", async () => {
    const { deps, lore } = makeDeps();
    lore.scanProject.mockRejectedValueOnce(new Error("stale listing"));
    vi.mocked(deps.refreshFileTree).mockRejectedValueOnce(new Error("stale tree"));
    const image = await apply({ kind: "illustrate", dest: { kind: "lore", entityDir: "/p/x" } }, deps);
    const audio = await apply({ kind: "transcribe", sourcePath: "/p/talk.mp3" }, deps);
    expect(image.report).toContain("Do not repeat");
    expect(audio.report).toContain("Do not repeat");
    expect(runIllustration).toHaveBeenCalledTimes(1);
    expect(transcribeFile).toHaveBeenCalledTimes(1);
  });

  it("pptx", async () => {
    const { deps } = makeDeps();
    const out = await apply({ kind: "pptx", sourcePath: "/p/deck.html", path: "/p/deck.pptx", lint: [] }, deps);
    expect(out.report).toContain("Exported 3 slide(s)");
  });

  it("docx keeps an export summary for the turn", async () => {
    const { deps } = makeDeps();
    const out = await apply({
      kind: "docx", sourcePath: OPEN, path: "/p/ch1.docx", format: {}, originLabel: "手稿",
      originKind: "default", missingFonts: [],
    }, deps);
    expect(out.exportSummary).toMatchObject({ path: "/p/ch1.docx", blocks: 7 });
  });

  it("xlsx", async () => {
    const { deps } = makeDeps();
    const out = await apply({
      kind: "xlsx", path: "/p/t.xlsx", sheets: [], skipped: [],
      summaries: [{ name: "S", rows: 2, cols: 2, numbers: 1, dates: 0, formulas: 0 }],
    }, deps);
    expect(writeWorkbook).toHaveBeenCalled();
    expect(out.resultPath).toBe("/p/t.xlsx");
  });
});


describe("native PPTX apply integration", () => {
  const proposal = { kind: "pptx", format: "native", sourcePath: "/p/deck.slides.json", path: "/p/deck.pptx", slides: 2,
    native: { theme: "paper", fonts: { latin: "Arial", cjk: "Microsoft YaHei" } } };
  it("writes the prepared artifact and reports fonts, risks and backup", async () => {
    pptxEnabled = true;
    const { deps, buffer } = makeDeps(proposal.sourcePath);
    const result = await apply(proposal, deps);
    expect(buffer.saveNow).toHaveBeenCalled();
    expect(nativeApply).toHaveBeenCalledWith("/p", proposal.sourcePath, proposal.path, proposal.native, undefined);
    expect(deps.refreshFileTree).toHaveBeenCalled();
    expect(result.report).toContain("fonts are not embedded");
    expect(result.report).toContain("backups/old.pptx");
    expect(result.resultPath).toBe(proposal.path);
  });
  it("Beta disabled while the card waited prevents writing", async () => {
    pptxEnabled = false;
    await expect(apply(proposal, makeDeps().deps)).rejects.toThrow("disabled");
    expect(nativeApply).not.toHaveBeenCalled(); pptxEnabled = true;
  });
  it("failed editor save cannot export stale on-disk content", async () => {
    const { deps, buffer } = makeDeps(proposal.sourcePath);
    buffer.saveNow.mockRejectedValueOnce(new Error("save failed"));
    await expect(apply(proposal, deps)).rejects.toThrow("save failed");
    expect(nativeApply).not.toHaveBeenCalled();
  });
});

it("store refuses a previously approved command before calling its runner", async () => {
  channel.terminal = false;
  runCommand.mockClear();
  try {
    const { deps } = makeDeps();
    await expect(apply({ kind: "command", command: "ls", path: "/p", timeoutMs: 1000 }, deps)).rejects.toThrow();
    expect(runCommand).not.toHaveBeenCalled();
  } finally { channel.terminal = true; }
});
