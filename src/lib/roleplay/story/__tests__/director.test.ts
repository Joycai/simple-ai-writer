import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnOptions } from "../../../ai/conn";

const files = new Map<string, string>();
const dirs = new Set<string>();

vi.mock("../../../fs/fileio", () => ({
  fileExists: vi.fn(async (p: string) => files.has(p) || dirs.has(p)),
  readFile: vi.fn(async (p: string) => {
    const v = files.get(p);
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }),
}));

vi.mock("../../../agent/structured", () => ({
  runStructuredTask: vi.fn(),
}));

vi.mock("../../../ai", () => ({
  streamCompletion: vi.fn(),
}));

import { runStructuredTask } from "../../../agent/structured";
import { streamCompletion } from "../../../ai";
import {
  buildDirectorContext,
  draftTransitionSuggestion,
  planSceneProgression,
  streamDirectorNarration,
} from "../director";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  MAX_AUTO_TURNS,
  MAX_DIRECTOR_BEATS,
  type StoryCastMember,
  type StoryFile,
  type StoryTurn,
  type TimelineFile,
} from "../model";
import { castMemoryPath, sceneSummaryPath } from "../store";

const PROJECT = "/proj";
const STORY_ID = "st-dir";

const SHEN: StoryCastMember = {
  id: "sc-shen",
  control: "agent",
  name: "沈砚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "冷静守灯人。\n第二行设定。",
  createdAt: 1,
  updatedAt: 1,
};

const PLAYER: StoryCastMember = {
  id: "sc-player",
  control: "player",
  name: "旅行者",
  primaryDirPath: null,
  modelId: null,
  areaId: null,
  personaInstruction: "外乡旅人。",
  createdAt: 1,
  updatedAt: 1,
};

const STORY: StoryFile = {
  meta: {
    id: STORY_ID,
    title: "雾港夜话",
    sharedKnowledge: {
      ...emptySharedKnowledge(),
      premise: "雾港封港三日。",
      notes: "钟声九响后禁行。",
    },
    cursorNodeId: "tn-2",
    activeSceneId: "sn-2",
    createdAt: 1,
    updatedAt: 1,
  },
  cast: [SHEN, PLAYER],
};

const TIMELINE: TimelineFile = {
  nodes: [
    { id: "tn-1", label: "第一夜", summary: "", status: "settled" },
    { id: "tn-2", label: "第二夜", summary: "", status: "active" },
    { id: "tn-3", label: "第三夜", summary: "", status: "planned" },
  ],
  scenes: [
    {
      id: "sn-1",
      title: "码头初遇",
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
      id: "sn-discarded",
      title: "废案分支",
      timelineNodeId: "tn-1",
      premise: "",
      goal: "",
      status: "discarded",
      castIds: ["sc-shen"],
      interaction: defaultSceneInteraction(),
      createdAt: 2,
      updatedAt: 2,
    },
    {
      id: "sn-2",
      title: "钟楼对峙",
      timelineNodeId: "tn-2",
      premise: "夜风渐起",
      goal: "让两人追查丢失的铜钥匙",
      status: "active",
      castIds: ["sc-shen"],
      interaction: defaultSceneInteraction(),
      createdAt: 3,
      updatedAt: 3,
    },
    {
      id: "sn-2b",
      title: "同节点平行线",
      timelineNodeId: "tn-2",
      premise: "",
      goal: "",
      status: "settled",
      castIds: ["sc-shen"],
      interaction: defaultSceneInteraction(),
      createdAt: 4,
      updatedAt: 4,
    },
    {
      id: "sn-3",
      title: "未来晨曦",
      timelineNodeId: "tn-3",
      premise: "",
      goal: "",
      status: "draft",
      castIds: ["sc-shen"],
      interaction: defaultSceneInteraction(),
      createdAt: 5,
      updatedAt: 5,
    },
  ],
};

const DUMMY_CONN = {
  provider: { id: "p1", baseUrl: "https://x.invalid", apiStandard: "openai" },
  model: { id: "m1", providerId: "p1", modelId: "m1", type: "text", contextSize: 8000 },
  apiKey: "",
} as unknown as ConnOptions;

beforeEach(() => {
  files.clear();
  dirs.clear();
  vi.clearAllMocks();
});

describe("buildDirectorContext", () => {
  it("includes shared knowledge, upstream summaries, and public turns while strictly isolating private memories, whispers, parallel/future/discarded scenes", async () => {
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-1"), "上游已确认：沈砚在码头捡到断绳。");
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-discarded"), "SECRET_DISCARDED_LEAK");
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-2b"), "SECRET_PARALLEL_LEAK");
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-3"), "SECRET_FUTURE_LEAK");
    files.set(castMemoryPath(PROJECT, STORY_ID, "sc-shen"), "SECRET_PRIVATE_MEMORY_SHEN");

    const turns: StoryTurn[] = [
      {
        index: 1,
        kind: "director",
        actorId: null,
        actorName: "导演",
        controlledBy: "agent",
        visibility: "public",
        at: 10,
        text: "钟楼顶的风把雾吹散了一角。",
      },
      {
        index: 2,
        kind: "dialogue",
        actorId: "sc-shen",
        actorName: "沈砚",
        controlledBy: "agent",
        visibility: { only: ["sc-shen"] },
        at: 11,
        text: "SECRET_PRIVATE_WHISPER_TEXT",
      },
    ];

    const bundle = await buildDirectorContext({
      projectPath: PROJECT,
      story: STORY,
      timeline: TIMELINE,
      scene: TIMELINE.scenes[2], // sn-2
      turns,
    });

    expect(bundle.presentCast.map((c) => c.id)).toEqual(["sc-shen"]);
    expect(bundle.offstageCast.map((c) => c.id)).toEqual(["sc-player"]);
    expect(bundle.summaryText).toContain("雾港封港三日。");
    expect(bundle.summaryText).toContain("上游已确认：沈砚在码头捡到断绳。");
    expect(bundle.summaryText).toContain("钟楼顶的风把雾吹散了一角。");
    expect(bundle.summaryText).not.toContain("SECRET_DISCARDED_LEAK");
    expect(bundle.summaryText).not.toContain("SECRET_PARALLEL_LEAK");
    expect(bundle.summaryText).not.toContain("SECRET_FUTURE_LEAK");
    expect(bundle.summaryText).not.toContain("SECRET_PRIVATE_MEMORY_SHEN");
    expect(bundle.summaryText).not.toContain("SECRET_PRIVATE_WHISPER_TEXT");
  });
});

