import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// `transcribeFile` 的 filetrans 那条腿，只看检查点（坑 121）：提交是付费的一步，
// 提交之后任何原因中断，重跑都要接着轮询**同一个**任务，而不是再上传、再付一次钱。

const fsState = vi.hoisted(() => ({ files: new Map<string, string | Uint8Array>() }));

vi.mock("../../fs/fileio", () => {
  const { files } = fsState;
  const under = (p: string) => [...files.keys()].filter((k) => k === p || k.startsWith(`${p}/`));
  return {
    fileExists: async (p: string) => under(p).length > 0,
    makeDir: async () => {},
    // Direct children only; a key with a deeper path makes its first segment a directory.
    readDir: async (dir: string) => {
      const kids = new Map<string, boolean>();
      for (const k of files.keys()) {
        if (!k.startsWith(`${dir}/`)) continue;
        const rest = k.slice(dir.length + 1);
        const name = rest.split("/")[0];
        kids.set(name, (kids.get(name) ?? false) || rest.includes("/"));
      }
      return [...kids].map(([name, isDirectory]) => ({ name, path: `${dir}/${name}`, isDirectory }));
    },
    readFile: async (p: string) => {
      const v = files.get(p);
      if (typeof v !== "string") throw new Error(`no text file ${p}`);
      return v;
    },
    readBinaryFile: async (p: string) => files.get(p) as Uint8Array,
    readFileRange: async () => new Uint8Array(),
    readFileHead: async (p: string) => ({ size: (files.get(p) as Uint8Array).byteLength, head: files.get(p) }),
    removeDir: async (p: string) => { for (const k of under(p)) files.delete(k); },
    removeFile: async (p: string) => { files.delete(p); },
    renamePath: async (from: string, to: string) => {
      for (const k of under(from)) {
        const v = files.get(k)!;
        files.delete(k);
        files.set(to + k.slice(from.length), v);
      }
    },
    toBase64: (b: Uint8Array) => Buffer.from(b).toString("base64"),
    writeFile: async (p: string, c: string) => { files.set(p, c); },
  };
});
vi.mock("../../import", () => ({ uniqueImportPath: async (dir: string, name: string) => `${dir}/${name}` }));

const RESULT = readFileSync(fileURLToPath(new URL("./fixtures/qwen3-asr-flash-filetrans.json", import.meta.url)), "utf8");
const net = vi.hoisted(() => ({
  submits: 0, submittedTo: [] as string[],
  submitPlan: [] as ("ok" | "blocked" | "lost")[],
  polls: [] as string[], pollPlan: [] as ("ok" | "401" | "404" | "503" | "failed")[],
  usage: vi.fn(async () => {}),
}));

vi.mock("../../ai/usageRow", async (orig) => ({
  ...await orig<typeof import("../../ai/usageRow")>(), recordUsage: net.usage,
}));

vi.mock("../client", async (orig) => {
  const actual = await orig<typeof import("../client")>();
  return {
    ...actual,
    getUploadPolicy: async () => ({}),
    uploadTemp: async () => "oss://tmp/a.wav",
    submitTranscription: async (conn: AsrConn) => {
      net.submittedTo.push(conn.modelId);
      const step = net.submitPlan.shift();
      if (step === "blocked") throw new actual.AsrHttpError("Transcription submit error", 400, '{"code":"blocked"}');
      if (step === "lost") throw new Error("Connection reset");
      return `task-${++net.submits}`;
    },
    pollTask: async (_c: unknown, taskId: string) => {
      net.polls.push(taskId);
      const step = net.pollPlan.shift() ?? "ok";
      if (step === "401") throw new actual.AsrHttpError("Transcription task error", 401, "{}");
      if (step === "404") throw new actual.AsrHttpError("Transcription task error", 404, "{}");
      if (step === "503") throw new actual.AsrHttpError("Transcription task error", 503, "{}");
      if (step === "failed") throw new actual.AsrTaskFailedError("blocked", "Refused before transcription", 2);
      return { transcriptionUrl: "https://res", billedSeconds: 5 };
    },
    fetchResultJson: async () => RESULT,
  };
});

