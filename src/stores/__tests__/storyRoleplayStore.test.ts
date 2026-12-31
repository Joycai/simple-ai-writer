import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoreIndex } from "../../lib/lore/model";
import * as fileio from "../../lib/fs/fileio";
import { repairToolCallPairing, runAgent } from "../../lib/agent/runtime";
import { runStructuredTask } from "../../lib/agent/structured";
import { streamCompletion } from "../../lib/ai";
import { runSceneRecap } from "../../lib/roleplay/recap";
import { addRecord, loadMemoryDoc, saveMemoryDoc } from "../../lib/roleplay/memory";
import {
  releaseRoleplaySlot,
  resetRoleplaySlotsForTest,
  tryAcquireRoleplaySlot,
} from "../../lib/roleplay/scheduler";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryCastMember,
  type StoryFile,
  type TimelineFile,
} from "../../lib/roleplay/story/model";
import { createStorySessionMeta } from "../../lib/roleplay/story/context";
import { loadStoryActorSession, prepareStorySeededHistory, saveStoryActorSession } from "../../lib/roleplay/story/run";
import {
  actorSessionPath,
  castMemoryPath,
  saveCastPersonaCard,
  saveStoriesIndex,
  saveStoryFile,
  saveTimelineFile,
  sceneTranscriptPath,
  storyNarratorMemoryPath,
} from "../../lib/roleplay/story/store";
import {
  derivePresenceSpans,
  isTurnVisibleToActor,
  parseStoryTranscript,
  renderStoryTranscript,
} from "../../lib/roleplay/story/transcript";
import { hasActiveStoryRuns, useStoryRoleplayStore } from "../storyRoleplayStore";

const files = new Map<string, string>();
const dirs = new Set<string>();

vi.mock("../../lib/fs/fileio", () => ({
  makeDir: async (path: string) => {
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.add(`/${parts.slice(0, i).join("/")}`);
  },
  readDir: async (dir: string) => {
    const kids = new Map<string, boolean>();
    const prefix = `${dir}/`;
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
      path: `${dir}/${name}`,
      isDirectory,
    }));
  },
  fileExists: async (path: string) => files.has(path) || dirs.has(path),
  statPath: async (path: string) => files.has(path) ? { isDir: false } : null,
  replaceFile: async (from: string, to: string) => {
    if (files.has(from)) {
      files.set(to, files.get(from)!);
      files.delete(from);
    }
  },
  renamePath: async (from: string, to: string) => {
    if (dirs.has(from)) {
      for (const p of [...dirs]) {
        if (p === from || p.startsWith(`${from}/`)) {
          dirs.add(to + p.slice(from.length));
          dirs.delete(p);
        }
      }
      for (const [p, c] of [...files]) {
        if (p.startsWith(`${from}/`)) {
          files.set(to + p.slice(from.length), c);
          files.delete(p);
        }
      }
      return;
    }
    if (!files.has(from)) throw new Error(`missing ${from}`);
    files.set(to, files.get(from)!);
    files.delete(from);
  },
  removeDir: async (dir: string) => {
    for (const p of [...dirs]) if (p === dir || p.startsWith(`${dir}/`)) dirs.delete(p);
    for (const p of [...files.keys()]) if (p.startsWith(`${dir}/`)) files.delete(p);
  },
  removeFile: async (path: string) => {
    files.delete(path);
  },
  readFile: async (path: string) => {
    const v = files.get(path);
    if (v === undefined) throw new Error(`ENOENT ${path}`);
    return v;
  },
  writeFile: async (path: string, text: string) => {
    files.set(path, text);
  },
  appendFile: async (path: string, text: string) => {
    files.set(path, (files.get(path) ?? "") + text);
  },
}));

vi.mock("../../i18n", () => ({
  default: {
    t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? key,
    language: "zh-CN",
  },
}));
vi.mock("../../lib/keyStore", () => ({ loadApiKey: async () => "" }));
vi.mock("../../lib/distribution", async (original) => ({
  ...(await original<typeof import("../../lib/distribution")>()),
  distributionAllows: () => true,
}));
vi.mock("../../lib/agent/runtime", () => ({
  runAgent: vi.fn(),
  repairToolCallPairing: vi.fn(),
}));
vi.mock("../../lib/agent/structured", () => ({
  runStructuredTask: vi.fn(),
}));
vi.mock("../../lib/ai", () => ({
  streamCompletion: vi.fn(),
}));
vi.mock("../../lib/agent/compactRun", () => ({
  summarizeForCompaction: vi.fn(async () => "阶段摘要"),
}));
vi.mock("../../lib/roleplay/recap", () => ({
  runSceneRecap: vi.fn(async () => ({
    title: "本场经历总结",
    body: "我记下了码头交锋。",
    keys: ["码头"],
  })),
}));
vi.mock("../../lib/ai/modelHealth", () => ({ recordRunOutcome: vi.fn() }));
vi.mock("../../lib/notify", () => ({ notify: vi.fn() }));
vi.mock("../../lib/project", () => ({ getDb: async () => { throw new Error("offline"); } }));

const rejectAllSpy = vi.fn();
vi.mock("../appStore", () => ({
  useAppStore: {
    getState: () => ({
      loreBudgetTokens: 2000,
      contextUtilization: 0.8,
      autoCompact: false,
      compactTriggerTokens: 0,
      compactTriggerRatio: 0.8,
    }),
  },
}));
vi.mock("../agentStore", () => ({
  useAgentStore: {
    getState: () => ({
      rejectAll: rejectAllSpy,
      requestApproval: vi.fn(),
      requestRoundExtension: vi.fn(),
      requestTruncationDecision: vi.fn(),
    }),
  },
}));
vi.mock("../toolAppState", () => ({ toolAppState: {} }));

let aiModels: Array<Record<string, unknown>> = [];
let aiProviders: Array<Record<string, unknown>> = [];
vi.mock("../aiStore", () => ({
  useAiStore: {
    getState: () => ({
      activeModelId: "test-model",
      models: aiModels,
      providers: aiProviders,
      subAgents: {},
      modelGroups: [],
    }),
  },
}));

const loreIndex: LoreIndex = {};
vi.mock("../loreStore", () => ({
  useLoreStore: { getState: () => ({ index: loreIndex, scope: null }) },
}));

const PROJECT = "/proj";
const STORY_ID = "st-store";

const SHEN: StoryCastMember = {
  id: "sc-shen",
  control: "agent",
  name: "沈砚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "语调冷静。",
  createdAt: 100,
  updatedAt: 100,
};

const LIN: StoryCastMember = {
  id: "sc-lin",
  control: "agent",
  name: "林晚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "谨慎。",
  createdAt: 100,
  updatedAt: 100,
};

async function seedFixtureStory() {
  const story: StoryFile = {
    meta: {
      id: STORY_ID,
      title: "雾港测试",
      sharedKnowledge: emptySharedKnowledge(),
      cursorNodeId: "tn-1",
      activeSceneId: "sn-1",
      createdAt: 100,
      updatedAt: 100,
    },
    cast: [SHEN, LIN],
  };
  const timeline: TimelineFile = {
    nodes: [
      { id: "tn-1", label: "第一夜", summary: "", status: "active" },
      { id: "tn-2", label: "第二夜", summary: "", status: "planned" },
    ],
    scenes: [
      {
        id: "sn-1",
        title: "码头初遇",
        timelineNodeId: "tn-1",
        premise: "细雨",
        goal: "",
        status: "active",
        castIds: ["sc-shen", "sc-lin"],
        interaction: { ...defaultSceneInteraction(), autoInteract: false, autoTurnLimit: 3 },
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "sn-2",
        title: "钟楼再会",
        timelineNodeId: "tn-2",
        premise: "钟声",
        goal: "",
        status: "active",
        castIds: ["sc-shen", "sc-lin"],
        interaction: { ...defaultSceneInteraction(), autoInteract: false, autoTurnLimit: 3 },
        createdAt: 200,
        updatedAt: 200,
      },
      {
        id: "sn-void",
        title: "废案场景",
        timelineNodeId: "tn-1",
        premise: "",
        goal: "",
        status: "discarded",
        castIds: ["sc-shen"],
        interaction: defaultSceneInteraction(),
        createdAt: 150,
        updatedAt: 150,
      },
    ],
  };
  await saveStoryFile(PROJECT, story);
  await saveTimelineFile(PROJECT, STORY_ID, timeline);
  await saveStoriesIndex(PROJECT, { activeStoryId: STORY_ID, order: [STORY_ID] });
  return { story, timeline };
}

async function flushUntil(pred: () => boolean, maxTicks = 80): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`flushUntil timed out after ${maxTicks * 5}ms`);
}

const OK_AGENT_RESULT = {
  rounds: 1,
  inputTokens: 10,
  outputTokens: 5,
  cachedTokens: 0,
  reportedCost: null,
  outcome: "completed" as const,
};

beforeEach(() => {
  resetRoleplaySlotsForTest();
  useStoryRoleplayStore.getState().reset();
  files.clear();
  dirs.clear();
  vi.clearAllMocks();
  aiModels = [
    {
      id: "test-model",
      providerId: "p-1",
      modelId: "test-model",
      type: "multimodal",
      contextSize: 16000,
    },
  ];
  aiProviders = [
    {
      id: "p-1",
      baseUrl: "https://test.invalid",
      apiStandard: "openai",
    },
  ];
});

afterEach(() => {
  useStoryRoleplayStore.getState().reset();
  resetRoleplaySlotsForTest();
});