describe("planSceneProgression", () => {
  it("handles auto-proposal (empty idea) and user-idea decomposition, filters invalid cast IDs, clamps turns, and caps beats", async () => {
    const context = await buildDirectorContext({
      projectPath: PROJECT,
      story: STORY,
      timeline: TIMELINE,
      scene: TIMELINE.scenes[2],
      turns: [],
    });

    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        approach: "先渲染氛围，再安排主角调查钥匙。",
        beats: [
          { kind: "narration", title: "钟声入夜", detail: "描写雾夜与钟声氛围" },
          {
            kind: "cast-change",
            title: "旅人进门",
            detail: "让旅人推门入场",
            enterCastIds: ["sc-player", "sc-invalid"],
          },
          {
            kind: "interact",
            title: "钥匙试探",
            detail: "两人围绕铜钥匙试探交锋",
            targetCastIds: ["sc-shen", "sc-nonexistent"],
            maxTurns: 99,
          },
        ],
      }),
    );

    const plan = await planSceneProgression({
      conn: DUMMY_CONN,
      context,
      authorIdea: "先压低气氛再谈钥匙",
      directorInstruction: "多用听觉细节",
    });

    expect(plan.status).toBe("draft");
    expect(plan.authorIdea).toBe("先压低气氛再谈钥匙");
    expect(plan.beats).toHaveLength(3);
    expect(plan.beats[1].enterCastIds).toEqual(["sc-player"]);
    expect(plan.beats[2].targetCastIds).toEqual(["sc-shen"]);
    expect(plan.beats[2].maxTurns).toBe(MAX_AUTO_TURNS);
    expect(vi.mocked(runStructuredTask).mock.calls[0][0].userContent).toContain("先压低气氛再谈钥匙");

    // Empty idea + over-cap beats (>MAX_DIRECTOR_BEATS) + revision feedback.
    const manyBeats = Array.from({ length: MAX_DIRECTOR_BEATS + 3 }, (_, i) => ({
      kind: "narration",
      title: `步${i + 1}`,
      detail: `细节${i + 1}`,
    }));
    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({ approach: "自动延续", beats: manyBeats }),
    );
    const revised = await planSceneProgression({
      conn: DUMMY_CONN,
      context,
      authorIdea: "",
      revisionFeedback: "精简前两步",
      existingPlan: plan,
    });
    expect(revised.beats).toHaveLength(MAX_DIRECTOR_BEATS);
    expect(vi.mocked(runStructuredTask).mock.calls[1][0].userContent).toContain("精简前两步");

    // Non-object JSON payload is rejected cleanly.
    vi.mocked(runStructuredTask).mockResolvedValueOnce("null");
    await expect(
      planSceneProgression({ conn: DUMMY_CONN, context, authorIdea: "" }),
    ).rejects.toThrow("导演未能生成有效的推进步骤");
  });
});

describe("streamDirectorNarration & draftTransitionSuggestion", () => {
  it("streams prose chunks and filters transition cast suggestions", async () => {
    const context = await buildDirectorContext({
      projectPath: PROJECT,
      story: STORY,
      timeline: TIMELINE,
      scene: TIMELINE.scenes[2],
      turns: [],
    });

    const chunks: string[] = [];
    vi.mocked(streamCompletion).mockImplementationOnce(async ({ onChunk }) => {
      onChunk?.({ text: "雾气贴着石阶" });
      onChunk?.({ text: "缓缓沉落。" });
      return { content: "雾气贴着石阶缓缓沉落。", structured: undefined } as never;
    });

    const prose = await streamDirectorNarration({
      conn: DUMMY_CONN,
      context,
      mode: "narration",
      hint: "加强潮湿感",
      onText: (acc) => chunks.push(acc),
    });

    expect(prose).toBe("雾气贴着石阶缓缓沉落。");
    expect(chunks).toEqual(["雾气贴着石阶", "雾气贴着石阶缓缓沉落。"]);

    vi.mocked(runStructuredTask).mockResolvedValueOnce(
      JSON.stringify({
        nextSceneTitle: "地下钟室",
        nextScenePremise: "顺着石阶下行，潮水声渐近。",
        suggestedCastIds: ["sc-shen", "sc-bogus"],
        suggestSettleCurrent: true,
      }),
    );

    const suggestion = await draftTransitionSuggestion({
      conn: DUMMY_CONN,
      context,
      nextNodeLabel: "第三夜",
    });

    expect(suggestion).toEqual({
      nextSceneTitle: "地下钟室",
      nextScenePremise: "顺着石阶下行，潮水声渐近。",
      suggestedCastIds: ["sc-shen"],
      suggestSettleCurrent: true,
    });
  });
});
