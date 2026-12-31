import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const dirs = new Set<string>();
const backups: string[] = [];

vi.mock("../../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => {
    const v = files.get(p);
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }),
  writeFile: vi.fn(async (p: string, c: string) => {
    files.set(p, c);
  }),
  appendFile: vi.fn(async (p: string, c: string) => {
    files.set(p, (files.get(p) ?? "") + c);
  }),
  makeDir: vi.fn(async (p: string) => {
    const parts = p.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.add(`/${parts.slice(0, i).join("/")}`);
  }),
  fileExists: vi.fn(async (p: string) => files.has(p) || dirs.has(p)),
  statPath: vi.fn(async (p: string) => files.has(p) ? { isDir: false } : null),
  removeFile: vi.fn(async (p: string) => {
    files.delete(p);
  }),
  removeDir: vi.fn(async (p: string) => {
    const prefix = `${p}/`;
    for (const k of [...files.keys()]) {
      if (k.startsWith(prefix)) files.delete(k);
    }
    for (const d of [...dirs]) {
      if (d === p || d.startsWith(prefix)) dirs.delete(d);
    }
  }),
  replaceFile: vi.fn(async (from: string, to: string) => {
    if (files.has(from)) {
      files.set(to, files.get(from)!);
      files.delete(from);
    }
  }),
  renamePath: vi.fn(async (from: string, to: string) => {
    if (files.has(from)) {
      files.set(to, files.get(from)!);
      files.delete(from);
    }
  }),
  readDir: vi.fn(async (p: string) => {
    const kids = new Map<string, boolean>();
    const prefix = `${p}/`;
    for (const d of dirs) {
      if (d.startsWith(prefix)) {
        const name = d.slice(prefix.length).split("/")[0];
        if (name) kids.set(name, true);
      }
    }
    for (const f of files.keys()) {
      if (f.startsWith(prefix)) {
        const rest = f.slice(prefix.length);
        const seg = rest.split("/")[0];
        if (!seg) continue;
        kids.set(seg, kids.get(seg) || rest.includes("/"));
      }
    }
    return [...kids.entries()].map(([name, isDirectory]) => ({
      name,
      path: `${p}/${name}`,
      isDirectory,
    }));
  }),
}));

vi.mock("../../../agent/backup", () => ({
  backupText: vi.fn(async (_proj: string, p: string) => {
    backups.push(p);
  }),
  backupFile: vi.fn(async (_proj: string, p: string) => {
    backups.push(p);
  }),
  hashText: vi.fn((s: string) => `h:${s.length}`),
}));

const recapMock = vi.fn();
vi.mock("../../recap", () => ({
  runSceneRecap: (...args: unknown[]) => recapMock(...args),
}));

import type { ConnOptions } from "../../../ai/conn";
import { addAreaEntry, createArea, listAreas, loadAreaMeta, saveAreaMeta, scanArea, areaEntities } from "../../area";
import { addRecord, loadMemoryDoc, saveMemoryDoc } from "../../memory";
import { reviseStoryMemory } from "../memory";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryCastMember,
  type StoryFile,
  type StoryScene,
  type StoryTurn,
  type TimelineFile,
} from "../model";
import {
  commitStorySettlement,
  discardStoryScene,
  previewStorySettlement,
  rewindStoryScene,
} from "../settlement";
import {
  actorSessionPath,
  castMemoryPath,
  sceneSummaryPath,
  sceneTranscriptPath,
  storyAreasRoot,
} from "../store";
import { renderStoryTranscript } from "../transcript";

const PROJECT = "/proj";
const STORY_ID = "st-001";

const CAST_A: StoryCastMember = {
  id: "sc-a",
  control: "agent",
  name: "沈砚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "守钟人",
  createdAt: 100,
  updatedAt: 100,
};

const CAST_B: StoryCastMember = {
  id: "sc-b",
  control: "agent",
  name: "林微",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "调查员",
  createdAt: 100,
  updatedAt: 100,
};