describe("storyRoleplayStore", () => {
  it("serializes maintenance with model saves and publishes only the pruned bindings", async () => {
    const { sweepStaleRefs } = await import("../../lib/staleRefs");
    const { loadStoryFile, storyFilePath } = await import("../../lib/roleplay/story/store");
    const { story } = await seedFixtureStory();
    const path = storyFilePath(PROJECT, STORY_ID);
    const pool = ["/entities/missing", "/entities/live"].map((dirPath) => ({ dirPath, core: "default" as const }));
    dirs.add("/entities/live");
    story.meta.sharedKnowledge = { ...emptySharedKnowledge(), premise: "kept", pool };
    story.cast[0] = { ...SHEN, primaryDirPath: "/entities/gone", knowledge: { mode: "restricted", pool } };
    await saveStoryFile(PROJECT, story);
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    const write = fileio.writeFile;
    let release!: () => void;
    const spy = vi.spyOn(fileio, "writeFile").mockImplementation(async (file, text) => {
      if (file === path) await new Promise<void>((resolve) => { release = resolve; });
      return write(file, text);
    });
    try {
      const sweep = sweepStaleRefs(PROJECT, state().applyPrunedBindings);
      await flushUntil(() => !!release);
      const saving = state().setCastModel(SHEN.id, "model-a");
      release();
      await Promise.all([sweep, saving]);
    } finally {
      release?.();
      spy.mockRestore();
    }
    for (const result of [state().activeStory, await loadStoryFile(PROJECT, STORY_ID)]) {
      expect(result?.meta.sharedKnowledge).toMatchObject({ premise: "kept", pool: [pool[1]] });
      expect(result?.meta.activeSceneId).toBe("sn-1");
      expect(result?.cast[0]).toMatchObject({ primaryDirPath: null, modelId: "model-a", knowledge: { pool: [pool[1]] } });
    }
  });

  it("removes cast members only from draft and active scenes, preserving historical rosters", async () => {
    const { loadStoryFile, loadTimelineFile, saveSceneMeta, timelineFilePath } = await import("../../lib/roleplay/story/store");
    const { timeline } = await seedFixtureStory();
    timeline.scenes[0].status = "settled";
    timeline.scenes.push({ ...timeline.scenes[1], id: "sn-draft", status: "draft" });
    await saveTimelineFile(PROJECT, STORY_ID, timeline);
    for (const scene of timeline.scenes) await saveSceneMeta(PROJECT, STORY_ID, scene);
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    await state().removeCastMember(SHEN.id);

    expect((await loadStoryFile(PROJECT, STORY_ID))?.cast.map((c) => c.id)).toEqual([LIN.id]);
    const persisted = await loadTimelineFile(PROJECT, STORY_ID);
    files.delete(timelineFilePath(PROJECT, STORY_ID));
    const recoveredFromScenes = await loadTimelineFile(PROJECT, STORY_ID);
    for (const result of [state().activeTimeline, persisted, recoveredFromScenes]) {
      const byId = new Map(result?.scenes.map((s) => [s.id, s]));
      expect(byId.get("sn-1")).toMatchObject({ castIds: [SHEN.id, LIN.id], updatedAt: 100 });
      expect(byId.get("sn-void")).toMatchObject({ castIds: [SHEN.id], updatedAt: 150 });
      expect(byId.get("sn-2")?.castIds).toEqual([LIN.id]);
      expect(byId.get("sn-draft")?.castIds).toEqual([LIN.id]);
    }
  });

  it("keeps the newest live settings when an earlier node write is in flight", async () => {
    const { loadTimelineFile } = await import("../../lib/roleplay/story/store");
    await seedFixtureStory();
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    const replace = fileio.replaceFile;
    let release!: () => void;
    const spy = vi.spyOn(fileio, "replaceFile").mockImplementationOnce(async (from, to) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return replace(from, to);
    });
    try {
      const saving = state().updateTimelineNode("tn-2", { label: "new" });
      await flushUntil(() => !!release);
      const toggle = state().setLiveInteractionConfig("sn-1", { autoInteract: true });
      const limit = state().setLiveInteractionConfig("sn-1", { autoTurnLimit: 7 });
      expect(state().activeTimeline?.scenes[0].interaction.autoTurnLimit).toBe(7);
      release();
      await Promise.all([saving, toggle, limit]);
    } finally {
      release?.();
      spy.mockRestore();
    }
    for (const timeline of [state().activeTimeline, await loadTimelineFile(PROJECT, STORY_ID)]) {
      expect(timeline?.nodes[1].label).toBe("new");
      expect(timeline?.scenes[0].interaction).toMatchObject({ autoInteract: true, autoTurnLimit: 7 });
    }
  });

  it("does not retarget queued writes to another project with matching story and scene ids", async () => {
    const { loadStoryFile } = await import("../../lib/roleplay/story/store");
    const { story, timeline } = await seedFixtureStory();
    const other = "/second";
    await saveStoryFile(other, story);
    await saveTimelineFile(other, STORY_ID, timeline);
    await saveStoriesIndex(other, { activeStoryId: STORY_ID, order: [STORY_ID] });
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    const replace = fileio.replaceFile;
    let release!: () => void;
    const spy = vi.spyOn(fileio, "replaceFile").mockImplementationOnce(async (from, to) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return replace(from, to);
    });
    try {
      const first = state().setCastModel(SHEN.id, "project-a");
      await flushUntil(() => !!release);
      const pending = state().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "old" });
      await state().loadStories(other);
      await state().setCastModel(SHEN.id, "project-b");
      release();
      await Promise.all([first, pending]);
    } finally {
      release?.();
      spy.mockRestore();
    }
    expect((await loadStoryFile(PROJECT, STORY_ID))?.cast[0].modelId).toBe("project-a");
    for (const result of [state().activeStory, await loadStoryFile(other, STORY_ID)]) {
      expect(result?.meta.sharedKnowledge.premise).toBe("");
      expect(result?.cast[0].modelId).toBe("project-b");
    }
  });

  it.each([false, true])("merges concurrent changes to the same JSON files (reverse=%s)", async (reverse) => {
    const { loadStoryFile, loadTimelineFile } = await import("../../lib/roleplay/story/store");
    await seedFixtureStory();
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    const edits = [
      () => state().updateSceneMeta("sn-1", { premise: "A" }),
      () => state().updateSceneMeta("sn-2", { premise: "B" }),
      () => state().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "shared" }),
      () => state().setCastModel(SHEN.id, "model-a"),
      () => state().updateTimelineNode("tn-2", { summary: "after" }),
      () => state().renameStory(STORY_ID, "renamed"),
      () => state().insertTimelineNode(2, "third"),
    ];
    await Promise.all((reverse ? edits.reverse() : edits).map((edit) => edit()));
    for (const timeline of [state().activeTimeline, await loadTimelineFile(PROJECT, STORY_ID)]) {
      expect(timeline?.scenes.slice(0, 2).map((s) => s.premise)).toEqual(["A", "B"]);
      expect(timeline?.nodes[1].summary).toBe("after");
      expect(timeline?.nodes[2].label).toBe("third");
    }
    for (const story of [state().activeStory, await loadStoryFile(PROJECT, STORY_ID)]) {
      expect(story?.meta.title).toBe("renamed");
      expect(story?.meta.sharedKnowledge.premise).toBe("shared");
      expect(story?.cast[0].modelId).toBe("model-a");
    }
  });

  it("releases a failed story write without publishing it or dropping the queued edit", async () => {
    const { loadStoryFile } = await import("../../lib/roleplay/story/store");
    await seedFixtureStory();
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    const spy = vi.spyOn(fileio, "replaceFile").mockRejectedValueOnce(new Error("disk full"));
    try {
      const failed = state().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "not saved" });
      const queued = state().setCastModel(SHEN.id, "model-b");
      await expect(failed).rejects.toThrow("disk full");
      await queued;
    } finally {
      spy.mockRestore();
    }
    for (const story of [state().activeStory, await loadStoryFile(PROJECT, STORY_ID)]) {
      expect(story?.meta.sharedKnowledge.premise).toBe("");
      expect(story?.cast[0].modelId).toBe("model-b");
    }
  });

  it("enforces causal agentMemory filtering in sn-1 and stamps resolvedInSceneId on revise", async () => {
    await seedFixtureStory();
    let doc = addRecord({ records: [], next: 1 }, {
      kind: "pact", title: "T1 约定", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc;
    doc = addRecord(doc, {
      kind: "event", title: "T2 未来记忆", body: "", subject: null, turn: 1, scene: 2, storySceneId: "sn-2",
    }, 20).doc;
    doc = addRecord(doc, {
      kind: "event", title: "废案记忆", body: "", subject: null, turn: 1, scene: 1, storySceneId: "sn-void",
    }, 30).doc;
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-shen"), "sc-shen", doc);

    let listedTitles: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (args) => {
      const mem = args.toolContext?.agentMemory;
      expect(mem).toBeDefined();
      const visible = await mem!.list();
      listedTitles = visible.map((r) => r.title);
      await mem!.revise("m1", { status: "done" });
      await expect(mem!.revise("m2", { status: "done" })).resolves.toBeNull();
      args.onOutputText?.("我记下了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });

    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => vi.mocked(runAgent).mock.calls.length > 0 && !hasActiveStoryRuns(new Set()));

    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.error).toBeNull();
    expect(listedTitles).toEqual(["T1 约定"]);
    const afterDoc = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-shen"));
    const m1 = afterDoc.records.find((r) => r.id === "m1");
    expect(m1?.status).toBe("done");
    expect(m1?.resolvedInSceneId).toBe("sn-1");
    expect(afterDoc.records.find((r) => r.id === "m2")?.status).toBe("open");
  });

  it("isolates future memory revisions in recall and a backfilled actor's revise result after reload", async () => {
    await seedFixtureStory();
    const path = castMemoryPath(PROJECT, STORY_ID, SHEN.id);
    await saveMemoryDoc(path, SHEN.id, addRecord({ records: [], next: 1 }, {
      kind: "pact", title: "约定", body: "原文", subject: null, turn: 1, scene: 1, storySceneId: "sn-1",
    }, 10).doc);
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    await state().selectScene("sn-2");
    const results: unknown[] = [];
    vi.mocked(runAgent).mockImplementation(async (args) => {
      const memory = args.toolContext!.agentMemory!;
      results.push(await memory.list());
      results.push(await memory.revise("m1", results.length === 1
        ? { status: "done", body: "未来秘密" } : { status: "void" }));
      args.onOutputText?.("好。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await state().pullCastAndSpeak("sn-2", SHEN.id);
    await flushUntil(() => results.length === 2 && !hasActiveStoryRuns(new Set()));
    expect((await loadMemoryDoc(path)).records[0]).toMatchObject({ status: "done", body: "未来秘密" });
    await state().selectScene("sn-1");
    await state().pullCastAndSpeak("sn-1", SHEN.id);
    await flushUntil(() => results.length === 4 && !hasActiveStoryRuns(new Set()));
    expect(results[2]).toMatchObject([{ status: "open", body: "原文" }]);
    expect(results[3]).toMatchObject({ status: "void", body: "原文" });
    expect(JSON.stringify(results.slice(2))).not.toContain("未来秘密");
    expect((await loadMemoryDoc(path)).records[0]).toMatchObject({ status: "done", body: "未来秘密" });
  });

  it("uses visible conversation addresses in memory tools while persisting the original scene and turn", async () => {
    const { timeline } = await seedFixtureStory();
    timeline.scenes[0].castIds = [LIN.id];
    await saveTimelineFile(PROJECT, STORY_ID, timeline);
    const line = {
      index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author",
      visibility: "public", at: 100, text: "仅林晚在场",
    } as const;
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"), renderStoryTranscript(STORY_ID, "sn-1", [line]));
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-2"), renderStoryTranscript(STORY_ID, "sn-2", [
      { ...line, visibility: { only: [LIN.id] }, text: "私密" },
    ]));
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    await state().selectScene("sn-2");
    const results: unknown[] = [];
    vi.mocked(runAgent).mockImplementation(async (args) => {
      const memory = args.toolContext!.agentMemory!;
      if (!results.length) {
        results.push(await memory.add({ kind: "event", title: "钟声", body: "", keys: [], subject: null }));
      } else {
        results.push(await memory.list(), await memory.revise("m1", { body: "两声" }));
        results.push(await args.toolContext!.conversation!.read(1));
      }
      args.onOutputText?.("钟响了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await state().pullCastAndSpeak("sn-2", SHEN.id);
    await flushUntil(() => results.length === 1 && !hasActiveStoryRuns(new Set()));
    expect(results[0]).toMatchObject({ scene: 1, turn: 0 }); // the reply was still pending
    const disk = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, SHEN.id));
    expect(disk.records[0]).toMatchObject({ scene: 2, turn: 2, storySceneId: "sn-2" });
    await state().pullCastAndSpeak("sn-2", SHEN.id);
    await flushUntil(() => results.length === 4 && !hasActiveStoryRuns(new Set()));
    expect(results[1]).toMatchObject([{ scene: 1, turn: 1 }]);
    expect(results[2]).toMatchObject({ scene: 1, turn: 1 });
    expect(results[3]).toMatchObject({ turns: [{ index: 1, text: "钟响了。" }] });
  });

  it("never links a silent actor's note to the next author line or another reply", async () => {
    await seedFixtureStory();
    const { recallTool } = await import("../../lib/roleplay/memoryTools");
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    let recalled = "";
    vi.mocked(runAgent).mockImplementationOnce(async (args) => {
      await args.toolContext!.agentMemory!.add({ kind: "event", title: "无声", body: "", subject: null, keys: [] });
      args.onOutputText?.("[@停顿]");
      return OK_AGENT_RESULT;
    }).mockImplementation(async (args) => {
      recalled = (await recallTool("r", { id: "m1" }, args.toolContext!)).content;
      args.onOutputText?.("好。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await state().pullCastAndSpeak("sn-1", SHEN.id);
    await flushUntil(() => vi.mocked(runAgent).mock.calls.length > 0 && !hasActiveStoryRuns(new Set()));
    expect(state().sceneRuns["sn-1"].turns).toHaveLength(0);
    await state().sendAuthorTurn("sn-1", "这行与记忆无关", { visibility: "public" });
    await state().pullCastAndSpeak("sn-1", SHEN.id);
    await flushUntil(() => Boolean(recalled) && !hasActiveStoryRuns(new Set()));
    expect(recalled).toContain("无声");
    expect(recalled).not.toContain("turn ");
    const path = castMemoryPath(PROJECT, STORY_ID, SHEN.id);
    expect((await loadMemoryDoc(path)).records[0]).toMatchObject({ turn: 0, pendingTurn: 1 });
    await state().rewindScene("sn-1", 1);
    expect((await loadMemoryDoc(path)).records).toHaveLength(0);
  });

  it("binds only this reply's revisions to its actual turn after cast changes interrupt generation", async () => {
    await seedFixtureStory();
    const path = castMemoryPath(PROJECT, STORY_ID, SHEN.id);
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    vi.mocked(runAgent).mockImplementationOnce(async (args) => {
      const memory = args.toolContext!.agentMemory!;
      await memory.add({ kind: "pact", title: "暗号", body: "未定", subject: null, keys: [] });
      await memory.revise("m1", { body: "一声" });
      args.onOutputText?.("就这么定了。\n[@停顿]");
      return OK_AGENT_RESULT;
    }).mockImplementationOnce(async (args) => {
      await args.toolContext!.agentMemory!.revise("m1", { body: "两声" });
      args.onOutputText?.("[@停顿]");
      return OK_AGENT_RESULT;
    }).mockImplementationOnce(async (args) => {
      const memory = args.toolContext!.agentMemory!;
      await memory.revise("m1", { body: "三声" });
      await state().toggleCastInScene("sn-2", LIN.id);
      await memory.revise("m1", { status: "done" });
      await state().toggleCastInScene("sn-2", LIN.id);
      args.onOutputText?.("听到了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    const speak = async (sceneId: string) => {
      const calls = vi.mocked(runAgent).mock.calls.length;
      await state().pullCastAndSpeak(sceneId, SHEN.id);
      await flushUntil(() => vi.mocked(runAgent).mock.calls.length > calls && !hasActiveStoryRuns(new Set()));
      expect(state().sceneRuns[sceneId].error).toBeNull();
    };
    await speak("sn-1");
    await state().selectScene("sn-2");
    await state().sendAuthorTurn("sn-2", "夜深了", { visibility: "public" });
    await speak("sn-2"); // silent edit and the next reply both initially expect turn 2
    await speak("sn-2");
    expect(state().sceneRuns["sn-2"].turns.map(t => t.kind)).toEqual(["director", "system", "system", "dialogue"]);
    const [record] = (await loadMemoryDoc(path)).records;
    expect(record).toMatchObject({ storySceneId: "sn-1", turn: 1, body: "三声", status: "done" });
    expect(record.storyHistory?.edits).toEqual([
      { sceneId: "sn-1", turn: 1, body: "一声" },
      { sceneId: "sn-2", turn: 2, body: "两声", pendingRunId: expect.any(String) },
      { sceneId: "sn-2", turn: 4, body: "三声" },
      { sceneId: "sn-2", turn: 4, status: "done" },
    ]);
    await state().rewindScene("sn-2", 4);
    expect((await loadMemoryDoc(path)).records[0]).toMatchObject({ body: "两声", status: "open" });
    await state().rewindScene("sn-2", 2);
    expect((await loadMemoryDoc(path)).records[0]).toMatchObject({ body: "一声", status: "open" });
  });

  it("reseeds actor history when cached session lastSyncedTurnIndex exceeds transcript maxTurnIndex", async () => {
    const { story, timeline } = await seedFixtureStory();
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"),
      renderStoryTranscript(STORY_ID, "sn-1", [
        {
          index: 1,
          kind: "director",
          actorId: null,
          actorName: "导演",
          controlledBy: "author",
          visibility: "public",
          at: 100,
          text: "重整后的第一轮事实",
        },
      ]),
    );

    const staleSeed = await prepareStorySeededHistory({
      projectPath: PROJECT,
      storyId: STORY_ID,
      scene: timeline.scenes[0],
      timeline,
      shared: story.meta.sharedKnowledge,
      member: SHEN,
      castMap: new Map(story.cast.map((c) => [c.id, c] as const)),
      turns: [],
      loreIndex: {},
      loreBudgetChars: 1000,
      areaBudgetChars: 500,
    });
    staleSeed.meta.lastSyncedTurnIndex = 99; // Out-of-sync future index after manual edit/rewind
    await saveStoryActorSession(PROJECT, STORY_ID, "sn-1", "sc-shen", {
      history: staleSeed.history,
      meta: staleSeed.meta,
    });

    let sawReseededFact = false;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      sawReseededFact = args.messages.some((m) => String(m.content).includes("重整后的第一轮事实"));
      args.onOutputText?.("明白了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });

    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => vi.mocked(runAgent).mock.calls.length > 0 && !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.error).toBeNull();
    expect(sawReseededFact).toBe(true);
  });

  it("aborts in-flight run cleanly on stopSceneRun without mutating turns or leaked state", async () => {
    await seedFixtureStory();
    let resolveBlocked!: () => void;
    let capturedSignal: AbortSignal | undefined;

    vi.mocked(runAgent).mockImplementation(async (args) => {
      capturedSignal = args.signal;
      await new Promise<void>((resolve) => {
        resolveBlocked = resolve;
      });
      args.onOutputText?.("迟到的幽灵输出");
      return OK_AGENT_RESULT;
    });

    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    const pending = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => Boolean(capturedSignal));
    expect(hasActiveStoryRuns(new Set())).toBe(true);

    useStoryRoleplayStore.getState().stopSceneRun("sn-1");
    expect(capturedSignal?.aborted).toBe(true);

    resolveBlocked();
    await pending;
    await flushUntil(() => !hasActiveStoryRuns(new Set()));

    const sn1Run = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(sn1Run?.turns).toEqual([]);
    expect(sn1Run?.runningActorId).toBeNull();
    expect(hasActiveStoryRuns(new Set())).toBe(false);
  });

  it("returns immediately from sendAuthorTurn while actor runs and preserves takeover whisper visibility for taken-over actor", async () => {
    await seedFixtureStory();
    let finishActor!: () => void;
    let actorStarted = false;

    vi.mocked(runAgent).mockImplementation(async (args) => {
      actorStarted = true;
      await new Promise<void>((r) => { finishActor = r; });
      args.onOutputText?.("收到。\n[@停顿]");
      return OK_AGENT_RESULT;
    });

    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-shen" });

    // Author takes over sc-shen and whispers privately to @林晚 -> sc-shen MUST still see its own whisper!
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "@林晚 轻声提醒。", {
      visibility: { only: ["sc-lin"] },
    });

    // Resolved immediately without awaiting actor finish.
    const turnsNow = useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns ?? [];
    expect(turnsNow).toHaveLength(1);
    expect(turnsNow[0].actorId).toBe("sc-shen");
    expect(turnsNow[0].controlledBy).toBe("author");
    expect(turnsNow[0].visibility).not.toBe("public");
    if (turnsNow[0].visibility !== "public") {
      expect(turnsNow[0].visibility.only).toContain("sc-shen");
      expect(turnsNow[0].visibility.only).toContain("sc-lin");
    }
    const spans = derivePresenceSpans(["sc-shen", "sc-lin"], turnsNow);
    expect(isTurnVisibleToActor(turnsNow[0], "sc-shen", spans)).toBe(true);

    await flushUntil(() => actorStarted);
    finishActor();
    await flushUntil(() => useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.runningActorId === null && !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns).toHaveLength(2);
  });

  it("handles sendNarratorTurn rejectAll, repairToolCallPairing, narrator memory wiring, and resolveConn failures", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    vi.mocked(runAgent).mockImplementation(async (args) => {
      await args.toolContext?.agentMemory?.add({
        kind: "note",
        title: "旁白记事本条目",
        body: "雾港时间线分叉。",
        subject: null,
        keys: [],
      });
      args.onOutputText?.("两条支线暂无冲突。");
      return OK_AGENT_RESULT;
    });

    await useStoryRoleplayStore.getState().sendNarratorTurn("检查两条支线");
    expect(useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.error).toBeNull();
    expect(vi.mocked(repairToolCallPairing)).toHaveBeenCalledTimes(1);
    expect(rejectAllSpy).toHaveBeenCalledWith("story narrator ended", expect.any(AbortController));
    expect(files.get(storyNarratorMemoryPath(PROJECT, STORY_ID))).toContain("旁白记事本条目");
    const narrTurns = useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.turns ?? [];
    expect(narrTurns.map((t) => t.speaker)).toEqual(["author", "agent"]);

    // Blank prompt & model unavailable -> returns boolean false.
    await expect(useStoryRoleplayStore.getState().sendNarratorTurn("   ")).resolves.toBe(false);
    aiModels = [];
    vi.mocked(runAgent).mockClear();
    await expect(useStoryRoleplayStore.getState().sendNarratorTurn("再问一句")).resolves.toBe(false);
    expect(runAgent).not.toHaveBeenCalled();
    expect(useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.error).toBeTruthy();
    expect(useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.running).toBe(false);
  });

  it("queues story actor runs behind shared MAX_CONCURRENT_RUNS=3 semaphore until a slot is released", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    expect(tryAcquireRoleplaySlot("solo:r1")).toBe(true);
    expect(tryAcquireRoleplaySlot("solo:r2")).toBe(true);
    expect(tryAcquireRoleplaySlot("solo:r3")).toBe(true);

    let agentRan = false;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      agentRan = true;
      args.onOutputText?.("队列放行了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });

    try {
      await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
      await new Promise((r) => setTimeout(r, 20));
      expect(agentRan).toBe(false);

      releaseRoleplaySlot("solo:r1");
      await flushUntil(() => agentRan && !hasActiveStoryRuns(new Set()));
      expect(agentRan).toBe(true);
    } finally {
      releaseRoleplaySlot("solo:r1");
      releaseRoleplaySlot("solo:r2");
      releaseRoleplaySlot("solo:r3");
      resetRoleplaySlotsForTest();
    }
  });

  it("preserves unloaded scene turns on disk across toggleCastInScene, sendAuthorTurn, and executeActorTurn", async () => {
    await seedFixtureStory();
    // Seed existing Turn 1 on sn-2 BEFORE sn-2 is ever selected/loaded.
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-2"),
      renderStoryTranscript(STORY_ID, "sn-2", [
        {
          index: 1,
          kind: "director",
          actorId: null,
          actorName: "导演",
          controlledBy: "author",
          visibility: "public",
          at: 50,
          text: "钟楼预先落盘的开场白。",
        },
      ]),
    );

    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("我看见开场白了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });

    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    expect(useStoryRoleplayStore.getState().activeSceneId).toBe("sn-1");
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-2"]).toBeUndefined();

    await useStoryRoleplayStore.getState().toggleCastInScene("sn-2", "sc-lin");
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-2", "@沈砚 检查钟摆。", { visibility: "public" });
    await flushUntil(() => vi.mocked(runAgent).mock.calls.length > 0 && !hasActiveStoryRuns(new Set()));

    const sn2Turns = useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns ?? [];
    expect(sn2Turns.map((t) => [t.index, t.kind, t.text])).toEqual([
      [1, "director", "钟楼预先落盘的开场白。"],
      [2, "system", "林晚离开了场景。"],
      [3, "director", "@沈砚 检查钟摆。"],
      [4, "dialogue", "我看见开场白了。"],
    ]);
  });

  it("handles toggleCastInScene pre-turn vs post-turn, aborts leaving actor, and reconciles stance + rewind/discard/settlement", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // Pre-turn toggle in sn-1 mutates castIds directly without emitting a system turn.
    await useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-lin");
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-1")?.castIds).toEqual(["sc-shen"]);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns).toEqual([]);
    await useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-lin");
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-1")?.castIds).toEqual(["sc-shen", "sc-lin"]);

    // Run a turn in sn-1 and another in sn-2 so per-scene contextTraceByTurn isolation is tested.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("我在这一场留下了 trace。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "@沈砚 说话。", { visibility: "public" });
    await flushUntil(() => (useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.length ?? 0) >= 2 && !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextTraceByTurn[2]).toBeDefined();

    // Switching to sn-2 clears active contextTraceByTurn; switching back restores sn-1 trace.
    await useStoryRoleplayStore.getState().selectScene("sn-2");
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextTraceByTurn[2]).toBeUndefined();
    await useStoryRoleplayStore.getState().selectScene("sn-1");
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextTraceByTurn[2]).toBeDefined();

    // Leaving taken-over actor reconciles stance to director and aborts running actor.
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-lin" });
    await useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-lin");
    expect(useStoryRoleplayStore.getState().stance).toEqual({ mode: "director", targetCastId: null });

    let releaseAbortTest!: () => void;
    let runningSignal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      runningSignal = args.signal;
      await new Promise<void>((r) => { releaseAbortTest = r; });
      return OK_AGENT_RESULT;
    });
    const leaveAbortRun = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => Boolean(runningSignal));
    await useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-shen");
    expect(runningSignal?.aborted).toBe(true);
    releaseAbortTest();
    await leaveAbortRun;
    await flushUntil(() => !hasActiveStoryRuns(new Set()));

    // Rewind before turn 2 prunes trace[2] and reconciles stance if needed.
    await useStoryRoleplayStore.getState().rewindScene("sn-1", 2);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns).toHaveLength(1);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextTraceByTurn[2]).toBeUndefined();

    // Re-run a turn on sn-1 then settle sn-1; rewind must reject settled scene cleanly.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("结算前最后一句。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => (useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.length ?? 0) >= 2 && !hasActiveStoryRuns(new Set()));

    const preview = await useStoryRoleplayStore.getState().previewSettlement("sn-1");
    expect(preview).not.toBeNull();
    expect(preview?.drafts[0]?.title).toBe("本场经历总结");
    expect(vi.mocked(runSceneRecap)).toHaveBeenCalledTimes(1);
    await useStoryRoleplayStore.getState().commitSettlement("sn-1", preview!.drafts, preview!.summaryDraft);
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-1")?.status).toBe("settled");

    await useStoryRoleplayStore.getState().rewindScene("sn-1", 1);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns).toHaveLength(2);

    // Discard sn-2 cleanly updates status to discarded.
    await useStoryRoleplayStore.getState().discardScene("sn-2");
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-2")?.status).toBe("discarded");
  });

  it("handles story CRUD, timeline node guard/delete, sharedKnowledge staleness, selectScene race, narrator abortAllScenes, persisted contextHash stale, and private whisper exclusion", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // 1) updateSharedKnowledge marks actorContexts contextStale=true, then refresh + reload persists contextHash.
    await useStoryRoleplayStore.getState().updateSharedKnowledge({
      ...emptySharedKnowledge(),
      premise: "雾港封港令。",
    });
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);
    await useStoryRoleplayStore.getState().refreshActorContext("sc-shen");
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);

    // Simulate generating a turn so actor session with contextHash is saved, then edit sharedKnowledge externally on disk and reload.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("已记住封港令。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => (useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.length ?? 0) === 1 && !hasActiveStoryRuns(new Set()));

    const onDisk = await import("../../lib/roleplay/story/store").then((m) => m.loadStoryFile(PROJECT, STORY_ID));
    await saveStoryFile(PROJECT, {
      ...onDisk!,
      meta: {
        ...onDisk!.meta,
        sharedKnowledge: { ...emptySharedKnowledge(), premise: "港口已解除封锁。" },
      },
    });
    useStoryRoleplayStore.getState().reset();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);

    // 2) Private whisper exclusion: enable heuristic fallback so test proves visibility=private actually blocks sc-lin!
    vi.mocked(runAgent).mockClear();
    await useStoryRoleplayStore.getState().setLiveInteractionConfig("sn-1", { fallbackMode: "heuristic" });
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-shen" });
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "内心独白", { visibility: { only: [] } });
    await new Promise((r) => setTimeout(r, 20));
    expect(runAgent).not.toHaveBeenCalled();
    expect(hasActiveStoryRuns(new Set())).toBe(false);

    // Public takeover turn auto-targets sole remaining AI (sc-lin) and strips self-mention @沈砚.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("我听见你说话了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "@沈砚 我现在怎么看？", { visibility: "public" });
    await flushUntil(() => vi.mocked(runAgent).mock.calls.length > 0 && !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.slice(-1)[0]?.actorId).toBe("sc-lin");
    await useStoryRoleplayStore.getState().setLiveInteractionConfig("sn-1", { fallbackMode: "pause" });

    // 3) selectScene A -> B race: delayed sn-1 transcript read must not overwrite sn-2!
    useStoryRoleplayStore.getState().setStance({ mode: "director", targetCastId: null });
    let finishSn1Read!: (v: string) => void;
    const origRead = fileio.readFile;
    const sn1Path = sceneTranscriptPath(PROJECT, STORY_ID, "sn-1");
    const readSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === sn1Path) {
        return await new Promise<string>((r) => { finishSn1Read = r; });
      }
      return origRead(p);
    });
    try {
      const selA = useStoryRoleplayStore.getState().selectScene("sn-1");
      await flushUntil(() => Boolean(finishSn1Read));
      await useStoryRoleplayStore.getState().selectScene("sn-2");
      finishSn1Read(files.get(sn1Path)!);
      await selA;
    } finally {
      finishSn1Read?.(files.get(sn1Path) ?? "");
      readSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().activeSceneId).toBe("sn-2");

    // 4) renameStory, updateTimelineNode, deleteTimelineNode (guard against deleting last node), deleteStory, and abortAllScenes on narrator.
    await useStoryRoleplayStore.getState().renameStory(STORY_ID, "雾港新版");
    expect(useStoryRoleplayStore.getState().activeStory?.meta.title).toBe("雾港新版");
    await useStoryRoleplayStore.getState().updateTimelineNode("tn-2", { label: "第二夜・变" });
    expect(useStoryRoleplayStore.getState().activeTimeline?.nodes.find((n) => n.id === "tn-2")?.label).toBe("第二夜・变");
    await useStoryRoleplayStore.getState().deleteTimelineNode("tn-2");
    expect(useStoryRoleplayStore.getState().activeTimeline?.nodes.map((n) => n.id)).toEqual(["tn-1"]);
    // Last remaining node cannot be deleted.
    await useStoryRoleplayStore.getState().deleteTimelineNode("tn-1");
    expect(useStoryRoleplayStore.getState().activeTimeline?.nodes.map((n) => n.id)).toEqual(["tn-1"]);

    // Create a second story while running narrator in story 1 -> abortAllScenes clears old narrator running flag.
    let releaseNarrator!: () => void;
    let narratorRunningStarted = false;
    vi.mocked(runAgent).mockImplementation(async () => {
      narratorRunningStarted = true;
      await new Promise<void>((r) => { releaseNarrator = r; });
      return OK_AGENT_RESULT;
    });
    let story2Id: string | null = null;
    try {
      const narrPromise = useStoryRoleplayStore.getState().sendNarratorTurn("阻塞旁白");
      await flushUntil(() => narratorRunningStarted);
      expect(useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.running).toBe(true);

      story2Id = await useStoryRoleplayStore.getState().createStory("第二个故事");
      expect(story2Id).toBeTruthy();
      expect(useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.running).toBe(false);
      releaseNarrator();
      await narrPromise;
    } finally {
      releaseNarrator?.();
    }

    await useStoryRoleplayStore.getState().deleteStory(STORY_ID);
    expect(useStoryRoleplayStore.getState().storiesIndex.order).toEqual([story2Id]);
    expect(useStoryRoleplayStore.getState().narratorRuns[STORY_ID]).toBeUndefined();
  });

  it("handles deleteTimelineNode downstream session & memory cleanup, unloaded stepAutoInteract, serialized toggleCastInScene, and non-clobbering loadSceneAndCastContexts", async () => {
    const { timeline } = await seedFixtureStory();

    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-shen"), "sc-shen", {
      next: 3,
      records: [
        { id: "m1", kind: "event", title: "第二夜新记忆", body: "", subject: null, turn: 1, scene: 2, status: "open", keys: [], updatedAt: 10, storySceneId: "sn-2" },
        { id: "m2", kind: "pact", title: "在第二夜履约的约定", body: "", subject: null, turn: 1, scene: 1, status: "done", keys: [], updatedAt: 20, storySceneId: "sn-1", resolvedInSceneId: "sn-2" },
      ],
    });
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-shen"), JSON.stringify({ v: 1 }));
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-2"),
      renderStoryTranscript(STORY_ID, "sn-2", [
        {
          index: 1, kind: "system", actorId: "sc-lin", actorName: "林晚",
          controlledBy: "author", visibility: "public",
          systemEvent: { type: "leave", actorId: "sc-lin" }, at: 10, text: "林晚离开。",
        },
      ]),
    );

    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // 1) stepAutoInteract on UNLOADED sn-2 reads leave event from disk so departed sc-lin is NOT chosen!
    const spokenActors: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (args) => {
      const sys = String(args.messages[0]?.content ?? "");
      if (sys.includes("谨慎。")) spokenActors.push("sc-lin");
      if (sys.includes("语调冷静。")) spokenActors.push("sc-shen");
      args.onOutputText?.("我独自在钟楼。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().stepAutoInteract("sn-2", 1);
    await flushUntil(() => spokenActors.length === 1 && !hasActiveStoryRuns(new Set()));
    expect(spokenActors).toEqual(["sc-shen"]);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns.length).toBe(2);

    // 2) Overlapping toggleCastInScene on sn-1 never duplicates enter/leave and toggles other scene without clobbering active stance.
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-1"),
      renderStoryTranscript(STORY_ID, "sn-1", [
        { index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author", visibility: "public", at: 1, text: "开场。" },
      ]),
    );
    await useStoryRoleplayStore.getState().selectScene("sn-1");
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-lin" });
    // Toggling sc-lin out of sn-2 while activeSceneId === "sn-1" must NOT clear sn-1's stance!
    await useStoryRoleplayStore.getState().toggleCastInScene("sn-2", "sc-lin");
    expect(useStoryRoleplayStore.getState().stance).toEqual({ mode: "takeover", castId: "sc-lin" });
    // Concurrent toggles on sn-1 serialize cleanly (leave -> enter, not leave -> leave).
    await Promise.all([
      useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-shen"),
      useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-shen"),
    ]);
    const sysEvents = (useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns ?? [])
      .filter((t) => t.kind === "system")
      .map((t) => t.systemEvent?.type);
    expect(sysEvents).toEqual(["leave", "enter"]);

    // 3) deleteTimelineNode("tn-1") drops sn-1 records, deletes downstream sn-2 session, and reloads sn-2 without sn-1 memory.
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-shen"), JSON.stringify({ v: 1 }));
    await useStoryRoleplayStore.getState().deleteTimelineNode("tn-1");
    const afterDelDoc = await loadMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-shen"));
    expect(afterDelDoc.records.map((r) => r.id)).toEqual(["m1"]);
    expect(await loadStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", timeline)).toBeNull();

    // 4) Delayed loadSceneAndCastContexts cannot clobber newer sendAuthorTurn or addCastMemory!
    let finishMemRead!: (v: string) => void;
    const origRead = fileio.readFile;
    const shenMemPath = castMemoryPath(PROJECT, STORY_ID, "sc-shen");
    let holdOnce = true;
    const spyRead = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenMemPath && holdOnce) {
        holdOnce = false;
        return await new Promise<string>((r) => { finishMemRead = r; });
      }
      return origRead(p);
    });
    try {
      const selPromise = useStoryRoleplayStore.getState().selectScene("sn-2");
      await flushUntil(() => Boolean(finishMemRead));
      await useStoryRoleplayStore.getState().sendAuthorTurn("sn-2", "并发期间新消息", { visibility: "public" });
      await useStoryRoleplayStore.getState().addCastMemory("sc-shen", {
        kind: "note", title: "并发新增便签", body: "", subject: null,
      });
      finishMemRead(files.get(shenMemPath)!);
      await selPromise;
    } finally {
      finishMemRead?.(files.get(shenMemPath) ?? "");
      spyRead.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns.some((t) => t.text === "并发期间新消息")).toBe(true);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memory.some((r) => r.title === "并发新增便签")).toBe(true);
  });

  it("enforces per-cast context revision isolation, opts.signal takeover abort, refresh bailout while running, discarded send bailout, and idempotent pullCastAndSpeak", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // 1) Per-cast revision: mutating sc-shen memory concurrently during selectScene keeps sc-shen's memoryStale=true while refreshing sc-lin from disk!
    const shenMemPath = castMemoryPath(PROJECT, STORY_ID, "sc-shen");
    await saveMemoryDoc(shenMemPath, "sc-shen", { next: 1, records: [] });
    await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, "sc-lin"), "sc-lin", {
      next: 2,
      records: [
        { id: "m1", kind: "note", title: "林晚磁盘新记忆", body: "", subject: null, turn: 1, scene: 1, status: "open", keys: [], updatedAt: 10, storySceneId: "sn-1" },
      ],
    });
    const origRead = fileio.readFile;
    let holdShenRead!: (v: string) => void;
    let holdOnce = true;
    const memSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenMemPath && holdOnce) {
        holdOnce = false;
        return await new Promise<string>((r) => { holdShenRead = r; });
      }
      return origRead(p);
    });
    try {
      const selPromise = useStoryRoleplayStore.getState().selectScene("sn-2");
      await flushUntil(() => Boolean(holdShenRead));
      await useStoryRoleplayStore.getState().addCastMemory("sc-shen", {
        kind: "note", title: "仅沈砚并发便签", body: "", subject: null,
      });
      holdShenRead(files.get(shenMemPath) ?? "");
      await selPromise;
    } finally {
      holdShenRead?.(files.get(shenMemPath) ?? "");
      memSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memory.some((r) => r.title === "仅沈砚并发便签")).toBe(true);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memoryStale).toBe(true);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-lin"]?.memory.some((r) => r.title === "林晚磁盘新记忆")).toBe(true);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-lin"]?.memoryStale).toBe(false);

    // 2) Switching to takeover mid-run aborts via opts.signal; refreshCastMemory/refreshActorContext started IDLE bail out cleanly if actor starts running mid-flight.
    await useStoryRoleplayStore.getState().selectScene("sn-1");

    // Seed an idle actor session on disk first so refreshCastMemory/refreshActorContext enter their session path.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("先落盘一条对话。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => !hasActiveStoryRuns(new Set()));

    await useStoryRoleplayStore.getState().addCastMemory("sc-shen", { kind: "note", title: "待刷新记忆", body: "", subject: null });
    await useStoryRoleplayStore.getState().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "新前提待刷新" });
    const shenSessPath = actorSessionPath(PROJECT, STORY_ID, "sn-1", "sc-shen");
    const sessBeforeRefresh = files.get(shenSessPath);
    let releaseSessRead!: (v: string) => void;
    let holdSessOnce = true;
    const sessSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenSessPath && holdSessOnce) {
        holdSessOnce = false;
        return await new Promise<string>((r) => { releaseSessRead = r; });
      }
      return origRead(p);
    });
    try {
      const memRefreshPromise = useStoryRoleplayStore.getState().refreshCastMemory("sc-shen");
      await flushUntil(() => Boolean(releaseSessRead));
      useStoryRoleplayStore.setState((st) => ({
        sceneRuns: {
          ...st.sceneRuns,
          "sn-1": { ...st.sceneRuns["sn-1"]!, runningActorId: "sc-shen" },
        },
      }));
      releaseSessRead(sessBeforeRefresh ?? "");
      await memRefreshPromise;
    } finally {
      releaseSessRead?.(sessBeforeRefresh ?? "");
      sessSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memoryStale).toBe(true);
    expect(files.get(shenSessPath)).toBe(sessBeforeRefresh);

    // Same mid-flight bailout for refreshActorContext when runningActorId flips to castId while waiting inside queueTranscriptWrite.
    const shenPersonaPath = `${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/cast/sc-shen/agent.md`;
    await saveCastPersonaCard(PROJECT, STORY_ID, SHEN, "语调冷静。");
    let releaseCardRead!: (v: string) => void;
    let holdCardOnce = true;
    const cardSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenPersonaPath && holdCardOnce) {
        holdCardOnce = false;
        return await new Promise<string>((r) => { releaseCardRead = r; });
      }
      return origRead(p);
    });
    try {
      useStoryRoleplayStore.setState((st) => ({
        sceneRuns: {
          ...st.sceneRuns,
          "sn-1": { ...st.sceneRuns["sn-1"]!, runningActorId: null },
        },
      }));
      const ctxRefreshPromise = useStoryRoleplayStore.getState().refreshActorContext("sc-shen");
      await flushUntil(() => Boolean(releaseCardRead));
      useStoryRoleplayStore.setState((st) => ({
        sceneRuns: {
          ...st.sceneRuns,
          "sn-1": { ...st.sceneRuns["sn-1"]!, runningActorId: "sc-shen" },
        },
      }));
      releaseCardRead(files.get(shenPersonaPath) ?? "");
      await ctxRefreshPromise;
    } finally {
      releaseCardRead?.(files.get(shenPersonaPath) ?? "");
      cardSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);
    expect(files.get(shenSessPath)).toBe(sessBeforeRefresh);

    let releaseRun!: () => void;
    let sawSignal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      sawSignal = args.signal;
      await new Promise<void>((r) => { releaseRun = r; });
      args.onOutputText?.("被接管后不应落盘。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    useStoryRoleplayStore.setState((st) => ({
      sceneRuns: {
        ...st.sceneRuns,
        "sn-1": { ...st.sceneRuns["sn-1"]!, runningActorId: null },
      },
    }));
    const runPromise = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => Boolean(sawSignal));

    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-shen" });
    expect(sawSignal?.aborted).toBe(true);
    releaseRun();
    await runPromise;
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.some((t) => t.text.includes("被接管后不应落盘"))).toBe(false);

    // 3) Concurrent pullCastAndSpeak on an OFFSTAGE actor is idempotent (exactly 1 enter, 0 leave).
    useStoryRoleplayStore.getState().setStance({ mode: "director", targetCastId: null });
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("平稳回应。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().toggleCastInScene("sn-1", "sc-lin");
    const sysBeforePull = (useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns ?? [])
      .filter((t) => t.kind === "system").length;
    await Promise.all([
      useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-lin"),
      useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-lin"),
    ]);
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    const addedSystemEvents = (useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns ?? [])
      .filter((t) => t.kind === "system")
      .slice(sysBeforePull)
      .map((t) => t.systemEvent?.type);
    expect(addedSystemEvents).toEqual(["enter"]);

    // 4) sendAuthorTurn bails out cleanly if scene is discarded before queued write executes.
    files.set(
      sceneTranscriptPath(PROJECT, STORY_ID, "sn-2"),
      renderStoryTranscript(STORY_ID, "sn-2", [
        { index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author", visibility: "public", at: 1, text: "已有开场。" },
      ]),
    );
    await useStoryRoleplayStore.getState().selectScene("sn-2");
    let releaseSn2Queue!: () => void;
    const sn2Path = sceneTranscriptPath(PROJECT, STORY_ID, "sn-2");
    const origAppend = fileio.appendFile;
    let blockAppendOnce = true;
    const appendSpy = vi.spyOn(fileio, "appendFile").mockImplementation(async (p, text) => {
      if (p === sn2Path && blockAppendOnce) {
        blockAppendOnce = false;
        await new Promise<void>((r) => { releaseSn2Queue = r; });
      }
      return origAppend(p, text);
    });
    try {
      const toggleBusy = useStoryRoleplayStore.getState().toggleCastInScene("sn-2", "sc-lin");
      await flushUntil(() => Boolean(releaseSn2Queue));
      const blockedSend = useStoryRoleplayStore.getState().sendAuthorTurn("sn-2", "弃场后不得写入", { visibility: "public" });
      useStoryRoleplayStore.setState((st) => ({
        activeTimeline: st.activeTimeline
          ? {
              ...st.activeTimeline,
              scenes: st.activeTimeline.scenes.map((s) => (s.id === "sn-2" ? { ...s, status: "discarded" } : s)),
            }
          : st.activeTimeline,
      }));
      releaseSn2Queue();
      await toggleBusy;
      await blockedSend;
    } finally {
      releaseSn2Queue?.();
      appendSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns.some((t) => t.text === "弃场后不得写入")).toBe(false);
    expect(files.get(sn2Path) ?? "").not.toContain("弃场后不得写入");
  });

  it("handles chime-in after takeover abort, settlement downstream abort, selectScene non-clobber, updateSceneMeta guards, recheck race, and sendAuthorTurn stance reconcile", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // 1) requestDirectorChimeIn right after setStance takeover abort (before old runAgent unwinds) still runs queued actor.
    let releaseAbortedShen!: () => void;
    let linSpoke = false;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      const sys = String(args.messages[0]?.content ?? "");
      if (sys.includes("语调冷静。")) {
        await new Promise<void>((r) => { releaseAbortedShen = r; });
        return OK_AGENT_RESULT;
      }
      linSpoke = true;
      args.onOutputText?.("我接替插话了。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    const shenBurst = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => Boolean(releaseAbortedShen));
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-shen" });
    await useStoryRoleplayStore.getState().requestDirectorChimeIn("sn-1", "sc-lin");
    releaseAbortedShen();
    await shenBurst;
    await flushUntil(() => linSpoke && !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.slice(-1)[0]?.text).toBe("我接替插话了。");

    // 2) commitSettlement on sn-1 aborts background running sn-2 and clears sn-2 session without resurrection.
    useStoryRoleplayStore.getState().setStance({ mode: "director", targetCastId: null });
    let releaseSn2Run!: () => void;
    let sn2Signal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      sn2Signal = args.signal;
      await new Promise<void>((r) => { releaseSn2Run = r; });
      args.onOutputText?.("过期下游不应复活。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    files.set(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-shen"), JSON.stringify({ v: 1 }));
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-2", "sc-shen");
    await flushUntil(() => Boolean(sn2Signal));

    const preview = await useStoryRoleplayStore.getState().previewSettlement("sn-1");
    expect(preview).not.toBeNull();
    const settlePromise = useStoryRoleplayStore.getState().commitSettlement("sn-1", preview!.drafts, preview!.summaryDraft);
    expect(sn2Signal?.aborted).toBe(true);
    releaseSn2Run();
    await settlePromise;
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-2", "sc-shen"))).toBe(false);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns.some((t) => t.text.includes("过期下游不应复活"))).toBe(false);

    // 3) updateSceneMeta rejects settled downgrade and discarded mutation.
    await useStoryRoleplayStore.getState().updateSceneMeta("sn-1", { status: "active" });
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-1")?.status).toBe("settled");
    await useStoryRoleplayStore.getState().updateSceneMeta("sn-void", { title: "篡改废场" });
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-void")?.title).toBe("废案场景");

    // 4) selectScene preserves turns loaded/appended into sceneRuns while selectScene's disk read was paused.
    files.set(sceneTranscriptPath(PROJECT, STORY_ID, "sn-2"), renderStoryTranscript(STORY_ID, "sn-2", [
      { index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author", visibility: "public", at: 1, text: "磁盘旧轮" },
    ]));
    useStoryRoleplayStore.setState((st) => {
      const rest = { ...st.sceneRuns };
      delete rest["sn-2"];
      return { sceneRuns: rest };
    });
    const origRead = fileio.readFile;
    const sn2Path = sceneTranscriptPath(PROJECT, STORY_ID, "sn-2");
    let releaseSn2Read!: (v: string) => void;
    let blockSn2Once = true;
    const sn2Spy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === sn2Path && blockSn2Once) {
        blockSn2Once = false;
        return await new Promise<string>((r) => { releaseSn2Read = r; });
      }
      return origRead(p);
    });
    try {
      const selSn2 = useStoryRoleplayStore.getState().selectScene("sn-2");
      await flushUntil(() => Boolean(releaseSn2Read));
      useStoryRoleplayStore.setState((st) => ({
        sceneRuns: {
          ...st.sceneRuns,
          "sn-2": {
            turns: [
              { index: 1, kind: "director", actorId: null, actorName: "导演", controlledBy: "author", visibility: "public", at: 1, text: "磁盘旧轮" },
              { index: 2, kind: "dialogue", actorId: "sc-lin", actorName: "林晚", controlledBy: "agent", visibility: "public", at: 2, text: "并发新增轮次" },
            ],
            loaded: true,
            runningActorId: null,
            streamingText: "",
            error: null,
            pauseReason: "idle",
            awaitingTargetName: null,
            burstCompleted: 0,
            priorityQueue: [],
            directorPlan: null,
            directorPlanLoaded: false,
            directorBusy: "idle",
            directorStreamingText: "",
          },
        },
      }));
      releaseSn2Read(files.get(sn2Path) ?? "");
      await selSn2;
    } finally {
      releaseSn2Read?.(files.get(sn2Path) ?? "");
      sn2Spy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns.map((t) => t.text)).toEqual([
      "磁盘旧轮",
      "并发新增轮次",
    ]);

    // 5) recheckActorContexts in flight does NOT clobber fresher refreshActorContext completion.
    await useStoryRoleplayStore.getState().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "新背景V2" });
    const seedBound = { role: "user" as const, content: "b" };
    const seedMem = { role: "user" as const, content: "m" };
    const seedTurn = { role: "user" as const, content: "t" };
    const baseMeta = createStorySessionMeta("old");
    baseMeta.boundBlock = seedBound;
    baseMeta.memoryBlock = seedMem;
    baseMeta.turnStarts = [seedTurn];
    await saveStoryActorSession(PROJECT, STORY_ID, "sn-2", "sc-shen", {
      history: [{ role: "system", content: "x" }, seedBound, seedMem, seedTurn],
      meta: baseMeta,
    });
    await useStoryRoleplayStore.getState().selectScene("sn-2");
    await useStoryRoleplayStore.getState().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "新背景V3" });
    // Seed a baseline in actorSignatures by running a turn, then trigger race against recheckActorContexts.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("建立基线。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-2", "sc-shen");
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    await useStoryRoleplayStore.getState().updateSharedKnowledge({ ...emptySharedKnowledge(), premise: "新背景V4" });
    const shenPersonaPath = `${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/cast/sc-shen/agent.md`;
    await saveCastPersonaCard(PROJECT, STORY_ID, SHEN, "语调冷静。");
    let holdRecheckOnce = true;
    let releaseRecheckRead!: (v: string) => void;
    const recheckSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenPersonaPath && holdRecheckOnce) {
        holdRecheckOnce = false;
        return await new Promise<string>((r) => { releaseRecheckRead = r; });
      }
      return origRead(p);
    });
    try {
      const recheckP = useStoryRoleplayStore.getState().recheckActorContexts();
      await flushUntil(() => Boolean(releaseRecheckRead));
      await useStoryRoleplayStore.getState().refreshActorContext("sc-shen");
      expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);
      releaseRecheckRead(files.get(shenPersonaPath) ?? "");
      await recheckP;
    } finally {
      releaseRecheckRead?.(files.get(shenPersonaPath) ?? "");
      recheckSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);

    // 6) Queued sendAuthorTurn reconciles stale takeover stance if queued toggleCastInScene removes that actor first.
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-lin" });
    const toggleLeaveP = useStoryRoleplayStore.getState().toggleCastInScene("sn-2", "sc-lin");
    const authorSendP = useStoryRoleplayStore.getState().sendAuthorTurn("sn-2", "离场后的导演指挥", { visibility: "public" });
    await Promise.all([toggleLeaveP, authorSendP]);
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    const authoredTurn = useStoryRoleplayStore.getState().sceneRuns["sn-2"]?.turns.find((t) => t.text === "离场后的导演指挥");
    expect(authoredTurn?.kind).toBe("director");
    expect(authoredTurn?.actorId).toBeNull();
  });

  it("covers Pass 6 fixes: mid-append abort turn sync, awaiting-player suppresses relaunch, updateSceneMeta lock guard, seed rev isolation, and abort clearing priorityQueue", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // 1) executeActorTurn aborted mid-appendStoryTurn still updates sceneRuns turns (no duplicate turn index) and skips session write.
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("已落盘一轮。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    const origWrite = fileio.writeFile;
    const sn1Path = sceneTranscriptPath(PROJECT, STORY_ID, "sn-1");
    let holdAppendOnce = true;
    let releaseMidAppend!: () => void;
    const writeSpy = vi.spyOn(fileio, "writeFile").mockImplementation(async (p, text) => {
      if (p === sn1Path && holdAppendOnce) {
        holdAppendOnce = false;
        await new Promise<void>((r) => { releaseMidAppend = r; });
      }
      return origWrite(p, text);
    });
    try {
      const pullP = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
      await flushUntil(() => Boolean(releaseMidAppend));
      const authorInterrupt = useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "打断补一句", { visibility: "public" });
      releaseMidAppend();
      await pullP;
      await authorInterrupt;
      await flushUntil(() => !hasActiveStoryRuns(new Set()));
    } finally {
      releaseMidAppend?.();
      writeSpy.mockRestore();
    }
    const sn1Turns = useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns ?? [];
    expect(sn1Turns.map((t) => [t.index, t.text])).toEqual([
      [1, "已落盘一轮。"],
      [2, "打断补一句"],
    ]);
    expect(files.has(actorSessionPath(PROJECT, STORY_ID, "sn-1", "sc-shen"))).toBe(false);

    // 2) startOrchestration pausing with awaiting-player for taken-over sc-shen does NOT relaunch a queued sc-lin chime-in.
    let releaseLinRun!: () => void;
    let linStarted = false;
    let runCount = 0;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      runCount += 1;
      const sys = String(args.messages[0]?.content ?? "");
      if (!linStarted && sys.includes("谨慎。")) {
        linStarted = true;
        await new Promise<void>((r) => { releaseLinRun = r; });
        args.onOutputText?.("轮到林晚。\n[@停顿]");
        return OK_AGENT_RESULT;
      }
      args.onOutputText?.("意外插队发言。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    const linRunP = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-lin");
    await flushUntil(() => linStarted);
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-shen" });
    await useStoryRoleplayStore.getState().requestDirectorChimeIn("sn-1", "sc-shen");
    await useStoryRoleplayStore.getState().requestDirectorChimeIn("sn-1", "sc-lin", "不应被自动重拉");
    try {
      releaseLinRun();
      await linRunP;
      await flushUntil(() => !hasActiveStoryRuns(new Set()));
    } finally {
      releaseLinRun?.();
    }
    expect(runCount).toBe(1);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.pauseReason).toBe("awaiting-player");
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.priorityQueue).toHaveLength(1);
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.some((t) => t.text.includes("意外插队发言"))).toBe(false);

    // 3) setStance takeover abort clears any stale priorityQueue before a subsequent chime-in.
    useStoryRoleplayStore.getState().setStance({ mode: "director", targetCastId: null });
    useStoryRoleplayStore.setState((st) => ({
      sceneRuns: {
        ...st.sceneRuns,
        "sn-1": { ...st.sceneRuns["sn-1"]!, priorityQueue: [] },
      },
    }));
    let releaseFirstLin!: () => void;
    let firstLinRan = false;
    vi.mocked(runAgent).mockImplementation(async (args) => {
      if (!firstLinRan) {
        firstLinRan = true;
        await new Promise<void>((r) => { releaseFirstLin = r; });
        return OK_AGENT_RESULT;
      }
      args.onOutputText?.("仅跑新插话。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    const linAbortTargetP = useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-lin");
    await flushUntil(() =>
      useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.runningActorId === "sc-lin" && Boolean(releaseFirstLin),
    );
    await useStoryRoleplayStore.getState().requestDirectorChimeIn("sn-1", "sc-shen", "过期旧队列");
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.priorityQueue).toHaveLength(1);
    useStoryRoleplayStore.getState().setStance({ mode: "takeover", castId: "sc-lin" });
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.priorityQueue).toEqual([]);
    releaseFirstLin();
    await linAbortTargetP;
    useStoryRoleplayStore.getState().setStance({ mode: "director", targetCastId: null });
    await useStoryRoleplayStore.getState().requestDirectorChimeIn("sn-1", "sc-shen");
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.slice(-1)[0]?.text).toBe("仅跑新插话。");

    // 4) updateSceneMeta queued against discardScene never resurrects a discarded scene in timeline.json OR scene.json.
    useStoryRoleplayStore.getState().setStance({ mode: "director", targetCastId: null });
    const shenMemPath = castMemoryPath(PROJECT, STORY_ID, "sc-shen");
    const origExists = fileio.fileExists;
    const origReplace = fileio.replaceFile;
    let holdDiscardCheck = true;
    let releaseDiscardCheck!: () => void;
    let releaseStaleReplace!: () => void;
    const existsSpy = vi.spyOn(fileio, "fileExists").mockImplementation(async (p) => {
      if (p === shenMemPath && holdDiscardCheck) {
        holdDiscardCheck = false;
        await new Promise<void>((r) => { releaseDiscardCheck = r; });
      }
      return origExists(p);
    });
    const replaceSpy = vi.spyOn(fileio, "replaceFile").mockImplementation(async (from, to) => {
      if (to.endsWith("/timeline.json") && (files.get(from) ?? "").includes("不得复活")) {
        await new Promise<void>((r) => { releaseStaleReplace = r; });
      }
      return origReplace(from, to);
    });
    try {
      const discardP = useStoryRoleplayStore.getState().discardScene("sn-2");
      await flushUntil(() => Boolean(releaseDiscardCheck));
      const staleMetaP = useStoryRoleplayStore.getState().updateSceneMeta("sn-2", { status: "active", title: "不得复活" });
      releaseDiscardCheck();
      await discardP;
      releaseStaleReplace?.();
      await staleMetaP;
    } finally {
      releaseDiscardCheck?.();
      releaseStaleReplace?.();
      existsSpy.mockRestore();
      replaceSpy.mockRestore();
    }
    const storeSn2 = useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-2");
    expect(storeSn2?.status).toBe("discarded");
    expect(storeSn2?.title).toBe("钟楼再会");
    const onDiskTimeline = await import("../../lib/roleplay/story/store").then((m) => m.loadTimelineFile(PROJECT, STORY_ID));
    const diskTlSn2 = onDiskTimeline.scenes.find((s) => s.id === "sn-2");
    expect(diskTlSn2?.status).toBe("discarded");
    expect(diskTlSn2?.title).toBe("钟楼再会");
    const onDiskSceneSn2 = JSON.parse(
      files.get(`${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/scenes/sn-2/scene.json`) ?? "{}",
    ) as { status?: string; title?: string };
    expect(onDiskSceneSn2.status).toBe("discarded");
    expect(onDiskSceneSn2.title).toBe("钟楼再会");

    // 5) Concurrent addCastMemory during prepareStorySeededHistory preserves new memory & memoryStale=true.
    await useStoryRoleplayStore.getState().createScene("tn-1", "并发播种场");
    const freshSceneId = useStoryRoleplayStore.getState().activeSceneId!;
    await useStoryRoleplayStore.getState().toggleCastInScene(freshSceneId, "sc-shen");
    await saveMemoryDoc(shenMemPath, "sc-shen", {
      next: 2,
      records: [
        { id: "m1", kind: "note", title: "播种前旧记事", body: "", subject: null, turn: 1, scene: 1, status: "open", keys: [], updatedAt: 1, storySceneId: "sn-1" },
      ],
    });
    const preAddMemory = files.get(shenMemPath) ?? "";
    let releaseSeedRead!: (v: string) => void;
    let holdSeedOnce = true;
    const origRead = fileio.readFile;
    const seedSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenMemPath && holdSeedOnce) {
        holdSeedOnce = false;
        return await new Promise<string>((r) => { releaseSeedRead = r; });
      }
      return origRead(p);
    });
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("完成并发播种回合。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    try {
      const seedRunP = useStoryRoleplayStore.getState().requestDirectorChimeIn(freshSceneId, "sc-shen");
      await flushUntil(() => Boolean(releaseSeedRead));
      await useStoryRoleplayStore.getState().addCastMemory("sc-shen", { kind: "note", title: "播种期间新增", body: "", subject: null });
      releaseSeedRead(preAddMemory);
      await seedRunP;
      await flushUntil(() => !hasActiveStoryRuns(new Set()));
    } finally {
      releaseSeedRead?.(preAddMemory);
      seedSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memory.some((r) => r.title === "播种期间新增")).toBe(true);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memoryStale).toBe(true);
  });

  it("covers Pass 7 fixes: rewindScene atomic lock commit, discardScene memoryRev bump, background isViewing rev guard, refreshActorContext rev/signature guard, and setLiveInteractionConfig/dismissStaleUpstream lock serialization", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // A) rewindScene + queued sendAuthorTurn never resurrects rewound turn or creates turn-index gaps.
    await useStoryRoleplayStore.getState().setLiveInteractionConfig("sn-1", {
      autoInteract: false,
      fallbackMode: "pause",
    });
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "第一句", { visibility: "public" });
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "第二句", { visibility: "public" });
    await Promise.all([
      useStoryRoleplayStore.getState().rewindScene("sn-1", 2),
      useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "回退后新一句", { visibility: "public" }),
    ]);
    expect(
      useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.turns.map((t) => [t.index, t.text]),
    ).toEqual([
      [1, "第一句"],
      [2, "回退后新一句"],
    ]);
    const parsedRewound = parseStoryTranscript(
      files.get(sceneTranscriptPath(PROJECT, STORY_ID, "sn-1")) ?? "",
    );
    expect(parsedRewound.turns.map((t) => [t.index, t.text])).toEqual([
      [1, "第一句"],
      [2, "回退后新一句"],
    ]);

    // B) discardScene bumps memoryRevByCast so an in-flight sn-1 turn cannot resurrect sn-2's removed record.
    const shenMemPath = castMemoryPath(PROJECT, STORY_ID, "sc-shen");
    await saveMemoryDoc(shenMemPath, "sc-shen", {
      next: 2,
      records: [
        { id: "m1", kind: "note", title: "废场旧记事", body: "", subject: null, turn: 1, scene: 2, status: "open", keys: [], updatedAt: 1, storySceneId: "sn-2" },
      ],
    });
    const preDiscardMem = files.get(shenMemPath) ?? "";
    let holdFirstMemRead = true;
    let releaseStaleMemRead!: (v: string) => void;
    const origRead = fileio.readFile;
    const memReadSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenMemPath && holdFirstMemRead) {
        holdFirstMemRead = false;
        return await new Promise<string>((r) => { releaseStaleMemRead = r; });
      }
      return origRead(p);
    });
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("继续推进。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    try {
      const sn1RunP = useStoryRoleplayStore.getState().requestDirectorChimeIn("sn-1", "sc-shen");
      await flushUntil(() => Boolean(releaseStaleMemRead));
      await useStoryRoleplayStore.getState().discardScene("sn-2");
      releaseStaleMemRead(preDiscardMem);
      await sn1RunP;
      await flushUntil(() => !hasActiveStoryRuns(new Set()));
    } finally {
      releaseStaleMemRead?.(preDiscardMem);
      memReadSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.memory.some((r) => r.title === "废场旧记事")).toBe(false);

    // C) Background executeActorTurn (isViewing === false) does NOT bump staticRevByCast and suppress active scene recheckActorContexts.
    await useStoryRoleplayStore.getState().createScene("tn-2", "前景观察场");
    const fgSceneId = useStoryRoleplayStore.getState().activeSceneId!;
    await useStoryRoleplayStore.getState().toggleCastInScene(fgSceneId, "sc-shen");
    vi.mocked(runAgent).mockImplementation(async (args) => {
      args.onOutputText?.("前景初始场。\n[@停顿]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().requestDirectorChimeIn(fgSceneId, "sc-shen");
    await flushUntil(() => !hasActiveStoryRuns(new Set()));
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);
    // Simulate a pending persona change on disk that has not been refreshed in fgSceneId yet.
    await saveCastPersonaCard(PROJECT, STORY_ID, { ...SHEN, personaInstruction: "磁盘外部新版设定。" }, "磁盘外部新版设定。");
    const shenPersonaPath = `${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/cast/sc-shen/agent.md`;
    let holdRecheckPersonaOnce = true;
    let releaseRecheckPersona!: (v: string) => void;
    const personaSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === shenPersonaPath && holdRecheckPersonaOnce) {
        holdRecheckPersonaOnce = false;
        return await new Promise<string>((r) => { releaseRecheckPersona = r; });
      }
      return origRead(p);
    });
    try {
      const recheckP = useStoryRoleplayStore.getState().recheckActorContexts();
      await flushUntil(() => Boolean(releaseRecheckPersona));
      vi.mocked(runAgent).mockImplementation(async (args) => {
        args.onOutputText?.("背景场首播完成。\n[@停顿]");
        return OK_AGENT_RESULT;
      });
      await useStoryRoleplayStore.getState().createScene("tn-1", "后台竞争场");
      const bgSceneId = useStoryRoleplayStore.getState().activeSceneId!;
      await useStoryRoleplayStore.getState().toggleCastInScene(bgSceneId, "sc-shen");
      await useStoryRoleplayStore.getState().selectScene(fgSceneId);
      const bgRunP = useStoryRoleplayStore.getState().requestDirectorChimeIn(bgSceneId, "sc-shen");
      await bgRunP;
      await flushUntil(() => !hasActiveStoryRuns(new Set()));
      releaseRecheckPersona(files.get(shenPersonaPath) ?? "");
      await recheckP;
    } finally {
      releaseRecheckPersona?.(files.get(shenPersonaPath) ?? "");
      personaSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);

    // D) refreshActorContext does not clear concurrent upsertCastMember's contextStale or poison actorSignatures with v2.
    await useStoryRoleplayStore.getState().selectScene("sn-1");
    await useStoryRoleplayStore.getState().upsertCastMember({ ...SHEN, personaInstruction: "v1 稳定指令。" });
    await useStoryRoleplayStore.getState().refreshActorContext("sc-shen");
    const sn1SessionPath = actorSessionPath(PROJECT, STORY_ID, "sn-1", "sc-shen");
    let holdSessionReadOnce = true;
    let releaseSessionRead!: (v: string) => void;
    const sessionReadSpy = vi.spyOn(fileio, "readFile").mockImplementation(async (p) => {
      if (p === sn1SessionPath && holdSessionReadOnce) {
        holdSessionReadOnce = false;
        return await new Promise<string>((r) => { releaseSessionRead = r; });
      }
      return origRead(p);
    });
    try {
      const refreshP = useStoryRoleplayStore.getState().refreshActorContext("sc-shen");
      await flushUntil(() => Boolean(releaseSessionRead));
      await useStoryRoleplayStore.getState().upsertCastMember({ ...SHEN, personaInstruction: "v2 并发新指令。" });
      releaseSessionRead(files.get(sn1SessionPath) ?? "");
      await refreshP;
    } finally {
      releaseSessionRead?.(files.get(sn1SessionPath) ?? "");
      sessionReadSpy.mockRestore();
    }
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);
    await useStoryRoleplayStore.getState().recheckActorContexts();
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);

    // E) setLiveInteractionConfig queued against discardScene never resurrects, and dismissStaleUpstream serializes & persists.
    await useStoryRoleplayStore.getState().createScene("tn-2", "待作废并发场");
    const liveVsDiscardId = useStoryRoleplayStore.getState().activeSceneId!;
    const origExists = fileio.fileExists;
    let holdLiveDiscardOnce = true;
    let releaseLiveDiscard!: () => void;
    const liveExistsSpy = vi.spyOn(fileio, "fileExists").mockImplementation(async (p) => {
      if (p === shenMemPath && holdLiveDiscardOnce) {
        holdLiveDiscardOnce = false;
        await new Promise<void>((r) => { releaseLiveDiscard = r; });
      }
      return origExists(p);
    });
    try {
      const discardLiveP = useStoryRoleplayStore.getState().discardScene(liveVsDiscardId);
      await flushUntil(() => Boolean(releaseLiveDiscard));
      const cfgP = useStoryRoleplayStore.getState().setLiveInteractionConfig(liveVsDiscardId, { autoTurnLimit: 8 });
      releaseLiveDiscard();
      await Promise.all([discardLiveP, cfgP]);
    } finally {
      releaseLiveDiscard?.();
      liveExistsSpy.mockRestore();
    }
    const afterDiscardTl = await import("../../lib/roleplay/story/store").then((m) => m.loadTimelineFile(PROJECT, STORY_ID));
    expect(afterDiscardTl.scenes.find((s) => s.id === liveVsDiscardId)?.status).toBe("discarded");
    const afterDiscardMeta = JSON.parse(
      files.get(`${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/scenes/${liveVsDiscardId}/scene.json`) ?? "{}",
    ) as { status?: string };
    expect(afterDiscardMeta.status).toBe("discarded");

    const storeMod = await import("../../lib/roleplay/story/store");
    const curTl = useStoryRoleplayStore.getState().activeTimeline!;
    const sn1Marked = { ...curTl.scenes.find((s) => s.id === "sn-1")!, staleUpstream: true };
    const tlWithStale: TimelineFile = {
      ...curTl,
      scenes: curTl.scenes.map((s) => (s.id === "sn-1" ? sn1Marked : s)),
    };
    await storeMod.saveSceneMeta(PROJECT, STORY_ID, sn1Marked);
    await storeMod.saveTimelineFile(PROJECT, STORY_ID, tlWithStale);
    useStoryRoleplayStore.setState({ activeTimeline: tlWithStale });
    await useStoryRoleplayStore.getState().dismissStaleUpstream("sn-1");
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-1")?.staleUpstream).toBe(false);
    const tlAfterDismiss = await storeMod.loadTimelineFile(PROJECT, STORY_ID);
    expect(tlAfterDismiss.scenes.find((s) => s.id === "sn-1")?.staleUpstream).toBeUndefined();
    const metaAfterDismiss = JSON.parse(
      files.get(`${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/scenes/sn-1/scene.json`) ?? "{}",
    ) as { staleUpstream?: boolean };
    expect(metaAfterDismiss.staleUpstream).toBe(false);
  });

  it("setCastModel updates and resets cast modelId without marking contextStale, serializes concurrent writes, and resetAllCastModels resets pinned AI cast", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    const playerId = (await useStoryRoleplayStore.getState().upsertCastMember({
      control: "player",
      name: "陆行舟",
      primaryDirPath: null,
      modelId: null,
      personaInstruction: "旅人。",
    }))!;
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-lin"]?.contextStale).toBe(false);

    // 1. Set custom model on an AI cast member, verify persistence and no contextStale.
    await useStoryRoleplayStore.getState().setCastModel("sc-shen", "claude-sonnet");
    let cast = useStoryRoleplayStore.getState().activeStory!.cast;
    expect(cast.find((c) => c.id === "sc-shen")?.modelId).toBe("claude-sonnet");
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);
    const storeMod = await import("../../lib/roleplay/story/store");
    let diskStory = await storeMod.loadStoryFile(PROJECT, STORY_ID);
    expect(diskStory!.cast.find((c) => c.id === "sc-shen")?.modelId).toBe("claude-sonnet");

    // Reset back to global (null).
    await useStoryRoleplayStore.getState().setCastModel("sc-shen", "   ");
    expect(useStoryRoleplayStore.getState().activeStory!.cast.find((c) => c.id === "sc-shen")?.modelId).toBeNull();
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);

    // 2. Player cast member is a no-op.
    await useStoryRoleplayStore.getState().setCastModel(playerId, "claude-sonnet");
    expect(useStoryRoleplayStore.getState().activeStory!.cast.find((c) => c.id === playerId)?.modelId).toBeNull();

    // 3. Concurrent setCastModel calls on two AI cast members serialize cleanly without clobbering each other.
    const storyPath = `${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/story.json`;
    const origReplace = fileio.replaceFile;
    let holdFirstWrite = true;
    let releaseFirstWrite!: () => void;
    const replaceSpy = vi.spyOn(fileio, "replaceFile").mockImplementation(async (from, to) => {
      if (to === storyPath && holdFirstWrite) {
        holdFirstWrite = false;
        await new Promise<void>((r) => { releaseFirstWrite = r; });
      }
      return origReplace(from, to);
    });
    try {
      const p1 = useStoryRoleplayStore.getState().setCastModel("sc-shen", "model-a");
      await flushUntil(() => Boolean(releaseFirstWrite));
      const p2 = useStoryRoleplayStore.getState().setCastModel("sc-lin", "model-b");
      releaseFirstWrite();
      await Promise.all([p1, p2]);
    } finally {
      releaseFirstWrite?.();
      replaceSpy.mockRestore();
    }
    cast = useStoryRoleplayStore.getState().activeStory!.cast;
    expect(cast.find((c) => c.id === "sc-shen")?.modelId).toBe("model-a");
    expect(cast.find((c) => c.id === "sc-lin")?.modelId).toBe("model-b");
    diskStory = await storeMod.loadStoryFile(PROJECT, STORY_ID);
    expect(diskStory!.cast.find((c) => c.id === "sc-shen")?.modelId).toBe("model-a");
    expect(diskStory!.cast.find((c) => c.id === "sc-lin")?.modelId).toBe("model-b");

    // 4. resetAllCastModels resets all pinned AI cast members without contextStale; second call is a no-op.
    await useStoryRoleplayStore.getState().resetAllCastModels();
    cast = useStoryRoleplayStore.getState().activeStory!.cast;
    expect(cast.find((c) => c.id === "sc-shen")?.modelId).toBeNull();
    expect(cast.find((c) => c.id === "sc-lin")?.modelId).toBeNull();
    expect(cast.find((c) => c.id === playerId)?.modelId).toBeNull();
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);
    expect(useStoryRoleplayStore.getState().actorContexts["sc-lin"]?.contextStale).toBe(false);
    diskStory = await storeMod.loadStoryFile(PROJECT, STORY_ID);
    expect(diskStory!.cast.every((c) => c.modelId === null)).toBe(true);

    const writeCountSpy = vi.spyOn(fileio, "writeFile");
    await useStoryRoleplayStore.getState().resetAllCastModels();
    expect(writeCountSpy).not.toHaveBeenCalled();
    writeCountSpy.mockRestore();
  });

  it("setDirectorModel, setDirectorInstruction, and resetAllCastModels include the built-in Director", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    await useStoryRoleplayStore.getState().setDirectorModel("director-opus");
    await useStoryRoleplayStore.getState().setDirectorInstruction("冷峻克制，注重环境音。");
    expect(useStoryRoleplayStore.getState().activeStory?.meta.director).toEqual({
      modelId: "director-opus",
      instruction: "冷峻克制，注重环境音。",
    });

    const storeMod = await import("../../lib/roleplay/story/store");
    let diskStory = await storeMod.loadStoryFile(PROJECT, STORY_ID);
    expect(diskStory?.meta.director).toEqual({
      modelId: "director-opus",
      instruction: "冷峻克制，注重环境音。",
    });

    // Pin an AI cast member too, then resetAllCastModels resets BOTH director and cast while preserving director.instruction.
    await useStoryRoleplayStore.getState().setCastModel("sc-shen", "model-a");
    await useStoryRoleplayStore.getState().resetAllCastModels();
    expect(useStoryRoleplayStore.getState().activeStory?.meta.director).toEqual({
      modelId: null,
      instruction: "冷峻克制，注重环境音。",
    });
    expect(useStoryRoleplayStore.getState().activeStory?.cast.find((c) => c.id === "sc-shen")?.modelId).toBeNull();
    diskStory = await storeMod.loadStoryFile(PROJECT, STORY_ID);
    expect(diskStory?.meta.director?.modelId).toBeNull();
    expect(diskStory?.meta.director?.instruction).toBe("冷峻克制，注重环境音。");

    // Second call when only director was previously pinned and now both null is a no-op.
    await useStoryRoleplayStore.getState().setDirectorModel("director-only");
    await useStoryRoleplayStore.getState().resetAllCastModels();
    expect(useStoryRoleplayStore.getState().activeStory?.meta.director?.modelId).toBeNull();

    const writeCountSpy = vi.spyOn(fileio, "writeFile");
    await useStoryRoleplayStore.getState().resetAllCastModels();
    expect(writeCountSpy).not.toHaveBeenCalled();
    writeCountSpy.mockRestore();
  });

  it("releases the director controller if the first running-plan save fails", async () => {
    await seedFixtureStory();
    const state = useStoryRoleplayStore.getState;
    await state().loadStories(PROJECT);
    vi.mocked(runStructuredTask).mockResolvedValueOnce(JSON.stringify({
      approach: "开场", beats: [{ kind: "narration", title: "夜", detail: "雨" }],
    }));
    await state().planDirectorProgression("sn-1");
    const spy = vi.spyOn(fileio, "writeFile").mockRejectedValueOnce(new Error("plan unavailable"));
    try {
      await state().approveAndRunDirectorPlan("sn-1");
      expect(hasActiveStoryRuns(new Set())).toBe(false);
      expect(state().sceneRuns["sn-1"]).toMatchObject({
        directorPlan: { status: "paused" }, directorBusy: "idle", error: "plan unavailable",
      });
      expect(streamCompletion).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("orchestrates plan -> edit -> narration/cast-change/interact -> player handoff pause -> manual resume -> rewind -> transition", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    const playerId = (await useStoryRoleplayStore.getState().upsertCastMember({
      control: "player",
      name: "陆行舟",
      primaryDirPath: null,
      modelId: null,
      personaInstruction: "旅人。",
    }))!;

    // 1. Plan progression with user idea -> draft status synced to scene.goal.
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        approach: "先渲染雨夜氛围，再由旅人入场并与沈砚交谈，最后收束转入钟楼。",
        beats: [
          { kind: "narration", title: "雨夜铺陈", detail: "描写码头冷雨" },
          { kind: "cast-change", title: "旅人登台", detail: "旅人踏上木栈道", enterCastIds: [playerId] },
          { kind: "interact", title: "旅人开口", detail: "玩家与沈砚打照面", targetCastIds: [playerId, "sc-shen"], maxTurns: 2 },
          { kind: "transition", title: "转场收束", detail: "前往钟楼" },
        ],
      }),
    );

    await useStoryRoleplayStore.getState().planDirectorProgression("sn-1", "让旅人冒雨赶来接洽");
    let run = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(run.directorPlan?.status).toBe("draft");
    expect(run.directorPlan?.beats).toHaveLength(4);
    expect(useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === "sn-1")?.goal).toBe(
      "让旅人冒雨赶来接洽",
    );

    // 2. User tweaks draft beat title before approving.
    await useStoryRoleplayStore.getState().updateDirectorPlanDraft("sn-1", (cur) => ({
      ...cur,
      beats: cur.beats.map((b, i) => (i === 0 ? { ...b, title: "暴雨压境" } : b)),
    }));
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"].directorPlan?.beats[0].title).toBe("暴雨压境");

    // 3. Approve and execute: narration -> cast-change (enter player + prose) -> hits interact targeting player -> blocks as blocked-player & pauses!
    vi.mocked(streamCompletion)
      .mockImplementationOnce(async ({ onChunk }) => {
        onChunk?.({ text: "暴雨敲打着港口的灯笼。" });
        return { content: "暴雨敲打着港口的灯笼。", structured: undefined } as never;
      })
      .mockImplementationOnce(async ({ onChunk }) => {
        onChunk?.({ text: "湿透的风衣在码头尽头停下。" });
        return { content: "湿透的风衣在码头尽头停下。", structured: undefined } as never;
      });

    await useStoryRoleplayStore.getState().approveAndRunDirectorPlan("sn-1");
    run = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(run.directorPlan?.status).toBe("paused");
    expect(run.directorPlan?.beats[0].status).toBe("done");
    expect(run.directorPlan?.beats[1].status).toBe("done");
    expect(run.directorPlan?.beats[2].status).toBe("blocked-player");
    expect(run.pauseReason).toBe("awaiting-player");
    expect(run.awaitingTargetName).toBe("陆行舟");

    // Verify AI director turns recorded controlledBy: "agent".
    expect(run.turns.some((t) => t.kind === "director" && t.controlledBy === "agent" && t.text.includes("灯笼"))).toBe(true);

    // 4. Player sends reply -> beat progresses, plan STAYS PAUSED (does NOT auto-resume AI orchestration!).
    useStoryRoleplayStore.getState().setStance({ mode: "player-role", playerCastId: playerId });
    await useStoryRoleplayStore.getState().sendAuthorTurn("sn-1", "我带着信物来了。", { visibility: "public" });
    run = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(run.directorPlan?.status).toBe("paused");
    expect(run.directorPlan?.beats[2].turnsExecuted).toBe(1);
    expect(run.directorPlan?.beats[2].status).toBe("pending");
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();

    // 5. User manually clicks Continue -> finishes interact beat's remaining turn + transition beat!
    vi.mocked(runAgent).mockImplementationOnce(async ({ onOutputText }) => {
      onOutputText?.("让我看看那枚信物。\n[@停顿]");
      return OK_AGENT_RESULT as never;
    });
    vi.mocked(streamCompletion).mockImplementationOnce(async ({ onChunk }) => {
      onChunk?.({ text: "两人转身朝钟楼走去。" });
      return { content: "两人转身朝钟楼走去。", structured: undefined } as never;
    });
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        nextSceneTitle: "钟楼地下室",
        nextScenePremise: "雨水顺着台阶往下淌，信物在暗处微光闪烁。",
        suggestedCastIds: ["sc-shen", playerId],
        suggestSettleCurrent: true,
      }),
    );

    await useStoryRoleplayStore.getState().resumeDirectorPlan("sn-1");
    run = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(run.directorPlan?.status).toBe("completed");
    expect(run.pauseReason).toBe("idle");
    expect(run.awaitingTargetName).toBeNull();
    expect(run.burstCompleted).toBe(0);
    expect(run.directorPlan?.beats.every((b) => b.status === "done")).toBe(true);
    expect(run.directorPlan?.transitionSuggestion).toEqual({
      nextSceneTitle: "钟楼地下室",
      nextScenePremise: "雨水顺着台阶往下淌，信物在暗处微光闪烁。",
      suggestedCastIds: ["sc-shen", playerId],
      suggestSettleCurrent: true,
    });

    // 6. Rewind before last transition turn rolls back the transition beat and clears suggestion.
    const transTurnIdx = run.directorPlan!.beats[3].producedTurnIndices![0];
    await useStoryRoleplayStore.getState().rewindScene("sn-1", transTurnIdx);
    run = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(run.directorPlan?.status).toBe("paused");
    expect(run.directorPlan?.beats[3].status).toBe("pending");
    expect(run.directorPlan?.transitionSuggestion ?? null).toBeNull();

    // 7. Redraft after rewind, then apply author edits concurrently with setCastModel.
    vi.mocked(streamCompletion).mockImplementationOnce(async ({ onChunk }) => {
      onChunk?.({ text: "两人抵达钟楼。" });
      return { content: "两人抵达钟楼。" } as never;
    });
    vi.mocked(runStructuredTask).mockResolvedValueOnce(JSON.stringify({
      nextSceneTitle: "钟楼", nextScenePremise: "抵达楼下。",
      suggestedCastIds: ["sc-shen", playerId], suggestSettleCurrent: true,
    }));
    await useStoryRoleplayStore.getState().resumeDirectorPlan("sn-1");
    const [nextSceneId] = await Promise.all([
      useStoryRoleplayStore.getState().applyTransitionSuggestion("sn-1", {
        nextSceneTitle: "钟楼密室",
        nextScenePremise: "门锁咔哒作响。",
        suggestedCastIds: ["sc-shen"],
        suggestSettleCurrent: false,
      }),
      useStoryRoleplayStore.getState().setCastModel("sc-shen", "model-concurrent"),
    ]);
    expect(nextSceneId).toBeTruthy();
    expect(useStoryRoleplayStore.getState().activeSceneId).toBe(nextSceneId);
    expect(useStoryRoleplayStore.getState().activeStory?.cast.find((c) => c.id === "sc-shen")?.modelId).toBe(
      "model-concurrent",
    );
    expect(useStoryRoleplayStore.getState().sceneRuns[nextSceneId!]?.loaded).toBe(true);
    expect(useStoryRoleplayStore.getState().sceneRuns[nextSceneId!]?.directorPlanLoaded).toBe(true);
    const nextScene = useStoryRoleplayStore.getState().activeTimeline?.scenes.find((s) => s.id === nextSceneId);
    expect(nextScene?.title).toBe("钟楼密室");
    expect(nextScene?.premise).toBe("门锁咔哒作响。");
    expect(nextScene?.castIds).toEqual(["sc-shen"]);
  });

  it("handles clear-during-run without resurrection, superseding narration ownership, actor error pausing on interact beat, and serialized selectScene + setCastModel", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);
    const storeMod = await import("../../lib/roleplay/story/store");

    // 1. clearDirectorPlan mid-execution must not allow the unwinding runner to resurrect directorPlan.
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        approach: "测试中断清理",
        beats: [{ kind: "narration", title: "雨夜", detail: "细雨" }],
      }),
    );
    await useStoryRoleplayStore.getState().planDirectorProgression("sn-1");

    let releaseFirstStream!: () => void;
    vi.mocked(streamCompletion).mockImplementationOnce(async ({ signal }) => {
      await new Promise<void>((resolve) => {
        releaseFirstStream = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new DOMException("Aborted", "AbortError");
    });

    const execPromise = useStoryRoleplayStore.getState().approveAndRunDirectorPlan("sn-1");
    await flushUntil(() => Boolean(releaseFirstStream));
    await useStoryRoleplayStore.getState().clearDirectorPlan("sn-1");
    releaseFirstStream();
    await execPromise;
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.directorPlan).toBeNull();
    expect(await storeMod.loadDirectorPlan(PROJECT, STORY_ID, "sn-1")).toBeNull();

    // 2. Superseding writeDirectorNarration must not have its live directorBusy wiped by the superseded run's finally.
    let releaseN1!: () => void;
    let releaseN2!: () => void;
    vi.mocked(streamCompletion)
      .mockImplementationOnce(async ({ signal }) => {
        await new Promise<void>((resolve) => {
          releaseN1 = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new DOMException("Aborted", "AbortError");
      })
      .mockImplementationOnce(async ({ onChunk }) => {
        await new Promise<void>((resolve) => { releaseN2 = resolve; });
        onChunk?.({ text: "第二次旁白落定。" });
        return { content: "第二次旁白落定。", structured: undefined } as never;
      });

    const pN1 = useStoryRoleplayStore.getState().writeDirectorNarration("sn-1");
    await flushUntil(() => Boolean(releaseN1));
    const pN2 = useStoryRoleplayStore.getState().writeDirectorNarration("sn-1");
    await flushUntil(() => Boolean(releaseN2));
    releaseN1();
    await pN1;
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.directorBusy).toBe("narrating");
    releaseN2();
    await pN2;
    expect(useStoryRoleplayStore.getState().sceneRuns["sn-1"]?.directorBusy).toBe("idle");

    // 3. Actor failure during interact beat pauses plan with beat kept pending instead of marking done.
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        approach: "失败保护",
        beats: [
          { kind: "interact", title: "双人对手", detail: "核对线索", targetCastIds: ["sc-shen"], maxTurns: 2 },
          { kind: "narration", title: "后续", detail: "收尾" },
        ],
      }),
    );
    await useStoryRoleplayStore.getState().planDirectorProgression("sn-1");
    vi.mocked(runAgent).mockRejectedValueOnce(new Error("upstream 502"));
    await useStoryRoleplayStore.getState().approveAndRunDirectorPlan("sn-1");
    const runAfterFail = useStoryRoleplayStore.getState().sceneRuns["sn-1"];
    expect(runAfterFail.error).toContain("upstream 502");
    expect(runAfterFail.directorPlan?.status).toBe("paused");
    expect(runAfterFail.directorPlan?.beats[0].status).toBe("pending");
    expect(runAfterFail.directorPlan?.beats[1].status).toBe("pending");

    // 4. selectScene and concurrent setCastModel serialize writes without clobbering story.json.
    const storyPath = `${PROJECT}/.ai-writer/roleplay/stories/${STORY_ID}/story.json`;
    const origReplace = fileio.replaceFile;
    let holdSelectWrite = true;
    let releaseSelectWrite!: () => void;
    const replaceSpy = vi.spyOn(fileio, "replaceFile").mockImplementation(async (from, to) => {
      if (to === storyPath && holdSelectWrite) {
        holdSelectWrite = false;
        await new Promise<void>((r) => { releaseSelectWrite = r; });
      }
      return origReplace(from, to);
    });
    try {
      const pSel = useStoryRoleplayStore.getState().selectScene("sn-2");
      await flushUntil(() => Boolean(releaseSelectWrite));
      const pModel = useStoryRoleplayStore.getState().setCastModel("sc-shen", "model-after-switch");
      releaseSelectWrite();
      await Promise.all([pSel, pModel]);
    } finally {
      releaseSelectWrite?.();
      replaceSpy.mockRestore();
    }
    const diskStory = await storeMod.loadStoryFile(PROJECT, STORY_ID);
    expect(diskStory?.meta.activeSceneId).toBe("sn-2");
    expect(diskStory?.cast.find((c) => c.id === "sc-shen")?.modelId).toBe("model-after-switch");
  });

  it("never leaks beat.detail when directorCue is absent, delivers directorCue once per AI actor, and propagates scene premise changes via contextStale + refresh", async () => {
    await seedFixtureStory();
    await useStoryRoleplayStore.getState().loadStories(PROJECT);

    // 0. Editing premise before any actor session is seeded must NOT raise a false-positive contextStale banner.
    await useStoryRoleplayStore.getState().updateSceneMeta("sn-1", { premise: "细雨初停" });
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);

    // 1. Interact beat without directorCue must NOT inject omniscient beat.detail into runAgent.
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        approach: "隐私隔离",
        beats: [
          {
            kind: "interact",
            title: "暗中试探",
            detail: "SECRET_OMNISCIENT_BEAT_DETAIL",
            targetCastIds: ["sc-shen", "sc-lin"],
            maxTurns: 2,
          },
        ],
      }),
    );
    await useStoryRoleplayStore.getState().planDirectorProgression("sn-1");
    const seenMessagesNoCue: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (args) => {
      seenMessagesNoCue.push(args.messages.map((m) => String(m.content)).join("\n"));
      args.onOutputText?.("我先听你说。\n[@林晚]");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().approveAndRunDirectorPlan("sn-1");
    expect(seenMessagesNoCue.length).toBeGreaterThanOrEqual(1);
    for (const msg of seenMessagesNoCue) {
      expect(msg).not.toContain("SECRET_OMNISCIENT_BEAT_DETAIL");
    }

    // 2. Interact beat WITH directorCue delivers it once to each distinct AI actor even when targetCastIds is empty.
    vi.mocked(runAgent).mockClear();
    const callsWithCue: Array<{ full: string; lastUser: string }> = [];
    await useStoryRoleplayStore.getState().clearDirectorPlan("sn-1");
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        approach: "角色提示分发",
        beats: [
          {
            kind: "interact",
            title: "无指定焦点互动",
            detail: "OMNISCIENT_ONLY_NOTE",
            directorCue: "围绕雾夜异响展开对话",
            maxTurns: 3,
          },
        ],
      }),
    );
    await useStoryRoleplayStore.getState().planDirectorProgression("sn-1");
    vi.mocked(runAgent).mockImplementation(async (args) => {
      const full = args.messages.map((m) => String(m.content)).join("\n");
      const lastUser = String(args.messages.filter((m) => m.role === "user").slice(-1)[0]?.content ?? "");
      callsWithCue.push({ full, lastUser });
      args.onOutputText?.("听见钟声了吗？");
      return OK_AGENT_RESULT;
    });
    await useStoryRoleplayStore.getState().approveAndRunDirectorPlan("sn-1");
    expect(callsWithCue).toHaveLength(3);
    expect(callsWithCue[0].lastUser).toContain("【导演侧提示】围绕雾夜异响展开对话");
    expect(callsWithCue[0].full).not.toContain("OMNISCIENT_ONLY_NOTE");
    expect(callsWithCue[1].lastUser).toContain("【导演侧提示】围绕雾夜异响展开对话");
    expect(callsWithCue[1].full).not.toContain("OMNISCIENT_ONLY_NOTE");
    expect(callsWithCue[2].lastUser).not.toContain("【导演侧提示】");
    expect(callsWithCue[2].full).not.toContain("OMNISCIENT_ONLY_NOTE");

    // 3. Updating scene premise marks AI cast contextStale=true; refreshActorContext writes new premise into history[0].
    await useStoryRoleplayStore.getState().updateSceneMeta("sn-1", { premise: "暴雨转急，码头灯火熄灭" });
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(true);
    await useStoryRoleplayStore.getState().refreshActorContext("sc-shen");
    expect(useStoryRoleplayStore.getState().actorContexts["sc-shen"]?.contextStale).toBe(false);
    const refreshedSession = await loadStoryActorSession(
      PROJECT,
      STORY_ID,
      "sn-1",
      "sc-shen",
      useStoryRoleplayStore.getState().activeTimeline!,
    );
    expect(String(refreshedSession?.history[0]?.content ?? "")).toContain("暴雨转急，码头灯火熄灭");
  });
});

