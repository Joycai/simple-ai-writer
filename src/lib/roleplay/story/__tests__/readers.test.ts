import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const dirs = new Set<string>();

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
  removeFile: vi.fn(async (p: string) => {
    files.delete(p);
  }),
  renamePath: vi.fn(),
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

import { readFile } from "../../../fs/fileio";
import { addAreaEntry, createArea } from "../../area";
import { readConversationTool, searchConversationTool } from "../../conversationTools";
import { addRecord, loadMemoryDoc, saveMemoryDoc } from "../../memory";
import {
  listScenesTool,
  readSceneMemoryTool,
  readSceneSummaryTool,
  readSceneTool,
  searchScenesTool,
} from "../../sceneTools";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryCastMember,
  type StoryFile,
  type StoryScene,
  type StoryTurn,
  type TimelineFile,
} from "../model";
import { storyConversationReader, storySceneReader } from "../readers";
import {
  castMemoryPath,
  sceneSummaryPath,
  sceneTranscriptPath,
  storyAreasRoot,
} from "../store";
import { renderStoryTranscript } from "../transcript";

const PROJECT = "/proj";
const STORY_ID = "st-read";

const CAST_A: StoryCastMember = {
  id: "sc-a",
  control: "agent",
  name: "沈砚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "",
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
  personaInstruction: "",
  createdAt: 100,
  updatedAt: 100,
};

function mkScene(id: string, nodeId: string, title: string, status: StoryScene["status"], castIds: string[], createdAt: number): StoryScene {
  return {
    id,
    title,
    timelineNodeId: nodeId,
    premise: `${title}前提`,
    goal: "",
    status,
    castIds,
    interaction: defaultSceneInteraction(),
    createdAt,
    updatedAt: createdAt,
  };
}

beforeEach(() => {
  files.clear();
  dirs.clear();
});

