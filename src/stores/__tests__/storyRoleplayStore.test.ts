import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoreIndex } from "../../lib/lore/model";
import * as fileio from "../../lib/fs/fileio";
import { repairToolCallPairing, runAgent } from "../../lib/agent/runtime";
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
});
