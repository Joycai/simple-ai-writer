import { describe, expect, it, vi } from "vitest";
import { ownsProject, revealProjectResult } from "../projectSession";
import { transcribeApproved } from "../../lib/asr/approved";
import { transcriptionApproval } from "../treeTranscription";
import type { ResolvedAsr, TranscribeOutcome } from "../../lib/asr";

const a = { projectPath: "/a", projectSession: 1 };
const b = { projectPath: "/b", projectSession: 2 };
const reopened = { projectPath: "/a", projectSession: 3 };
const closed = { projectPath: null, projectSession: 2 };

describe("deferred file results", () => {
  it.each([b, reopened, closed])("rejects a stale destination before refresh and after it resolves %o", async next => {
    let session: typeof a | typeof closed = a;
    const setActiveFilePath = vi.fn();
    let resume!: () => void;
    const refreshFileTree = vi.fn(() => new Promise<void>(resolve => { resume = resolve; }));
    const get = () => ({ ...session, setActiveFilePath, refreshFileTree });
    const pending = revealProjectResult(a, get, "/a/out.md");
    session = next;
    expect(ownsProject(a, get())).toBe(false);
    expect(await revealProjectResult(a, get, "/a/late.md")).toBe(false);
    expect(refreshFileTree).toHaveBeenCalledTimes(1);
    resume();
    expect(await pending).toBe(false);
    expect(setActiveFilePath).not.toHaveBeenCalled();
  });

  it("activates only after refreshing the same project", async () => {
    const get = () => ({ ...a, refreshFileTree, setActiveFilePath });
    const refreshFileTree = vi.fn(async () => {});
    const setActiveFilePath = vi.fn();
    expect(await revealProjectResult(a, get, "/a/import.md")).toBe(true);
    expect(refreshFileTree).toHaveBeenCalledBefore(setActiveFilePath);
    expect(setActiveFilePath).toHaveBeenCalledWith("/a/import.md");
  });
});

describe("file tree transcription", () => {
  it("cannot submit a cancelled or stale confirmation", () => {
    const cancelled = transcriptionApproval(a, () => a);
    cancelled.cancel();
    expect(cancelled.claim()).toBe(false);
    expect(transcriptionApproval(a, () => reopened).claim()).toBe(false);
  });

  it("settles the original project once when a paid request completes after a switch", async () => {
    let active = a;
    const ask = transcriptionApproval(a, () => active);
    const conn = { model: { id: "asr" }, modelId: "asr" } as ResolvedAsr;
    const outcome = { transcript: { durationMs: 1000 } } as TranscribeOutcome;
    let finish!: () => void;
    const paid = new Promise<void>(resolve => { finish = resolve; });
    const asr = {
      transcribeModelGroup: vi.fn(async () => { await paid; return { conn, outcome }; }),
      recordTranscriptionUsage: vi.fn(async () => 1),
      writeTranscript: vi.fn(async () => "/a/out.md"),
    };
    const submit = () => ask.claim() && transcribeApproved(asr, {
      projectPath: a.projectPath, sourcePath: "/a/source.wav", conn, options: { diarization: false },
    }, { timestamps: false, speakers: false });
    expect(asr.transcribeModelGroup).not.toHaveBeenCalled();
    const pending = submit();
    expect(submit()).toBe(false);
    active = b;
    finish();
    const result = await pending;
    expect(asr.transcribeModelGroup).toHaveBeenCalledTimes(1);
    expect(asr.recordTranscriptionUsage).toHaveBeenCalledExactlyOnceWith("/a", conn.model, outcome);
    expect(asr.writeTranscript).toHaveBeenCalledExactlyOnceWith("/a/source.wav", outcome.transcript,
      { modelId: "asr", timestamps: false, speakers: false });
    expect(result).toMatchObject({ cost: 1, target: "/a/out.md" });
  });
});
