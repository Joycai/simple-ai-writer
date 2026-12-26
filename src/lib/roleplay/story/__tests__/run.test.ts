import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoreEntity, LoreIndex } from "../../../lore/model";

vi.mock("../../../i18n", () => ({
  default: {
    language: "zh-CN",
    t: (k: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? k,
  },
}));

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
  replaceFile: vi.fn(async (from: string, to: string) => {
    if (files.has(from)) {
      files.set(to, files.get(from)!);
      files.delete(from);
    }
  }),
  appendFile: vi.fn(async (p: string, c: string) => {
    files.set(p, (files.get(p) ?? "") + c);
  }),
  fileExists: vi.fn(async (p: string) => files.has(p) || dirs.has(p)),
  makeDir: vi.fn(async (p: string) => {
    const parts = p.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.add(`/${parts.slice(0, i).join("/")}`);
  }),
  readDir: vi.fn(async () => []),
  renamePath: vi.fn(),
  removeFile: vi.fn(async (p: string) => {
    files.delete(p);
  }),
}));

const entity = (id: string, name: string, dirPath: string, aliases: string[] = []): LoreEntity => ({
  id,
  category: "history",
  dirPath,
  name,
  aliases,
  summary: `${name}摘要`,
  avatarPath: null,
  collections: [],
  mdFiles: ["index.md"],
  images: [],
  facets: [],
});

let areaFixture: LoreEntity[] = [];

vi.mock("../../../lore/entity", () => ({
  scanEntityFolder: vi.fn(async (dir: string) => {
    if (dir.includes("/areas/")) return areaFixture;
    return [];
  }),
  readEntityFile: vi.fn(async (dir: string, file: string) => {
    const v = files.get(`${dir}/${file}`);
    if (v === undefined) throw new Error(`ENOENT ${dir}/${file}`);
    return v;
  }),
}));

import { addRecord, saveMemoryDoc } from "../../memory";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryCastMember,
  type StoryTurn,
  type TimelineFile,
} from "../model";
import {
  injectStoryAreaRecall,
  inspectStoryActor,
  loadStoryActorSession,
  prepareStoryContinuedHistory,
  prepareStorySeededHistory,
  saveStoryActorSession,
} from "../run";
import {
  actorSessionPath,
  castMemoryPath,
  saveCastPersonaCard,
  sceneSummaryPath,
  storyAreasRoot,
} from "../store";

const PROJECT = "/proj";
const STORY_ID = "st-run";

const SHEN: StoryCastMember = {
  id: "sc-shen",
  control: "agent",
  name: "沈砚",
  primaryDirPath: "/proj/.ai-writer/lore/characters/shen",
  knowledge: { mode: "restricted", pool: [] },
  areaId: "rp-area-shen",
  modelId: null,
  personaInstruction: "语调冷静。",
  createdAt: 1,
  updatedAt: 1,
};

const castMap = new Map<string, Pick<StoryCastMember, "id" | "name">>([
  ["sc-shen", { id: "sc-shen", name: "沈砚" }],
  ["sc-lin", { id: "sc-lin", name: "林晚" }],
  ["sc-wei", { id: "sc-wei", name: "魏三" }],
]);

const timeline: TimelineFile = {
  nodes: [
    { id: "tn-1", label: "第一夜", summary: "", status: "settled" },
    { id: "tn-2", label: "第二夜", summary: "", status: "active" },
  ],
  scenes: [
    {
      id: "sn-1",
      title: "码头暗号",
      timelineNodeId: "tn-1",
      premise: "雾夜",
      goal: "",
      status: "settled",
      castIds: ["sc-shen"],
      interaction: defaultSceneInteraction(),
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "sn-2",
      title: "钟楼对峙",
      timelineNodeId: "tn-2",
      premise: "寒风",
      goal: "",
      status: "active",
      castIds: ["sc-shen", "sc-lin"],
      interaction: defaultSceneInteraction(),
      createdAt: 2,
      updatedAt: 2,
    },
  ],
};