describe("story readers & sceneTools integration (zero new tool schemas)", () => {
  it("maps memory coordinates through late entry, private lines and parallel scenes", async () => {
    const timeline: TimelineFile = {
      nodes: ["1", "2"].map((id) => ({ id, label: id, summary: "", status: "active" })),
      scenes: [
        mkScene("sn-a", "1", "sn-a", "active", ["sc-b"], 1),
        mkScene("sn-b", "1", "sn-b", "active", ["sc-a"], 2),
        mkScene("sn-c", "2", "sn-c", "active", ["sc-a"], 3),
        mkScene("sn-d", "2", "sn-d", "active", ["sc-a"], 4),
      ],
    };
    const line: StoryTurn = {
      index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author",
      visibility: "public", at: 100, text: "开场",
    };
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-a"), renderStoryTranscript(STORY_ID, "sn-a", [
      line,
      { ...line, index: 2, kind: "system", systemEvent: { type: "enter", actorId: "sc-a" }, text: "入场" },
      { ...line, index: 3, visibility: { only: ["sc-b"] }, text: "私密" },
      { ...line, index: 4, text: "第四轮" },
    ]));
    for (const id of ["sn-b", "sn-c", "sn-d"]) {
      files.set(sceneTranscriptPath(PROJECT, STORY_ID, id), renderStoryTranscript(STORY_ID, id, [line]));
    }
    const conversation = storyConversationReader(PROJECT, STORY_ID, "sn-c", "sc-a", timeline, new Map());
    const first = addRecord({ next: 1, records: [] }, {
      kind: "note", title: "笔记", subject: null, body: "", storySceneId: "sn-a", turn: 4, scene: 1,
    }, 1).record;
    const mapped = await conversation.memoryReferences([
      first, { ...first, turn: 3 }, { ...first, turn: 1 },
      ...["sn-b", "sn-c", "sn-d"].map((storySceneId) => ({ ...first, storySceneId, turn: 1 })),
    ]);
    expect(mapped.map((r) => [r.scene, r.turn])).toEqual([[1, 2], [1, 0], [1, 0], [2, 1], [3, 1], [0, 0]]);
    expect((await conversation.read(mapped[0].scene)).turns[mapped[0].turn - 1].text).toBe("第四轮");
    expect(first.turn).toBe(4);
  });

  it("reads each transcript once per conversation tool call and observes changes on the next call", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `sn-${i + 1}`);
    const timeline: TimelineFile = {
      nodes: ids.map((id) => ({ id, label: id, summary: "", status: "active" })),
      scenes: ids.map((id) => mkScene(id, id, id, "active", ["sc-a"], Number(id.slice(3)))),
    };
    const seed = (id: string, text: string) => files.set(sceneTranscriptPath(PROJECT, STORY_ID, id),
      renderStoryTranscript(STORY_ID, id, [{
        index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author",
        visibility: "public", at: 100, text,
      }]));
    ids.forEach((id) => seed(id, "开场"));
    const conversation = storyConversationReader(PROJECT, STORY_ID, "sn-10", "sc-a", timeline, new Map());
    vi.mocked(readFile).mockClear();
    const search = await searchConversationTool("q", { query: "新台词" }, { conversation });
    expect(search.content).toContain("searched 10 turns");
    expect(readFile).toHaveBeenCalledTimes(10);
    seed("sn-10", "新台词");
    const read = await readConversationTool("r", {}, { conversation });
    expect(read.content).toContain("新台词");
    expect(readFile).toHaveBeenCalledTimes(20);
  });

  it("lists timeline-ordered non-discarded scenes, exposes subjective-memory framing, and searches transcripts + areas", async () => {
    const areaA = await createArea(PROJECT, "沈砚的旧事", 100, 0.1, storyAreasRoot(PROJECT, STORY_ID));
    await addAreaEntry(
      PROJECT,
      areaA.id,
      { title: "码头旧恨", body: "我以为是林微偷走了铜铃。", keys: ["铜铃", "偷窃"], scene: 1, storySceneId: "sn-1" },
      100,
      storyAreasRoot(PROJECT, STORY_ID),
    );

    const story: StoryFile = {
      meta: {
        id: STORY_ID,
        title: "雾港",
        createdAt: 100,
        updatedAt: 100,
        cursorNodeId: "tn-2",
        activeSceneId: "sn-2",
        sharedKnowledge: emptySharedKnowledge(),
      },
      cast: [{ ...CAST_A, areaId: areaA.id }, CAST_B],
    };

    const sn1 = mkScene("sn-1", "tn-1", "初夜暗号", "settled", ["sc-a", "sc-b"], 100);
    const snVoid = mkScene("sn-void", "tn-1", "废案试验", "discarded", ["sc-a"], 101);
    const sn2 = mkScene("sn-2", "tn-2", "钟楼对质", "active", ["sc-a"], 102);

    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "第一夜", summary: "", status: "settled" },
        { id: "tn-2", label: "次日", summary: "", status: "active" },
      ],
      scenes: [sn1, snVoid, sn2],
    };

    const t1: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 100, text: "铜铃不在我这里。" },
      { index: 2, kind: "dialogue", actorId: "sc-b", actorName: "林微", controlledBy: "agent", visibility: { only: ["sc-b"] }, at: 101, text: "其实是我藏起来的。" },
    ];
    const tVoid: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 102, text: "作废台词绝不能出现在检索里。" },
    ];
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", t1));
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-void"), renderStoryTranscript(STORY_ID, "sn-void", tVoid));
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-1"), "# 初夜暗号\n沈砚质疑铜铃去向。");

    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "pact", title: "子夜对表", body: "钟楼顶见", subject: "林微", turn: 1, scene: 1, storySceneId: "sn-1" }, 100).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    const reader = storySceneReader(PROJECT, STORY_ID, () => story, () => timeline);
    const listOut = await listScenesTool("c1", { scenes: reader });
    expect(listOut.content).toContain("sn-1");
    expect(listOut.content).toContain("sn-2");
    expect(listOut.content).not.toContain("sn-void");
    expect(listOut.content).toContain("角色主观记忆 · 仅为其以为之事");

    const readOut = await readSceneTool("c2", { scene: "sn-1" }, { scenes: reader });
    expect(readOut.content).toContain("铜铃不在我这里");
    expect(readOut.content).toContain("私密→林微");

    const sumOut = await readSceneSummaryTool("c3", { scene: "sn-1" }, { scenes: reader });
    expect(sumOut.content).toContain("沈砚质疑铜铃去向");

    const memOut = await readSceneMemoryTool("c4", { scene: "sc-a" }, { scenes: reader });
    expect(memOut.content).toContain("子夜对表");
    expect(memOut.content).toContain("码头旧恨");
    expect(memOut.content).toContain("这是它以为的事");

    const searchOut = await searchScenesTool("c5", { query: "铜铃" }, { scenes: reader });
    expect(searchOut.content).toContain("逐字命中");
    expect(searchOut.content).toContain("索引命中");

    const searchVoid = await searchScenesTool("c6", { query: "作废台词" }, { scenes: reader });
    expect(searchVoid.content).toContain("没有任何一处匹配");

    // ConversationReader isolation: sc-a only sees sn-1 (without sc-b's private turn) and never sn-void.
    const convA = storyConversationReader(
      PROJECT,
      STORY_ID,
      "sn-2",
      "sc-a",
      timeline,
      new Map(story.cast.map((m) => [m.id, m] as const)),
    );
    const scenesMeta = await convA.scenes();
    expect(scenesMeta).toEqual({ current: 2, past: [1] });
    const pastSlice = await convA.read(1);
    expect(pastSlice.turns.map((t) => t.text)).toEqual(["铜铃不在我这里。"]);
  });

  it("densely re-indexes conversation turns when private turns sit in the middle and orders area() newest-first with aliases", async () => {
    const areaB = await createArea(PROJECT, "林微旧事", 100, 0.2, storyAreasRoot(PROJECT, STORY_ID));
    await addAreaEntry(
      PROJECT,
      areaB.id,
      { title: "旧事一", body: "早年细节", keys: ["旧钥匙"], summary: "很早的事", scene: 1, storySceneId: "sn-1" },
      10,
      storyAreasRoot(PROJECT, STORY_ID),
    );
    await addAreaEntry(
      PROJECT,
      areaB.id,
      { title: "新事二", body: "昨晚细节", keys: ["铜钥匙"], summary: "昨晚的事", scene: 2, storySceneId: "sn-1" },
      20,
      storyAreasRoot(PROJECT, STORY_ID),
    );
    await addAreaEntry(
      PROJECT,
      areaB.id,
      { title: "废案旧事", body: "应被隐藏", keys: ["作废"], summary: "应被隐藏", scene: 1, storySceneId: "sn-void" },
      30,
      storyAreasRoot(PROJECT, STORY_ID),
    );
    const sn1 = mkScene("sn-1", "tn-1", "场一", "settled", ["sc-a", "sc-b"], 100);
    const snVoid = mkScene("sn-void", "tn-1", "废案", "discarded", ["sc-b"], 150);
    const sn2 = mkScene("sn-2", "tn-2", "场二", "active", ["sc-a"], 200);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "一", summary: "", status: "settled" },
        { id: "tn-2", label: "二", summary: "", status: "active" },
      ],
      scenes: [sn1, snVoid, sn2],
    };
    const turns: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 100, text: "第一句可见" },
      { index: 2, kind: "dialogue", actorId: "sc-b", actorName: "林微", controlledBy: "agent", visibility: { only: ["sc-b"] }, at: 101, text: "私密" },
      { index: 3, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 102, text: "第三句可见" },
    ];
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", turns));
    const story: StoryFile = {
      meta: { id: STORY_ID, title: "雾港", createdAt: 1, updatedAt: 1, cursorNodeId: "tn-2", activeSceneId: "sn-2", sharedKnowledge: emptySharedKnowledge() },
      cast: [CAST_A, { ...CAST_B, areaId: areaB.id }],
    };

    const convA = storyConversationReader(PROJECT, STORY_ID, "sn-2", "sc-a", timeline, new Map(story.cast.map((m) => [m.id, m] as const)));
    const slice = await convA.read(1);
    expect(slice.turns.map((t) => t.index)).toEqual([1, 2]);
    expect(slice.turns.map((t) => t.text)).toEqual(["第一句可见", "第三句可见"]);

    const reader = storySceneReader(PROJECT, STORY_ID, () => story, () => timeline);
    const areaRes = await reader.area?.("sc-b");
    expect(areaRes?.map((e) => e.title)).toEqual(["新事二", "旧事一"]);
    expect(areaRes?.[0].keys).toEqual(["铜钥匙"]);
    expect(areaRes?.[0].summary).toBe("昨晚的事");
  });

  it("omits empty private-only past scenes from storyConversationReader and excludes deleted timeline node records/area entries", async () => {
    const areaA = await createArea(PROJECT, "沈砚旧事", 100, 0.3, storyAreasRoot(PROJECT, STORY_ID));
    await addAreaEntry(
      PROJECT,
      areaA.id,
      { title: "现存节点旧事", body: "可见", keys: [], scene: 1, storySceneId: "sn-2" },
      10,
      storyAreasRoot(PROJECT, STORY_ID),
    );
    await addAreaEntry(
      PROJECT,
      areaA.id,
      { title: "已删节点旧事", body: "应排除", keys: [], scene: 1, storySceneId: "sn-deleted" },
      20,
      storyAreasRoot(PROJECT, STORY_ID),
    );

    let docA = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"));
    docA = addRecord(docA, { kind: "note", title: "现存记忆", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-2" }, 10).doc;
    docA = addRecord(docA, { kind: "note", title: "已删节点记忆", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-deleted" }, 20).doc;
    docA = addRecord(docA, { kind: "pact", title: "在已删场景履约的约定", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-2" }, 30).doc;
    docA = {
      ...docA,
      records: docA.records.map((r) =>
        r.title === "在已删场景履约的约定" ? { ...r, status: "done" as const, resolvedInSceneId: "sn-deleted" } : r,
      ),
    };
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-a"), "sc-a", docA);

    // Add an area entry whose index.md throws on readFile -> fail closed (excluded from reader.area).
    await addAreaEntry(
      PROJECT,
      areaA.id,
      { title: "损坏前端的旧事", body: "不可读", keys: [], scene: 1, storySceneId: "sn-2" },
      30,
      storyAreasRoot(PROJECT, STORY_ID),
    );
    files.delete(`${storyAreasRoot(PROJECT, STORY_ID)}/${areaA.id}/history/e003/index.md`);

    const snPriv = mkScene("sn-priv", "tn-1", "全私密前场", "settled", ["sc-a", "sc-b"], 100);
    const snNow = mkScene("sn-2", "tn-2", "当前场", "active", ["sc-a", "sc-b"], 200);
    const timeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "一", summary: "", status: "settled" },
        { id: "tn-2", label: "二", summary: "", status: "active" },
      ],
      scenes: [snPriv, snNow],
    };
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-priv"),
      renderStoryTranscript(STORY_ID, "sn-priv", [
        { index: 1, kind: "dialogue", actorId: "sc-b", actorName: "林微", controlledBy: "agent", visibility: { only: ["sc-b"] }, at: 10, text: "仅林微自言自语" },
      ]),
    );
    const story: StoryFile = {
      meta: { id: STORY_ID, title: "雾港", createdAt: 1, updatedAt: 1, cursorNodeId: "tn-2", activeSceneId: "sn-2", sharedKnowledge: emptySharedKnowledge() },
      cast: [{ ...CAST_A, areaId: areaA.id }, CAST_B],
    };

    const convA = storyConversationReader(PROJECT, STORY_ID, "sn-2", "sc-a", timeline, new Map(story.cast.map((m) => [m.id, m] as const)));
    expect(await convA.scenes()).toEqual({ current: 1, past: [] });

    const reader = storySceneReader(PROJECT, STORY_ID, () => story, () => timeline);
    const listed = await reader.list();
    expect(listed.find((x) => x.agentId === "sc-a")?.openMemory).toBe(2);
    const openMemories = await reader.memory("sc-a", false);
    expect(openMemories.map((r) => [r.title, r.status])).toEqual([
      ["在已删场景履约的约定", "open"],
      ["现存记忆", "open"],
    ]);
    expect((await reader.area?.("sc-a"))?.map((a) => a.title)).toEqual(["现存节点旧事"]);

    const noTlReader = storySceneReader(PROJECT, STORY_ID, () => story, () => null);
    expect(await noTlReader.memory("sc-a", true)).toEqual([]);
    expect(await noTlReader.area?.("sc-a")).toEqual([]);

    // storyConversationReader fails closed when currentSceneId is discarded or missing,
    // even when an upstream settled scene contains visible public turns.
    const snPub = mkScene("sn-pub", "tn-1", "公开前场", "settled", ["sc-a"], 100);
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-pub"),
      renderStoryTranscript(STORY_ID, "sn-pub", [
        { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 10, text: "公开上游对话。" },
      ]),
    );
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-orphan"),
      renderStoryTranscript(STORY_ID, "sn-orphan", [
        { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "甲", controlledBy: "agent", visibility: "public", at: 1, text: "孤儿场对话。" },
      ]),
    );
    const timelineWithVoid: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "一", summary: "", status: "settled" },
        { id: "tn-2", label: "二", summary: "", status: "active" },
      ],
      scenes: [
        snPub,
        mkScene("sn-live", "tn-2", "有效场", "active", ["sc-a"], 200),
        mkScene("sn-void", "tn-2", "废场", "discarded", ["sc-a"], 300),
        mkScene("sn-orphan", "tn-deleted", "孤儿场", "active", ["sc-a"], 400),
      ],
    };
    const liveConv = storyConversationReader(
      PROJECT,
      STORY_ID,
      "sn-live",
      "sc-a",
      timelineWithVoid,
      new Map(story.cast.map((m) => [m.id, m] as const)),
    );
    expect(await liveConv.scenes()).toEqual({ current: 2, past: [1] });
    expect((await liveConv.read(1)).turns.map((t) => t.text)).toEqual(["公开上游对话。"]);

    const voidConv = storyConversationReader(
      PROJECT,
      STORY_ID,
      "sn-void",
      "sc-a",
      timelineWithVoid,
      new Map(story.cast.map((m) => [m.id, m] as const)),
    );
    expect(await voidConv.scenes()).toEqual({ current: 1, past: [] });
    expect(await voidConv.read(1)).toEqual({ turns: [], renumbered: false });

    const missingConv = storyConversationReader(
      PROJECT,
      STORY_ID,
      "sn-missing",
      "sc-a",
      timelineWithVoid,
      new Map(story.cast.map((m) => [m.id, m] as const)),
    );
    expect(await missingConv.scenes()).toEqual({ current: 1, past: [] });
    expect(await missingConv.read(1)).toEqual({ turns: [], renumbered: false });

    const orphanConv = storyConversationReader(
      PROJECT,
      STORY_ID,
      "sn-orphan",
      "sc-a",
      timelineWithVoid,
      new Map(story.cast.map((m) => [m.id, m] as const)),
    );
    expect(await orphanConv.scenes()).toEqual({ current: 1, past: [] });
    expect(await orphanConv.read(1)).toEqual({ turns: [], renumbered: false });
  });
});
