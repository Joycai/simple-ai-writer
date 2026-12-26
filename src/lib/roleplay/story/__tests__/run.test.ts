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

    const loaded = await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen");
    expect(loaded).not.toBeNull();
    expect(loaded?.meta.lastSyncedTurnIndex).toBe(1);
    expect(loaded?.meta.boundBlock?.content).toBe(seeded.meta.boundBlock?.content);
    expect(loaded?.meta.memoryBlock?.content).toBe(seeded.meta.memoryBlock?.content);
    expect(loaded?.meta.sharedKnowledgeHash).toBe(seeded.meta.sharedKnowledgeHash);

    const p = actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-shen");
    files.set(p, "{ broken json");
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen")).toBeNull();

    files.set(p, JSON.stringify({ v: 99, chat: "{}" }));
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen")).toBeNull();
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
    expect(seeded.meta.turnStarts.includes(lastMsg)).toBe(true);
    expect(continued.recall).not.toBeNull();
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
});