const CAST_C: StoryCastMember = {
  id: "sc-c",
  control: "agent",
  name: "老周",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "船夫（本场未开口）",
  createdAt: 100,
  updatedAt: 100,
};

function baseStory(): StoryFile {
  return {
    meta: {
      id: STORY_ID,
      title: "雾港暗潮",
      createdAt: 100,
      updatedAt: 100,
      cursorNodeId: "tn-1",
      activeSceneId: "sn-1",
      sharedKnowledge: emptySharedKnowledge(),
    },
    cast: [CAST_A, CAST_B, CAST_C],
  };
}

function makeScene(id: string, nodeId: string, title: string, status: StoryScene["status"], castIds: string[]): StoryScene {
  return {
    id,
    title,
    timelineNodeId: nodeId,
    premise: "",
    goal: "",
    status,
    castIds,
    interaction: defaultSceneInteraction(),
    createdAt: 100,
    updatedAt: 100,
  };
}

const FAKE_CONN = {} as ConnOptions;

beforeEach(() => {
  files.clear();
  dirs.clear();
  backups.length = 0;
  recapMock.mockReset();
});

describe("story scene settlement, discard & rewind", () => {
  it("auto-skips 0-turn cast, preserves open pacts & future records, sinks to isolated story area, and marks shared downstream stale", async () => {
    const sn1 = makeScene("sn-1", "tn-1", "雾港码头的密谈", "active", ["sc-a", "sc-b", "sc-c"]);
    const sn2 = makeScene("sn-2", "tn-2", "钟楼对质", "settled", ["sc-a", "sc-c"]);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "第一夜", summary: "", status: "active" },
        { id: "tn-2", label: "次日黎明", summary: "", status: "settled" },
      ],
      scenes: [sn1, sn2],
    };
    const story = baseStory();

    const turns: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 100, text: "钥匙在旧井里。" },
      { index: 2, kind: "dialogue", actorId: "sc-b", actorName: "林微", controlledBy: "agent", visibility: { only: ["sc-b"] }, at: 101, text: "只有我自己记下了暗号。" },
    ];
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", turns));

    // Seed sc-a memory with: (1) open pact in sn-1, (2) event in sn-1 (sinkable), (3) event in future sn-2 (must stay untouched!).
    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "pact", title: "子夜汇合", body: "带铜钥匙", subject: "林微", turn: 1, scene: 1, storySceneId: "sn-1" }, 100).doc;
    docA = addRecord(docA, { kind: "event", title: "捡到铜钥匙", body: "旧井边发现", subject: null, turn: 1, scene: 1, storySceneId: "sn-1" }, 100).doc;
    docA = addRecord(docA, { kind: "event", title: "次日钟声", body: "未来节点事件", subject: null, turn: 1, scene: 2, storySceneId: "sn-2" }, 100).doc;
    docA = addRecord(docA, { kind: "event", title: "后来修订", body: "原文", subject: null, turn: 1, scene: 1, storySceneId: "sn-1" }, 100).doc;
    docA = reviseStoryMemory(docA, "m4", { sceneId: "sn-2", turn: 1, body: "未来修订" }, timeline, 101)!.doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    recapMock
      .mockResolvedValueOnce({ title: "交付铜钥匙线索", body: "我在码头告诉林微钥匙在旧井里。", keys: ["铜钥匙", "旧井"] })
      .mockResolvedValueOnce({ title: "暗记暗号", body: "我独自记下了暗号和旧井线索。", keys: ["暗号"] });

    const preview = await previewStorySettlement({
      projectPath: PROJECT,
      story,
      timeline,
      scene: sn1,
      loreIndex: {},
      getConnForMember: async () => FAKE_CONN,
    });

    expect(preview.drafts.map((d) => [d.castId, d.skipped, d.skipReason])).toEqual([
      ["sc-a", false, null],
      ["sc-b", false, null],
      ["sc-c", true, "no-turns"],
    ]);
    // sc-a preview input must NOT include sc-b's private turn or future sn-2 memory!
    const callA = recapMock.mock.calls[0][0] as { transcriptText: string; memory: { storySceneId?: string | null }[] };
    expect(callA.transcriptText).not.toContain("只有我自己记下了暗号");
    expect(callA.memory.some((r) => r.storySceneId === "sn-2")).toBe(false);
    expect(JSON.stringify(callA.memory)).not.toContain("未来修订");

    // Atomic validation check: blank title throws before mutating anything.
    await expect(
      commitStorySettlement({
        projectPath: PROJECT,
        story,
        timeline,
        scene: sn1,
        drafts: [{ ...preview.drafts[0], title: "" }, ...preview.drafts.slice(1)],
        summaryText: preview.summaryDraft,
      }),
    ).rejects.toThrow(/Incomplete recap draft/);

    const res = await commitStorySettlement({
      projectPath: PROJECT,
      story,
      timeline,
      scene: sn1,
      drafts: preview.drafts,
      summaryText: preview.summaryDraft,
      now: 200,
    });

    // Backed up memory files & wrote scene summary.
    expect(backups).toContain(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(files.get(sceneSummaryPath(PROJECT, STORY_ID, "sn-1"))).toContain("交付铜钥匙线索");

    // Area created inside story-isolated root with sunken sn-1 event + first-person recap.
    const areas = await listAreas(PROJECT, storyAreasRoot(PROJECT, STORY_ID));
    expect(areas.length).toBe(2);
    const areaA = res.story.cast.find((c) => c.id === "sc-a")?.areaId;
    expect(areaA).toBeTruthy();
    const areaIdx = await scanArea(PROJECT, areaA!, storyAreasRoot(PROJECT, STORY_ID));
    const entries = areaEntities(areaIdx);
    expect(entries.map((e) => e.name)).toEqual(["捡到铜钥匙", "交付铜钥匙线索"]);

    // sc-a memory kept open pact AND untouched future sn-2 record, while sinking sn-1 event.
    const afterA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(afterA.records.map((r) => r.title)).toEqual(["子夜汇合", "次日钟声", "后来修订"]);
    expect(afterA.records.find((r) => r.id === "m4")?.body).toBe("未来修订");

    // Downstream sn-2 flagged staleUpstream without being mutated.
    expect(res.affectedDownstreamIds).toEqual(["sn-2"]);
    expect(res.timeline.scenes.find((s) => s.id === "sn-2")?.staleUpstream).toBe(true);
    expect(res.timeline.scenes.find((s) => s.id === "sn-1")?.status).toBe("settled");
  });

  it("rewinds before turn K and discards scenes cleanly without harming earlier scenes", async () => {
    const sn0 = makeScene("sn-0", "tn-0", "序幕", "settled", ["sc-a"]);
    const sn1 = makeScene("sn-1", "tn-1", "对峙", "active", ["sc-a"]);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-0", label: "序幕", summary: "", status: "settled" },
        { id: "tn-1", label: "今晚", summary: "", status: "active" },
      ],
      scenes: [sn0, sn1],
    };
    const story = baseStory();
    const turns: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 100, text: "第一句" },
      { index: 2, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 101, text: "将被撤回的一句" },
    ];
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", turns));
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-1", "sc-a"), "{}");

    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "pact", title: "早期约定", body: "序幕承诺", subject: null, turn: 1, scene: 1, storySceneId: "sn-0" }, 90).doc;
    docA = {
      ...docA,
      records: docA.records.map((r) => ({ ...r, status: "done" as const, resolvedInSceneId: "sn-1" })),
    };
    docA = addRecord(docA, { kind: "event", title: "第1轮记住的事", body: "保留", subject: null, turn: 1, scene: 1, storySceneId: "sn-1" }, 100).doc;
    docA = addRecord(docA, { kind: "event", title: "第2轮记住的事", body: "随第2轮清除", subject: null, turn: 2, scene: 1, storySceneId: "sn-1" }, 101).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    const kept = await rewindStoryScene({
      projectPath: PROJECT,
      story,
      scene: sn1,
      beforeTurnIndex: 2,
    });
    expect(kept.map((t) => t.index)).toEqual([1]);
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-1", "sc-a"))).toBe(false);

    const afterRewind = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(afterRewind.records.map((r) => r.title)).toEqual(["早期约定", "第1轮记住的事"]);
    expect(afterRewind.records[0].status).toBe("open");

    const nextTimeline = await discardStoryScene({ projectPath: PROJECT, story, timeline, scene: sn1 });
    expect(nextTimeline.scenes.find((s) => s.id === "sn-1")?.status).toBe("discarded");
    const afterDiscard = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(afterDiscard.records.map((r) => r.title)).toEqual(["早期约定"]);
  });

  it("rolls back memory/summary/areas on late settlement write failure and ignores turn: 0 author records on rewind", async () => {
    const sn1 = makeScene("sn-1", "tn-1", "密谈", "active", ["sc-a"]);
    const timeline: TimelineFile = {
      nodes: [{ id: "tn-1", label: "今夜", summary: "", status: "active" }],
      scenes: [sn1],
    };
    const story = baseStory();
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 100, text: "钥匙归你。" },
    ]));

    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "note", title: "作者静态便签", body: "永远保留", subject: null, turn: 0, scene: 1, storySceneId: "sn-1" }, 90).doc;
    docA = addRecord(docA, { kind: "event", title: "本场经历", body: "会沉降", subject: "林微", keys: ["铜铃"], turn: 1, scene: 1, storySceneId: "sn-1" }, 100).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    // Simulate rewind with beforeTurnIndex = 0: author's turn: 0 note MUST survive while turn >= 1 drops.
    await rewindStoryScene({ projectPath: PROJECT, story, scene: sn1, beforeTurnIndex: 0 });
    const afterZeroRewind = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(afterZeroRewind.records.map((r) => r.title)).toEqual(["作者静态便签"]);

    // Restore sinking event so settlement actually writes memory/area/summary before failing on timeline.json.
    docA = addRecord(afterZeroRewind, { kind: "event", title: "本场经历", body: "会沉降", subject: "林微", keys: ["铜铃"], turn: 1, scene: 1, storySceneId: "sn-1" }, 110).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);
    const beforeMem = files.get(castMemoryPath(PROJECT, STORY_ID, "sc-a"));

    // Inject failure when saving timeline.json during commit -> rollback must restore memory, areas & remove summary!
    const fsMod = await import("../../../fs/fileio");
    const origWrite = vi.mocked(fsMod.writeFile).getMockImplementation()!;
    try {
      vi.mocked(fsMod.writeFile).mockImplementation(async (p, c) => {
        if (p.includes("timeline.json")) throw new Error("disk full on timeline");
        return origWrite(p, c);
      });

      await expect(commitStorySettlement({
        projectPath: PROJECT,
        story,
        timeline,
        scene: sn1,
        drafts: [{
          castId: "sc-a",
          actorName: "沈砚",
          spokenTurns: 1,
          skipped: false,
          skipReason: null,
          title: "密谈总结",
          body: "我记下了。",
          keys: ["钥匙"],
          sinkableCount: 1,
        }],
        summaryText: "# 密谈\n测试",
        now: 300,
      })).rejects.toThrow(/disk full/);
    } finally {
      vi.mocked(fsMod.writeFile).mockImplementation(origWrite);
    }

    expect(files.get(castMemoryPath(PROJECT, STORY_ID, "sc-a"))).toBe(beforeMem);
    expect(files.has(sceneSummaryPath(PROJECT, STORY_ID, "sn-1"))).toBe(false);
    expect(await listAreas(PROJECT, storyAreasRoot(PROJECT, STORY_ID))).toEqual([]);
  });

  it("rolls back pre-existing area entries and lastScene, protects same-node parallel records, and rejects rewind on settled/discarded scenes", async () => {
    const areasRoot = storyAreasRoot(PROJECT, STORY_ID);
    const existingArea = await createArea(PROJECT, "沈砚的旧事", 50, 0.1, areasRoot);
    await saveAreaMeta(PROJECT, { ...existingArea, boundTo: "sc-a", lastScene: 1 }, areasRoot);
    await addAreaEntry(
      PROJECT,
      existingArea.id,
      { title: "旧日记忆", body: "原本就在的条目", keys: [], scene: 1, storySceneId: "sn-0" },
      50,
      areasRoot,
    );

    const sn0 = makeScene("sn-0", "tn-0", "序章", "settled", ["sc-a"]);
    const sn1a = makeScene("sn-1a", "tn-1", "东岸支线", "active", ["sc-a"]);
    const sn1b = makeScene("sn-1b", "tn-1", "西岸平行线", "settled", ["sc-a"]);
    const snVoid = makeScene("sn-void", "tn-1", "废案", "discarded", ["sc-a"]);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-0", label: "序", summary: "", status: "settled" },
        { id: "tn-1", label: "今夜", summary: "", status: "active" },
      ],
      scenes: [sn0, sn1a, sn1b, snVoid],
    };
    const story: StoryFile = {
      ...baseStory(),
      cast: [{ ...CAST_A, areaId: existingArea.id }],
    };

    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "event", title: "平行场景事件", body: "不应随 sn-1a 沉降", subject: null, turn: 1, scene: 2, storySceneId: "sn-1b" }, 100).doc;
    docA = addRecord(docA, { kind: "pact", title: "在平行场履约", body: "resolvedIn sn-1b", subject: null, turn: 1, scene: 1, storySceneId: "sn-1a" }, 100).doc;
    docA = {
      ...docA,
      records: docA.records.map((r) =>
        r.title === "在平行场履约" ? { ...r, status: "done" as const, resolvedInSceneId: "sn-1b" } : r,
      ),
    };
    docA = addRecord(docA, { kind: "event", title: "东岸本场事件", body: "应沉降", subject: null, turn: 1, scene: 2, storySceneId: "sn-1a" }, 100).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    // 1) Pre-existing areaId rollback test when timeline write fails.
    const fsMod = await import("../../../fs/fileio");
    const origWrite = vi.mocked(fsMod.writeFile).getMockImplementation()!;
    try {
      vi.mocked(fsMod.writeFile).mockImplementation(async (p, c) => {
        if (p.includes("timeline.json")) throw new Error("disk full after area entries");
        return origWrite(p, c);
      });
      await expect(commitStorySettlement({
        projectPath: PROJECT,
        story,
        timeline,
        scene: sn1a,
        drafts: [{
          castId: "sc-a",
          actorName: "沈砚",
          spokenTurns: 1,
          skipped: false,
          skipReason: null,
          title: "东岸总结",
          body: "东岸细节。",
          keys: [],
          sinkableCount: 1,
        }],
        summaryText: "# 东岸\n总结",
        now: 300,
      })).rejects.toThrow(/disk full/);
    } finally {
      vi.mocked(fsMod.writeFile).mockImplementation(origWrite);
    }

    const entriesAfterRollback = areaEntities(await scanArea(PROJECT, existingArea.id, areasRoot));
    expect(entriesAfterRollback.map((e) => e.name)).toEqual(["旧日记忆"]);
    expect((await loadAreaMeta(PROJECT, existingArea.id, false, areasRoot)).lastScene).toBe(1);

    // 2) Retry without injected failure: verify same-node parallel records stay untouched in memory.md!
    const committed = await commitStorySettlement({
      projectPath: PROJECT,
      story,
      timeline,
      scene: sn1a,
      drafts: [{
        castId: "sc-a",
        actorName: "沈砚",
        spokenTurns: 1,
        skipped: false,
        skipReason: null,
        title: "东岸总结",
        body: "东岸细节。",
        keys: [],
        sinkableCount: 1,
      }],
      summaryText: "# 东岸\n总结",
      now: 400,
    });

    const memAfterCommit = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(memAfterCommit.records.map((r) => r.title)).toEqual(["在平行场履约", "平行场景事件"]);

    // 3) rewindStoryScene rejects both settled and discarded scenes.
    const settledSn1a = committed.timeline.scenes.find((s) => s.id === "sn-1a")!;
    await expect(rewindStoryScene({ projectPath: PROJECT, story, scene: settledSn1a, beforeTurnIndex: 1 })).rejects.toThrow(/Cannot rewind settled/);
    await expect(rewindStoryScene({ projectPath: PROJECT, story, scene: snVoid, beforeTurnIndex: 1 })).rejects.toThrow(/Cannot rewind discarded/);
  });

  it("stamps resolvedInSceneId on sunk entries, keeps unsettled earlier and discarded-resolved records in memory, and clears downstream sessions on rewind/discard", async () => {
    const areasRoot = storyAreasRoot(PROJECT, STORY_ID);
    const areaA = await createArea(PROJECT, "沈砚的旧事", 10, 0.4, areasRoot);
    await saveAreaMeta(PROJECT, { ...areaA, boundTo: "sc-a", lastScene: 0 }, areasRoot);
    const story: StoryFile = { ...baseStory(), cast: [{ ...CAST_A, areaId: areaA.id }] };

    const sn1 = makeScene("sn-1", "tn-1", "节点一（未结算）", "active", ["sc-a"]);
    const sn2 = makeScene("sn-2", "tn-2", "节点二（先结算）", "active", ["sc-a"]);
    const sn3 = makeScene("sn-3", "tn-3", "节点三（履约）", "active", ["sc-a"]);
    const snVoid = makeScene("sn-void", "tn-2", "废案", "discarded", ["sc-a"]);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "T1", summary: "", status: "active" },
        { id: "tn-2", label: "T2", summary: "", status: "active" },
        { id: "tn-3", label: "T3", summary: "", status: "active" },
      ],
      scenes: [sn1, sn2, sn3, snVoid],
    };

    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "event", title: "T1 未结算事件", body: "不能被 T2 提前沉降", subject: null, turn: 1, scene: 1, storySceneId: "sn-1" }, 10).doc;
    docA = addRecord(docA, { kind: "pact", title: "废案误标记已决", body: "应在 discard 时回开而非沉降", subject: null, turn: 1, scene: 1, storySceneId: "sn-1" }, 20).doc;
    docA = addRecord(docA, { kind: "pact", title: "跨节点约定", body: "T1 约定在 T3 履约", subject: null, turn: 1, scene: 1, storySceneId: "sn-1" }, 30).doc;
    docA = {
      ...docA,
      records: docA.records.map((r) => {
        if (r.title === "废案误标记已决") return { ...r, status: "done" as const, resolvedInSceneId: "sn-void" };
        if (r.title === "跨节点约定") return { ...r, status: "done" as const, resolvedInSceneId: "sn-3" };
        return r;
      }),
    };
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    // 1) Settle sn-2 first while sn-1 is still active: T1's unsettled event and discarded-resolved pact MUST stay in memory.
    const resSn2 = await commitStorySettlement({
      projectPath: PROJECT,
      story,
      timeline,
      scene: sn2,
      drafts: [{
        castId: "sc-a", actorName: "沈砚", spokenTurns: 1, skipped: false, skipReason: null,
        title: "T2 小结", body: "第二夜。", keys: [], sinkableCount: 0,
      }],
      summaryText: "# T2\n第二夜。",
      now: 100,
    });
    const memAfterSn2 = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(memAfterSn2.records.map((r) => r.title)).toEqual(["废案误标记已决", "跨节点约定", "T1 未结算事件"]);

    // 2) Once sn-1 is settled, settling sn-3 sinks "跨节点约定" and stamps storySceneId: "sn-3" (NOT "sn-1") so T3 resolution never leaks back to T2!
    const timelineSn1Settled: TimelineFile = {
      ...resSn2.timeline,
      scenes: resSn2.timeline.scenes.map((s) => (s.id === "sn-1" ? { ...s, status: "settled" as const } : s)),
    };
    await commitStorySettlement({
      projectPath: PROJECT,
      story: resSn2.story,
      timeline: timelineSn1Settled,
      scene: sn3,
      drafts: [{
        castId: "sc-a", actorName: "沈砚", spokenTurns: 1, skipped: false, skipReason: null,
        title: "T3 履约总结", body: "第三夜履约。", keys: [], sinkableCount: 1,
      }],
      summaryText: "# T3\n第三夜。",
      now: 200,
    });
    const entIdx = areaEntities(await scanArea(PROJECT, areaA.id, areasRoot));
    const resolvedEntry = entIdx.find((e) => e.name === "跨节点约定");
    expect(resolvedEntry).toBeDefined();
    expect(files.get(`${resolvedEntry!.dirPath}/index.md`)).toContain('storySceneId: "sn-3"');

    // 3) Rewind and discard on sn-1 also invalidate cached sessions on downstream sn-2 / sn-3.
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 10, text: "试探。" },
    ]));
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-a"), "{}");
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-3", "sc-a"), "{}");
    await rewindStoryScene({ projectPath: PROJECT, story, scene: sn1, beforeTurnIndex: 1, timeline });
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-a"))).toBe(false);
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-3", "sc-a"))).toBe(false);

    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-a"), "{}");
    await discardStoryScene({ projectPath: PROJECT, story, timeline, scene: sn1 });
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-a"))).toBe(false);
  });

  it("protects settled upstream records from sinking while a same-node peer scene is unsettled, and clears downstream sessions on commit", async () => {
    const areasRoot = storyAreasRoot(PROJECT, STORY_ID);
    const areaA = await createArea(PROJECT, "沈砚的旧事", 10, 0.5, areasRoot);
    await saveAreaMeta(PROJECT, { ...areaA, boundTo: "sc-a", lastScene: 0 }, areasRoot);
    const story: StoryFile = { ...baseStory(), cast: [{ ...CAST_A, areaId: areaA.id }] };

    const sn1 = makeScene("sn-1", "tn-1", "一", "settled", ["sc-a"]);
    const sn2a = makeScene("sn-2a", "tn-2", "平行A（未结）", "active", ["sc-a"]);
    const sn2b = makeScene("sn-2b", "tn-2", "平行B（先结）", "active", ["sc-a"]);
    const sn3 = makeScene("sn-3", "tn-3", "下游", "active", ["sc-a"]);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "T1", summary: "", status: "settled" },
        { id: "tn-2", label: "T2", summary: "", status: "active" },
        { id: "tn-3", label: "T3", summary: "", status: "active" },
      ],
      scenes: [sn1, sn2a, sn2b, sn3],
    };
    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, {
      kind: "event", title: "T1 已结算共享前提", body: "平行场景 T2a 尚在演化，不能被 T2b 沉走", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-3", "sc-a"), "{}");

    await commitStorySettlement({
      projectPath: PROJECT,
      story,
      timeline,
      scene: sn2b,
      drafts: [{
        castId: "sc-a", actorName: "沈砚", spokenTurns: 1, skipped: false, skipReason: null,
        title: "T2b 小结", body: "平行B。", keys: [], sinkableCount: 0,
      }],
      summaryText: "# T2b",
      now: 300,
    });
    const remaining = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    expect(remaining.records.map((r) => r.title)).toContain("T1 已结算共享前提");
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-3", "sc-a"))).toBe(false);

    // Reject discarding settled or already-discarded scenes.
    const snVoidPeer = makeScene("sn-void", "tn-2", "废场", "discarded", ["sc-a"]);
    await expect(
      discardStoryScene({ projectPath: PROJECT, story, timeline, scene: sn1 }),
    ).rejects.toThrow("Cannot discard settled scene sn-1");
    await expect(
      discardStoryScene({ projectPath: PROJECT, story, timeline, scene: snVoidPeer }),
    ).rejects.toThrow("Cannot discard discarded scene sn-void");
  });
});