import { transcribeFile, transcribeModelGroup } from "../run";
import type { ResolvedAsr } from "../conn";
import { cacheRootFor } from "../cache";
import type { AsrConn } from "../client";

const conn: AsrConn = {
  baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKey: "k",
  modelId: "qwen3-asr-flash-filetrans",
};
const req = { projectPath: "/p", sourcePath: "/p/a.wav", conn, options: { diarization: false } };
const pendingFiles = () => [...fsState.files.keys()].filter((k) => k.endsWith(".pending.json"));

afterEach(() => {
  fsState.files.clear();
  net.submits = 0;
  net.submittedTo.length = 0;
  net.submitPlan.length = 0;
  net.usage.mockClear();
  net.polls.length = 0;
  net.pollPlan.length = 0;
});

describe("transcribeFile × filetrans checkpoint", () => {
  it("a rerun after a failed poll resumes the paid task instead of submitting again", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.pollPlan.push("401");
    await expect(transcribeFile(req)).rejects.toMatchObject({ status: 401 });
    expect(net.submits).toBe(1);
    expect(pendingFiles()).toHaveLength(1);

    const out = await transcribeFile(req);
    expect(net.submits).toBe(1);
    expect(net.polls).toEqual(["task-1", "task-1"]);
    expect(out.cached).toBe(false);
    expect(out.requestId).toBe(`asr:${createHash("sha256").update(JSON.stringify([req.conn.baseUrl, req.conn.modelId, "task-1"])).digest("hex")}`);
    // Settled: the checkpoint is gone, the cache holds the result.
    expect(pendingFiles()).toHaveLength(0);
  });

  it("a checkpoint whose task the platform no longer has is dropped, and one fresh task runs", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.pollPlan.push("401");
    await transcribeFile(req).catch(() => {});
    net.pollPlan.push("404");
    await transcribeFile(req);
    expect(net.submits).toBe(2);
    expect(net.polls).toEqual(["task-1", "task-1", "task-2"]);
    expect(pendingFiles()).toHaveLength(0);
  });
});

describe("transcribeFile × stale checkpoints", () => {
  it("the sweep removes a checkpoint past the platform's keep window, and leaves a live one", async () => {
    // A project the sweep hasn't visited yet (it runs once per project).
    const root = cacheRootFor("/q");
    const day = 24 * 60 * 60 * 1000;
    fsState.files.set("/q/a.wav", new Uint8Array([1, 2, 3, 4]));
    fsState.files.set(`${root}/old.pending.json`, JSON.stringify({ taskId: "t-old", model: "m", submittedAt: Date.now() - 2 * day }));
    fsState.files.set(`${root}/junk.pending.json`, "not json");
    fsState.files.set(`${root}/live.pending.json`, JSON.stringify({ taskId: "t-live", model: "m", submittedAt: Date.now() - 1000 }));
    await transcribeFile({ ...req, projectPath: "/q", sourcePath: "/q/a.wav" });
    expect(pendingFiles().sort()).toEqual([`${root}/live.pending.json`]);
  });
});

describe("speakersMissing", () => {
  const t = (speakers: boolean, n = 1) => ({ sentences: Array.from({ length: n }, () => ({ text: "x" })), speakers }) as never;
  it("is true only when separation was asked for and no sentence carries a speaker", async () => {
    const { speakersMissing } = await import("../run");
    expect(speakersMissing(true, t(false))).toBe(true);
    expect(speakersMissing(true, t(true))).toBe(false);
    expect(speakersMissing(false, t(false))).toBe(false);
    // Nothing recognised at all (silence) is not a missing speaker column.
    expect(speakersMissing(true, t(false, 0))).toBe(false);
  });
});

