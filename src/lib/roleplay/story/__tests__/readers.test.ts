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

import { addAreaEntry, createArea } from "../../area";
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
});