beforeEach(() => {
  files.clear();
  dirs.clear();
  areaFixture = [];
  files.set(`${SHEN.primaryDirPath}/index.md`, "---\nname: 沈砚\n---\n守灯人。");
});

describe("story actor run & session persistence", () => {
  it("round-trips actor session metadata and returns null on corrupt or version-mismatched payloads", async () => {
    const turns: StoryTurn[] = [
      {
        index: 1,
        kind: "director",
        actorId: null,
        actorName: "导演",
        controlledBy: "author",
        visibility: "public",
        at: 10,
        text: "钟声响了。",
      },
    ];
    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    seeded.meta.lastSyncedTurnIndex = 1;

    await saveStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", {
      history: seeded.history,
      meta: seeded.meta,
    });

    const loaded = await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline);
    expect(loaded).not.toBeNull();
    expect(loaded?.meta.lastSyncedTurnIndex).toBe(1);
    expect(loaded?.meta.boundBlock?.content).toBe(seeded.meta.boundBlock?.content);
    expect(loaded?.meta.memoryBlock?.content).toBe(seeded.meta.memoryBlock?.content);
    expect(loaded?.meta.sharedKnowledgeHash).toBe(seeded.meta.sharedKnowledgeHash);
    expect(loaded?.meta.contextHash).toBe(seeded.contextHash);
    expect(loaded?.meta.causalUpstreamIds).toEqual(["sn-1"]);
    expect(loaded?.meta.upstreamMemoryHash).toBe(seeded.meta.upstreamMemoryHash);

    const p = actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-shen");
    files.set(p, "{ broken json");
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ v: 99, chat: "{}" }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    await saveStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", {
      history: seeded.history,
      meta: seeded.meta,
    });
    const basePayload = JSON.parse(files.get(p)!);

    // Reject missing/corrupt/aliased block indices, castId mismatch, turnStarts overlap/empty, seed/summary tampering, or upstream timeline drift.
    files.set(p, JSON.stringify({ ...basePayload, castId: "sc-other" }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ ...basePayload, boundBlock: 0 }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ ...basePayload, boundBlock: basePayload.memoryBlock }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ ...basePayload, boundBlock: -1 }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ ...basePayload, memoryBlock: -1 }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ ...basePayload, lastSyncedTurnIndex: -1 }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({ ...basePayload, lastSyncedTurnIndex: 1.5 }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    const parsedChat = JSON.parse(basePayload.chat);
    const firstTurnIdx = parsedChat.meta.turnStarts[0];
    files.set(p, JSON.stringify({ ...basePayload, memoryBlock: firstTurnIdx }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({
      ...basePayload,
      chat: JSON.stringify({ ...parsedChat, meta: { ...parsedChat.meta, turnStarts: [] } }),
    }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({
      ...basePayload,
      chat: JSON.stringify({ ...parsedChat, meta: { ...parsedChat.meta, turnStarts: [0] } }),
    }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    const nonUserIdx = parsedChat.history.length;
    files.set(p, JSON.stringify({
      ...basePayload,
      chat: JSON.stringify({
        ...parsedChat,
        history: [...parsedChat.history, { role: "assistant", content: "回应。" }],
        meta: { ...parsedChat.meta, turnStarts: [nonUserIdx] },
      }),
    }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({
      ...basePayload,
      chat: JSON.stringify({ ...parsedChat, meta: { ...parsedChat.meta, seedContext: firstTurnIdx } }),
    }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    files.set(p, JSON.stringify({
      ...basePayload,
      chat: JSON.stringify({ ...parsedChat, meta: { ...parsedChat.meta, seedContext: 1, summary: 1 } }),
    }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    parsedChat.history[0] = { role: "user", content: "tampered" };
    files.set(p, JSON.stringify({ ...basePayload, chat: JSON.stringify(parsedChat) }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    // Restore valid payload, then discard upstream sn-1 -> causalUpstreamIds mismatch forces reseed (null).
    files.set(p, JSON.stringify(basePayload));
    const alteredTimeline: TimelineFile = {
      ...timeline,
      scenes: timeline.scenes.map((s) => (s.id === "sn-1" ? { ...s, status: "discarded" } : s)),
    };
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", alteredTimeline)).toBeNull();
  });

  it("never leaks scenes/<id>/summary.md into actor seed history", async () => {
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-2"), "旁白全知总结：林晚其实是内鬼。");
    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns: [],
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    const combined = seeded.history.map((m) => String(m.content)).join("\n");
    expect(combined).not.toContain("内鬼");
    expect(seeded.meta.summary).toBeNull();
  });

  it("keeps lore and area recall carriers separate before trailing dialogue turnStart across continuation and compaction", async () => {
    const areaDirPath = `${storyAreasRoot(PROJECT, STORY_ID)}/${SHEN.areaId}/history/e001`;
    areaFixture = [entity("e001", "铜铃暗号", areaDirPath, ["铜铃"])];
    files.set(`${areaDirPath}/index.md`, "---\nname: 铜铃暗号\nstorySceneId: \"sn-1\"\n---\n第一夜敲响铜铃。");

    const loreHarbor: LoreEntity = {
      id: "harbor",
      category: "locations",
      dirPath: "/proj/.ai-writer/lore/locations/harbor",
      name: "雾港码头",
      aliases: ["码头"],
      summary: "大雾封港",
      avatarPath: null,
      collections: [],
      mdFiles: ["index.md"],
      images: [],
      facets: [],
    };
    files.set(`${loreHarbor.dirPath}/index.md`, "---\nname: 雾港码头\n---\n每逢潮汐便有暗流。");
    const loreIndex: LoreIndex = {
      locations: [loreHarbor],
      characters: [{ ...entity("shen", "沈砚", SHEN.primaryDirPath!), category: "characters" }],
    };

    const initialTurns: StoryTurn[] = [
      {
        index: 1,
        kind: "director",
        actorId: null,
        actorName: "导演",
        controlledBy: "author",
        visibility: "public",
        at: 10,
        text: "你们来到雾港。",
      },
      {
        index: 2,
        kind: "dialogue",
        actorId: "sc-shen",
        actorName: "沈砚",
        controlledBy: "agent",
        visibility: "public",
        at: 11,
        text: "先等等看。",
      },
    ];
    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: { ...emptySharedKnowledge(), pool: [{ dirPath: loreHarbor.dirPath, core: "default" }] },
      member: SHEN,
      castMap,
      turns: initialTurns,
      loreIndex,
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    seeded.meta.lastSyncedTurnIndex = 2;

    // Seed memory records to ensure compaction refreshes causal memory cleanly.
    let doc = addRecord({ records: [], next: 1 }, {
      kind: "pact", title: "保持沉默", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc;
    doc = addRecord(doc, {
      kind: "event", title: "后世未发生事件", body: "", subject: null, turn: 1, scene: 2, storySceneId: "sn-future",
    }, 11).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, doc);

    const nextTurns: StoryTurn[] = [
      ...initialTurns,
      {
        index: 3,
        kind: "dialogue",
        actorId: "sc-lin",
        actorName: "林晚",
        controlledBy: "agent",
        visibility: "public",
        at: 20,
        text: "我在码头听到铜铃响了。",
      },
    ];

    const continued = await prepareStoryContinuedHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: { ...emptySharedKnowledge(), pool: [{ dirPath: loreHarbor.dirPath, core: "default" }] },
      member: SHEN,
      castMap,
      turns: nextTurns,
      history: seeded.history,
      meta: seeded.meta,
      loreIndex,
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
      ceilingTokens: 4000,
      autoCompact: false,
      summarize: async () => "压缩摘要",
    });

    const lastMsg = continued.history[continued.history.length - 1];
    expect(lastMsg.role).toBe("user");
    expect(String(lastMsg.content)).toContain("我在码头听到铜铃响了");
    // Retrieval carriers MUST sit in separate messages BEFORE trailing dialogue turnStart.
    expect(String(lastMsg.content)).not.toContain("第一夜敲响铜铃");
    const priorJoined = continued.history.slice(0, -1).map((m) => String(m.content)).join("\n");
    expect(priorJoined).toContain("第一夜敲响铜铃");
    expect(priorJoined).toContain("每逢潮汐便有暗流");
    expect(seeded.meta.turnStarts.includes(lastMsg)).toBe(true);
    expect(continued.recall).not.toBeNull();
  });

  it("compacts long history, refreshes causal memory, and injects lore/area recall before lastMsg", async () => {
    const areaDirPath = `${storyAreasRoot(PROJECT, STORY_ID)}/${SHEN.areaId}/history/e001`;
    areaFixture = [entity("e001", "铜铃暗号", areaDirPath, ["铜铃"])];
    files.set(`${areaDirPath}/index.md`, "---\nname: 铜铃暗号\nstorySceneId: \"sn-1\"\n---\n第一夜敲响铜铃。");

    const loreHarbor: LoreEntity = {
      id: "harbor",
      category: "locations",
      dirPath: "/proj/.ai-writer/lore/locations/harbor",
      name: "雾港码头",
      aliases: ["码头"],
      summary: "大雾封港",
      avatarPath: null,
      collections: [],
      mdFiles: ["index.md"],
      images: [],
      facets: [],
    };
    files.set(`${loreHarbor.dirPath}/index.md`, "---\nname: 雾港码头\n---\n每逢潮汐便有暗流。");
    const loreIndex: LoreIndex = {
      locations: [loreHarbor],
      characters: [{ ...entity("shen", "沈砚", SHEN.primaryDirPath!), category: "characters" }],
    };

    const padding = "港口浓雾翻涌，钟声在远岸回响。".repeat(25);
    const initialTurns: StoryTurn[] = Array.from({ length: 10 }, (_, idx) => ({
      index: idx + 1,
      kind: "dialogue" as const,
      actorId: idx % 2 === 0 ? "sc-lin" : "sc-shen",
      actorName: idx % 2 === 0 ? "林晚" : "沈砚",
      controlledBy: "agent" as const,
      visibility: "public" as const,
      at: 10 + idx,
      text: `第 ${idx + 1} 轮对白：${padding}`,
    }));

    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: { ...emptySharedKnowledge(), pool: [{ dirPath: loreHarbor.dirPath, core: "default" }] },
      member: SHEN,
      castMap,
      turns: initialTurns,
      loreIndex,
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    seeded.meta.lastSyncedTurnIndex = 10;

    let doc = addRecord({ records: [], next: 1 }, {
      kind: "pact", title: "保持沉默", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc;
    doc = addRecord(doc, {
      kind: "event", title: "后世未发生事件", body: "", subject: null, turn: 1, scene: 2, storySceneId: "sn-future",
    }, 11).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, doc);

    const continued = await prepareStoryContinuedHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: { ...emptySharedKnowledge(), pool: [{ dirPath: loreHarbor.dirPath, core: "default" }] },
      member: SHEN,
      castMap,
      turns: [
        ...initialTurns,
        {
          index: 11,
          kind: "dialogue",
          actorId: "sc-lin",
          actorName: "林晚",
          controlledBy: "agent",
          visibility: "public",
          at: 30,
          text: "我在码头又听到铜铃响了。",
        },
      ],
      history: seeded.history,
      meta: seeded.meta,
      loreIndex,
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
      ceilingTokens: 400,
      autoCompact: true,
      triggerTokens: 200,
      summarize: async () => "压缩摘要",
    });

    expect(continued.compactedEvent).not.toBeNull();
    expect(continued.summaryToSave).toBe("压缩摘要");
    const memContent = String(seeded.meta.memoryBlock?.content ?? "");
    expect(memContent).toContain("保持沉默");
    expect(memContent).not.toContain("后世未发生事件");

    const lastMsg = continued.history[continued.history.length - 1];
    expect(String(lastMsg.content)).toContain("我在码头又听到铜铃响了");
    expect(String(lastMsg.content)).not.toContain("每逢潮汐便有暗流");
    expect(String(lastMsg.content)).not.toContain("第一夜敲响铜铃");
    const priorJoined = continued.history.slice(0, -1).map((m) => String(m.content)).join("\n");
    expect(priorJoined).toContain("每逢潮汐便有暗流");
    expect(priorJoined).toContain("第一夜敲响铜铃");
  });

  it("derives presentNames from currentPresentCastIds, fails closed on unreadable area entries, and marks first inj turnStart", async () => {
    const turns: StoryTurn[] = [
      {
        index: 1, kind: "system", actorId: "sc-lin", actorName: "林晚",
        controlledBy: "author", visibility: "public",
        systemEvent: { type: "leave", actorId: "sc-lin" }, at: 1, text: "林晚先行离开。",
      },
      {
        index: 2, kind: "system", actorId: "sc-wei", actorName: "魏三",
        controlledBy: "author", visibility: "public",
        systemEvent: { type: "enter", actorId: "sc-wei" }, at: 2, text: "魏三推门进来。",
      },
    ];
    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    const seedText = String(seeded.meta.seedContext?.content ?? "");
    expect(seedText).toContain("当前在场角色：沈砚、魏三");
    expect(seedText).not.toContain("当前在场角色：沈砚、林晚");

    // Area entry whose index.md throws on readFile -> fail closed (never leaks or injects).
    const areaDirPath = `${storyAreasRoot(PROJECT, STORY_ID)}/${SHEN.areaId}/history/e999`;
    areaFixture = [entity("e999", "损坏条目", areaDirPath, ["铜铃"])];
    const recallRes = await injectStoryAreaRecall({
      projectPath: PROJECT,
      storyId: STORY_ID,
      sceneId: "sn-2",
      timeline,
      areaId: SHEN.areaId,
      matchText: "铜铃",
      history: [{ role: "user", content: "铜铃" }],
      meta: seeded.meta,
      insertIndex: 0,
      budgetChars: 500,
    });
    expect(recallRes).toBeNull();

    // When history has no prior turnStarts, lore injection marks its carrier as turnStart.
    const loreHarbor: LoreEntity = {
      id: "harbor",
      category: "locations",
      dirPath: "/proj/.ai-writer/lore/locations/harbor",
      name: "雾港码头",
      aliases: ["码头"],
      summary: "大雾封港",
      avatarPath: null,
      collections: [],
      mdFiles: ["index.md"],
      images: [],
      facets: [],
    };
    files.set(`${loreHarbor.dirPath}/index.md`, "---\nname: 雾港码头\n---\n每逢潮汐便有暗流。");
    seeded.meta.turnStarts = [];
    const minimalHistory = seeded.history.slice(0, 3);
    seeded.meta.lastSyncedTurnIndex = 2;
    areaFixture = [];
    const afterInj = await prepareStoryContinuedHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: { ...emptySharedKnowledge(), pool: [{ dirPath: loreHarbor.dirPath, core: "default" }] },
      member: SHEN,
      castMap,
      turns: [
        ...turns,
        { index: 3, kind: "dialogue", actorId: "sc-wei", actorName: "魏三", controlledBy: "agent", visibility: "public", at: 3, text: "码头那边起雾了。" },
      ],
      history: minimalHistory,
      meta: seeded.meta,
      loreIndex: { locations: [loreHarbor] },
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
      ceilingTokens: 4000,
      autoCompact: false,
      summarize: async () => "",
    });
    const injMsg = afterInj.history.find((m) => String(m.content).includes("每逢潮汐便有暗流"));
    expect(injMsg).toBeDefined();
    expect(seeded.meta.turnStarts).toContain(injMsg);
  });

  it("returns signature, contextHash, and preflight sizes from inspectStoryActor", async () => {
    const first = await inspectStoryActor({
      projectPath: PROJECT,
      storyId: STORY_ID,
      sceneId: "sn-2",
      timeline,
      shared: { ...emptySharedKnowledge(), premise: "旧前提" },
      member: SHEN,
      loreIndex: {},
    });
    expect(first.contextHash.length).toBeGreaterThan(0);
    expect(first.preflight.systemChars).toBeGreaterThan(0);

    await saveCastPersonaCard(PROJECT, STORY_ID, SHEN, "换成了更锋利的人设。");
    const afterCard = await inspectStoryActor({
      projectPath: PROJECT,
      storyId: STORY_ID,
      sceneId: "sn-2",
      timeline,
      shared: { ...emptySharedKnowledge(), premise: "旧前提" },
      member: SHEN,
      loreIndex: {},
    });
    expect(afterCard.contextHash).not.toBe(first.contextHash);
  });

  it("refreshes memoryBlock on prepareStoryContinuedHistory when upstream memory mutates without compaction", async () => {
    const doc1 = addRecord({ records: [], next: 1 }, {
      kind: "event", title: "初版上游事件", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, doc1);

    const turns: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-lin", actorName: "林晚", controlledBy: "agent", visibility: "public", at: 10, text: "夜风凉了。" },
    ];
    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    expect(String(seeded.meta.memoryBlock?.content ?? "")).toContain("初版上游事件");

    const doc2 = addRecord(doc1, {
      kind: "note", title: "上游新增记事", body: "", subject: null, turn: 2, scene: 1, storySceneId: "sn-1",
    }, 20).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, doc2);

    const cont = await prepareStoryContinuedHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      history: seeded.history,
      meta: seeded.meta,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
      ceilingTokens: 8000,
      autoCompact: false,
      summarize: async () => "",
    });
    expect(String(seeded.meta.memoryBlock?.content ?? "")).toContain("上游新增记事");
    expect(cont.memoryRecords?.some((r) => r.title === "上游新增记事")).toBe(true);
  });

  it("keeps upstreamMemoryHash invariant when current or downstream scene resolves an upstream pact", async () => {
    const doc1 = addRecord({ records: [], next: 1 }, {
      kind: "pact", title: "初夜密约", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, doc1);

    const turns: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-lin", actorName: "林晚", controlledBy: "agent", visibility: "public", at: 10, text: "密约按计划办。" },
    ];
    const seeded = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
    });
    const initialMemBlock = String(seeded.meta.memoryBlock?.content ?? "");
    const initialHash = seeded.meta.upstreamMemoryHash;

    // Resolving the sn-1 pact in current sn-2 or downstream sn-future (even with updated updatedAt)
    // must NOT churn memoryBlock or upstreamMemoryHash on continuation!
    const docResolvedHere = {
      ...doc1,
      records: doc1.records.map((r) => ({
        ...r,
        status: "done" as const,
        resolvedInSceneId: "sn-2",
        updatedAt: 999,
      })),
    };
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, docResolvedHere);
    const contHere = await prepareStoryContinuedHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      history: seeded.history,
      meta: seeded.meta,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
      ceilingTokens: 8000,
      autoCompact: false,
      summarize: async () => "",
    });
    expect(contHere.memoryRecords).toBeNull();
    expect(String(seeded.meta.memoryBlock?.content ?? "")).toBe(initialMemBlock);
    expect(seeded.meta.upstreamMemoryHash).toBe(initialHash);

    const docResolvedFuture = {
      ...doc1,
      records: doc1.records.map((r) => ({
        ...r,
        status: "done" as const,
        resolvedInSceneId: "sn-future",
        updatedAt: 1234,
      })),
    };
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id), SHEN.id, docResolvedFuture);
    const contFuture = await prepareStoryContinuedHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[1],
      timeline,
      shared: emptySharedKnowledge(),
      member: SHEN,
      castMap,
      turns,
      history: contHere.history,
      meta: seeded.meta,
      loreIndex: {},
      loreBudgetChars: 2000,
      areaBudgetChars: 1000,
      ceilingTokens: 8000,
      autoCompact: false,
      summarize: async () => "",
    });
    expect(contFuture.memoryRecords).toBeNull();
    expect(String(seeded.meta.memoryBlock?.content ?? "")).toBe(initialMemBlock);
    expect(seeded.meta.upstreamMemoryHash).toBe(initialHash);
  });
});
