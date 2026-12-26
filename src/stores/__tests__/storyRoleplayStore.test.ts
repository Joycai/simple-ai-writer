import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoreIndex } from "../../lib/lore/model";
import { repairToolCallPairing, runAgent } from "../../lib/agent/runtime";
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
import { prepareStorySeededHistory, saveStoryActorSession } from "../../lib/roleplay/story/run";
import {
  castMemoryPath,
  saveStoriesIndex,
  saveStoryFile,
  saveTimelineFile,
  sceneTranscriptPath,
  storyNarratorMemoryPath,
} from "../../lib/roleplay/story/store";
import {
  derivePresenceSpans,
  isTurnVisibleToActor,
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
vi.mock("../../lib/agent/compactRun", () => ({
  summarizeForCompaction: vi.fn(async () => "阶段摘要"),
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

async function flushUntil(pred: () => boolean, maxTicks = 60): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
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

describe("storyRoleplayStore", () => {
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
    expect(vi.mocked(repairToolCallPairing)).toHaveBeenCalled();
    expect(rejectAllSpy).toHaveBeenCalledWith("story narrator ended", expect.any(AbortController));
    expect(files.get(storyNarratorMemoryPath(PROJECT, STORY_ID))).toContain("旁白记事本条目");
    const narrTurns = useStoryRoleplayStore.getState().narratorRuns[STORY_ID]?.turns ?? [];
    expect(narrTurns.map((t) => t.speaker)).toEqual(["author", "agent"]);

    // Model unavailable -> surfaces resolveConn error without running agent.
    aiModels = [];
    vi.mocked(runAgent).mockClear();
    await useStoryRoleplayStore.getState().sendNarratorTurn("再问一句");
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

    await useStoryRoleplayStore.getState().pullCastAndSpeak("sn-1", "sc-shen");
    await flushUntil(() => false, 4);
    expect(agentRan).toBe(false);

    releaseRoleplaySlot("solo:r1");
    await flushUntil(() => agentRan && !hasActiveStoryRuns(new Set()));
    expect(agentRan).toBe(true);

    releaseRoleplaySlot("solo:r2");
    releaseRoleplaySlot("solo:r3");
  });
});