describe("transcription model groups", () => {
  const candidate = (id: string): ResolvedAsr => {
    const provider = {
      id: "p", name: "ASR", baseUrl: conn.baseUrl, apiStandard: "openai_compat" as const, createdAt: 1,
    };
    const model = {
      id, providerId: provider.id, modelId: id, name: id, type: "asr" as const, enabled: true,
      priceIn: 0, priceCachedIn: 0, priceOut: 0,
    };
    return { ...conn, provider, providerId: provider.id, model, modelId: id, format: "dashscope-filetrans" };
  };
  const first = candidate("asr-first");
  const second = candidate("asr-second");
  const request = {
    ...req,
    conn: { ...first, modelGroup: { id: "g", name: "ASR", memberIds: [first.model.id, second.model.id], candidates: [first, second] } },
  };

  it("switches after a structured rejection and returns the responding model", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.submitPlan.push("blocked");
    const onAttempt = vi.fn();
    const { conn: used } = await transcribeModelGroup({ ...request, onAttempt });
    expect(net.submittedTo).toEqual(["asr-first", "asr-second"]);
    expect(used.model.id).toBe("asr-second");
    expect(onAttempt.mock.calls.map(([event]) => event.state)).toEqual(["trying", "failed", "trying", "completed"]);
  });

  it("does not switch when a submit reply is lost", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.submitPlan.push("lost");
    await expect(transcribeModelGroup(request)).rejects.toThrow("Connection reset");
    expect(net.submittedTo).toEqual(["asr-first"]);
  });

  it("resumes an accepted backup from its checkpoint without resubmitting an earlier model", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.submitPlan.push("blocked");
    net.pollPlan.push("503");
    await expect(transcribeModelGroup(request)).rejects.toMatchObject({ status: 503 });
    expect(net.submittedTo).toEqual(["asr-first", "asr-second"]);
    expect(pendingFiles()).toHaveLength(1);
    const { conn: used } = await transcribeModelGroup(request);
    expect(used.model.id).toBe("asr-second");
    expect(net.submittedTo).toEqual(["asr-first", "asr-second"]);
    expect(net.polls).toEqual(["task-1", "task-1"]);
    expect(pendingFiles()).toHaveLength(0);
  });

  it("replaces a resumed task that the provider conclusively reports as gone", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.pollPlan.push("503");
    await expect(transcribeModelGroup(request)).rejects.toMatchObject({ status: 503 });
    expect(pendingFiles()).toHaveLength(1);

    net.pollPlan.push("404");
    const { conn: used } = await transcribeModelGroup(request);
    expect(used.model.id).toBe("asr-first");
    expect(net.submittedTo).toEqual(["asr-first", "asr-first"]);
    expect(net.polls).toEqual(["task-1", "task-1", "task-2"]);
    expect(pendingFiles()).toHaveLength(0);
  });

  it("keeps a replacement task recoverable after an inconclusive poll", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.pollPlan.push("503");
    await expect(transcribeModelGroup(request)).rejects.toMatchObject({ status: 503 });

    net.pollPlan.push("404", "503");
    await expect(transcribeModelGroup(request)).rejects.toMatchObject({ status: 503 });
    expect(net.submittedTo).toEqual(["asr-first", "asr-first"]);
    expect(pendingFiles()).toHaveLength(1);

    const { conn: used } = await transcribeModelGroup(request);
    expect(used.model.id).toBe("asr-first");
    expect(net.submittedTo).toEqual(["asr-first", "asr-first"]);
    expect(net.polls).toEqual(["task-1", "task-1", "task-2", "task-2"]);
    expect(pendingFiles()).toHaveLength(0);
  });

  it("records reported seconds against the failed model before switching after a terminal status", async () => {
    fsState.files.set("/p/a.wav", new Uint8Array([1, 2, 3, 4]));
    net.pollPlan.push("failed");
    const { conn: used } = await transcribeModelGroup(request);
    expect(net.usage).toHaveBeenCalledWith("/p", expect.objectContaining({
      model: expect.objectContaining({ id: "asr-first" }), outputUnits: 2,
      usageEvidence: { outcome: "failed", source: "reported", fields: {} },
    }));
    expect(used.model.id).toBe("asr-second");
    expect(pendingFiles()).toHaveLength(0);
  });
});