describe("story rewind snapshots", () => {
  const state = useStoryRoleplayStore.getState;
  const transcript = sceneTranscriptPath(PROJECT, STORY_ID, "sn-1");
  const firstMemory = castMemoryPath(PROJECT, STORY_ID, SHEN.id);
  const lastMemory = castMemoryPath(PROJECT, STORY_ID, LIN.id);

  async function fixture() {
    await seedFixtureStory();
    const { sceneSummaryPath, sceneDirectorPlanPath } = await import("../../lib/roleplay/story/store");
    const summary = sceneSummaryPath(PROJECT, STORY_ID, "sn-1");
    const plan = sceneDirectorPlanPath(PROJECT, STORY_ID, "sn-1");
    files.set(transcript, renderStoryTranscript(STORY_ID, "sn-1", [1, 2, 3].map((index) => ({
      index, kind: "director", actorId: null, actorName: "导演",
      controlledBy: "author", visibility: "public", at: 120, text: `line${index}`,
    }))));
    for (const member of [SHEN, LIN]) {
      const doc = addRecord({ records: [], next: 1 }, {
        kind: "pact", title: "第三轮约定", body: "", subject: null, turn: 3, scene: 1, storySceneId: "sn-1",
      }, 10).doc;
      await saveMemoryDoc(castMemoryPath(PROJECT, STORY_ID, member.id), member.id, doc);
    }
    files.set(summary, "第三轮的内容");
    files.set(plan, JSON.stringify({
      status: "completed",
      beats: [{ kind: "narration", title: "终幕", status: "done", producedTurnIndices: [3] }],
    }));
    await state().loadStories(PROJECT);
    const originals = new Map([transcript, firstMemory, lastMemory, summary, plan].map(p => [p, files.get(p)]));
    const assertUnchanged = () => {
      for (const [path, text] of originals) expect(files.get(path), path).toBe(text);
      expect(state().sceneRuns["sn-1"].turns).toHaveLength(3);
      expect(state().sceneRuns["sn-1"].directorPlan?.beats[0].status).toBe("done");
      expect(state().actorContexts[SHEN.id].memory).toHaveLength(1);
    };
    return { plan, summary, assertUnchanged };
  }

  it("invalidates a standalone transition on an existing plan before a queued apply can use it", async () => {
    const { plan } = await fixture();
    const suggestion = {
      nextSceneTitle: "钟楼", nextScenePremise: "雨停了。",
      suggestedCastIds: [SHEN.id], suggestSettleCurrent: false,
    };
    vi.mocked(streamCompletion).mockImplementationOnce(async ({ onChunk }) => {
      onChunk?.({ text: "雨停了。" });
      return { content: "雨停了。" } as never;
    });
    vi.mocked(runStructuredTask).mockResolvedValueOnce(JSON.stringify(suggestion));
    await state().draftSceneTransition("sn-1");
    const run = state().sceneRuns["sn-1"];
    expect(run.turns[3].text).toBe("雨停了。");
    expect(run.directorPlan?.transitionSuggestion).toEqual(suggestion);
    expect(run.directorPlan?.beats.map(b => b.kind)).toEqual(["narration"]);
    const timeline = state().activeTimeline;
    const [, next] = await Promise.all([
      state().rewindScene("sn-1", 4),
      state().applyTransitionSuggestion("sn-1", { ...suggestion, nextSceneTitle: "钟楼密室" }),
    ]);
    expect(next).toBeNull();
    expect(state().activeSceneId).toBe("sn-1");
    expect(state().activeTimeline).toEqual(timeline);
    expect(state().sceneRuns["sn-1"].turns).toHaveLength(3);
    expect(state().sceneRuns["sn-1"].directorPlan).toMatchObject({
      beats: run.directorPlan!.beats, status: "completed", transitionSuggestion: null,
    });
    expect(JSON.parse(files.get(plan)!).transitionSuggestion).toBeNull();
    state().reset();
    await state().loadStories(PROJECT);
    expect(state().sceneRuns["sn-1"].directorPlan?.beats).toEqual(run.directorPlan!.beats);
    expect(state().sceneRuns["sn-1"].directorPlan?.transitionSuggestion).toBeUndefined();
    expect(await state().applyTransitionSuggestion("sn-1", suggestion)).toBeNull();
  });

  async function suggestionOnlyFixture() {
    const { plan } = await fixture();
    files.set(plan, JSON.stringify({ beats: [], transitionSuggestion: { nextSceneTitle: "钟楼" } }));
    state().reset();
    await state().loadStories(PROJECT);
    const suggestion = state().sceneRuns["sn-1"].directorPlan?.transitionSuggestion;
    expect(suggestion?.nextSceneTitle).toBe("钟楼");
    return { plan, suggestion: suggestion! };
  }

  it.each(["dismiss", "apply", "rewind"])("removes a suggestion-only plan on %s and allows later rewinds", async action => {
    const { plan, suggestion } = await suggestionOnlyFixture();
    if (action === "apply") {
      const next = await state().applyTransitionSuggestion("sn-1", suggestion);
      expect(next).toBeTruthy();
      expect(state().activeSceneId).toBe(next);
      await state().selectScene("sn-1");
    } else if (action === "dismiss") {
      await state().dismissTransitionSuggestion("sn-1");
    } else {
      await state().rewindScene("sn-1", 3);
    }
    expect(files.has(plan)).toBe(false);
    expect(state().sceneRuns["sn-1"].directorPlan).toBeNull();
    state().reset();
    await state().loadStories(PROJECT);
    expect(state().sceneRuns["sn-1"].directorPlan).toBeNull();
    await state().rewindScene("sn-1", 2);
    expect(state().sceneRuns["sn-1"].turns).toHaveLength(1);
  });

  it("keeps the suggestion available if removal fails during dismissal", async () => {
    const { plan, suggestion } = await suggestionOnlyFixture();
    const original = files.get(plan);
    const spy = vi.spyOn(fileio, "removeFile").mockRejectedValueOnce(new Error("plan busy"));
    try {
      await expect(state().dismissTransitionSuggestion("sn-1")).rejects.toThrow("plan busy");
      expect(files.get(plan)).toBe(original);
      expect(state().sceneRuns["sn-1"].directorPlan?.transitionSuggestion).toEqual(suggestion);
      await state().dismissTransitionSuggestion("sn-1");
      expect(files.has(plan)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  const consumedPlan = {
    v: 1, id: "dp-1", sceneId: "sn-1", status: "completed", authorIdea: "", approach: "",
    beats: [], transitionSuggestion: null, createdAt: 100, updatedAt: 101,
  };

  it("backs up and removes an empty plan saved by a previous transition", async () => {
    const { plan } = await fixture();
    const text = JSON.stringify(consumedPlan);
    files.set(plan, text);
    state().reset();
    await state().loadStories(PROJECT);
    await state().rewindScene("sn-1", 3);
    expect(files.has(plan)).toBe(false);
    expect([...files].some(([path, value]) => path.includes("/backups/") && value === text)).toBe(true);
    expect(state().sceneRuns["sn-1"].directorPlan).toBeNull();
    expect(state().sceneRuns["sn-1"].turns).toHaveLength(2);
  });

  it.each([
    { beats: [], transitionSuggestion: null },
    { ...consumedPlan, sceneId: "sn-2" },
    { ...consumedPlan, beats: [{}] },
    { ...consumedPlan, transitionSuggestion: {} },
  ])("does not remove an invalid plan as a consumed transition (%#)", async invalid => {
    const { plan } = await fixture();
    files.set(plan, JSON.stringify(invalid));
    const snapshot = new Map(files);
    await expect(state().rewindScene("sn-1", 3)).rejects.toThrow("Invalid director plan");
    expect(files).toEqual(snapshot);
    expect(state().sceneRuns["sn-1"].turns).toHaveLength(3);
  });

  it("uses the backed-up text as the only transcript read and commits all projections together", async () => {
    const { summary } = await fixture();
    const read = fileio.readFile;
    let reads = 0;
    const spy = vi.spyOn(fileio, "readFile").mockImplementation(async path => {
      if (path === transcript && ++reads > 1) throw new Error("second read failed");
      return read(path);
    });
    try {
      await state().rewindScene("sn-1", 3);
      expect(reads).toBe(1);
      expect(parseStoryTranscript(files.get(transcript)!).turns.map(t => t.text)).toEqual(["line1", "line2"]);
      expect(state().sceneRuns["sn-1"].turns).toHaveLength(2);
      expect(state().sceneRuns["sn-1"].directorPlan?.beats[0].status).toBe("pending");
      expect(state().actorContexts[SHEN.id].memory).toHaveLength(0);
      expect(files.has(summary)).toBe(false);
      expect([...files].filter(([p]) => p.includes("/backups/"))).toHaveLength(5);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not start writing if the transcript is missing or a later snapshot fails", async () => {
    const { plan, assertUnchanged } = await fixture();
    const write = vi.spyOn(fileio, "writeFile");
    const read = fileio.readFile;
    const spy = vi.spyOn(fileio, "readFile").mockImplementation(async path => {
      if (path === plan) throw new Error("plan unavailable");
      return read(path);
    });
    try {
      await expect(state().rewindScene("sn-1", 3)).rejects.toThrow("plan unavailable");
      assertUnchanged();
      files.delete(transcript);
      await expect(state().rewindScene("sn-1", 3)).rejects.toThrow("ENOENT");
      expect(write).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      write.mockRestore();
    }
  });

  it("backs out a rewind when the author edits the director plan during the write", async () => {
    const { plan } = await fixture();
    const before = files.get(transcript);
    const write = fileio.writeFile;
    let edit: Promise<void> | undefined;
    const spy = vi.spyOn(fileio, "writeFile").mockImplementation(async (path, text) => {
      await write(path, text);
      if (path === transcript && !edit) {
        edit = state().updateDirectorPlanDraft("sn-1", p => ({ ...p, approach: "保留终幕" }));
      }
    });
    try {
      await expect(state().rewindScene("sn-1", 3)).rejects.toThrow("Scene changed");
      await edit;
      expect(files.get(transcript)).toBe(before);
      expect(state().sceneRuns["sn-1"].turns).toHaveLength(3);
      expect(state().sceneRuns["sn-1"].directorPlan?.approach).toBe("保留终幕");
      expect(JSON.parse(files.get(plan)!).approach).toBe("保留终幕");
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["memory", "summary", "director plan", "session"])("restores all assets after a %s failure", async failure => {
    const { plan, summary, assertUnchanged } = await fixture();
    const write = fileio.writeFile;
    const remove = fileio.removeFile;
    const replace = fileio.replaceFile;
    let injected = false;
    const writeSpy = vi.spyOn(fileio, "writeFile").mockImplementation(async (path, text) => {
      if (failure === "memory" && path === lastMemory && !injected) {
        injected = true;
        files.set(path, "partial");
        throw new Error("injected memory error");
      }
      return write(path, text);
    });
    const removeSpy = vi.spyOn(fileio, "removeFile").mockImplementation(async path => {
      if ((failure === "summary" && path === summary) ||
          (failure === "session" && path === actorSessionPath(PROJECT, STORY_ID, "sn-2", SHEN.id))) {
        throw new Error(`injected ${failure} error`);
      }
      return remove(path);
    });
    const replaceSpy = vi.spyOn(fileio, "replaceFile").mockImplementation(async (from, to) => {
      if (failure === "director plan" && to === plan) throw new Error("injected director plan error");
      return replace(from, to);
    });
    try {
      await expect(state().rewindScene("sn-1", 3)).rejects.toThrow(`injected ${failure} error`);
      assertUnchanged();
    } finally {
      writeSpy.mockRestore();
      removeSpy.mockRestore();
      replaceSpy.mockRestore();
    }
  });
});

describe("closed story scenes", () => {
  const state = useStoryRoleplayStore.getState;
  const sceneId = "sn-1";
  const path = sceneTranscriptPath(PROJECT, STORY_ID, sceneId);

  it("blocks further turns, edits and billed work through settlement while preserving existing transitions", async () => {
    const { sceneDirectorPlanPath } = await import("../../lib/roleplay/story/store");
    const { timeline } = await seedFixtureStory();
    const suggestion = {
      nextSceneTitle: "第二幕", nextScenePremise: "钟楼",
      suggestedCastIds: [SHEN.id], suggestSettleCurrent: true,
    };
    const planPath = sceneDirectorPlanPath(PROJECT, STORY_ID, sceneId);
    files.set(planPath, JSON.stringify({
      status: "paused", transitionSuggestion: suggestion,
      beats: [{ kind: "narration", title: "暂停的旧步骤", status: "pending" }],
    }));
    files.set(path, renderStoryTranscript(STORY_ID, sceneId, [{
      index: 1, kind: "dialogue", actorId: SHEN.id, actorName: SHEN.name, controlledBy: "agent",
      visibility: "public", at: 110, text: "最后一句。",
    }]));
    await state().loadStories(PROJECT);
    const preview = await state().previewSettlement(sceneId);
    expect(runSceneRecap).toHaveBeenCalledTimes(1);
    const closing = state().commitSettlement(sceneId, preview!.drafts, preview!.summaryDraft);
    await state().writeDirectorNarration(sceneId);
    await state().requestDirectorChimeIn(sceneId, SHEN.id);
    await closing;
    expect(state().activeTimeline?.scenes[0].status).toBe("settled");
    const snapshot = new Map(files);
    await state().sendAuthorTurn(sceneId, "补一句", { visibility: "public" });
    await state().toggleCastInScene(sceneId, SHEN.id);
    await state().pullCastAndSpeak(sceneId, LIN.id);
    await state().stepAutoInteract(sceneId);
    await state().continueBurst(sceneId);
    await state().setLiveInteractionConfig(sceneId, { autoInteract: true });
    await state().updateSceneMeta(sceneId, { premise: "改写前提" });
    await state().addCastMemory(SHEN.id, { kind: "note", title: "新记录", body: "", subject: null });
    await state().planDirectorProgression(sceneId, "新指令");
    await state().updateDirectorPlanDraft(sceneId, plan => ({ ...plan, approach: "插曲" }));
    await state().approveAndRunDirectorPlan(sceneId);
    await state().resumeDirectorPlan(sceneId);
    await state().skipCurrentDirectorBeat(sceneId);
    await state().clearDirectorPlan(sceneId);
    await state().draftSceneTransition(sceneId);
    expect(await state().previewSettlement(sceneId)).toBeNull();
    expect(await state().previewSettlement("sn-void")).toBeNull();
    expect(files).toEqual(snapshot);
    expect(state().sceneRuns[sceneId]?.turns).toHaveLength(1);
    expect(state().activeTimeline?.scenes[0].interaction).toEqual(timeline.scenes[0].interaction);
    expect(runSceneRecap).toHaveBeenCalledTimes(1);
    expect(runAgent).not.toHaveBeenCalled();
    expect(streamCompletion).not.toHaveBeenCalled();
    expect(runStructuredTask).not.toHaveBeenCalled();

    const nextScene = await state().applyTransitionSuggestion(sceneId, suggestion);
    expect(nextScene).toBeTruthy();
    expect(state().activeSceneId).toBe(nextScene);
    expect(JSON.parse(files.get(planPath)!).transitionSuggestion).toBeNull();
    expect(files.get(path)).toBe(snapshot.get(path));
  });

  it("releases the write guard after a failed settlement", async () => {
    await seedFixtureStory();
    await state().loadStories(PROJECT);
    await expect(state().commitSettlement(sceneId, [{
      castId: SHEN.id, actorName: SHEN.name, skipped: false, skipReason: null, spokenTurns: 1,
      title: "", body: "", keys: [], sinkableCount: 0,
    }], "")).rejects.toThrow("Incomplete recap");
    await state().sendAuthorTurn(sceneId, "继续", { visibility: "public" });
    expect(parseStoryTranscript(files.get(path)!).turns[0].text).toBe("继续");
  });
});
