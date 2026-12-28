import { describe, expect, it, vi } from "vitest";

vi.mock("../../../i18n", () => ({
  default: {
    language: "zh-CN",
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === "ai.instructions.roleplay") return `你现在扮演：${opts?.name ?? ""}`;
      if (key === "ai.instructions.roleplaySyntax") return "## 剧本语法";
      if (key === "ai.instructions.roleplayMemory") return "## 记忆隔离";
      if (key === "ai.instructions.chatCompactBlock") return `【摘要】\n${opts?.summary ?? ""}`;
      return (opts?.defaultValue as string) ?? key;
    },
  },
}));

vi.mock("../../../lore/entity", () => ({
  readEntityFile: vi.fn(async (dir: string) =>
    dir.includes("harbor") ? "码头常驻规则：夜间禁航。" : "主角生平正文。",
  ),
}));

vi.mock("../../../context/rag", () => ({
  selectWithNarrativeState: vi.fn(async () => ({ text: "检索命中文本", report: null })),
}));

vi.mock("../../../context/loreSelect", () => ({
  selectLore: vi.fn(async () => ({ text: "旧事回忆文本", report: { entities: [{ dirPath: "/areas/e001", name: "T1旧事" }], budgetChars: 500, usedChars: 20 } })),
}));

vi.mock("../../area", async () => {
  const actual = await vi.importActual<typeof import("../../area")>("../../area");
  return {
    ...actual,
    scanArea: vi.fn(async () => ({
      history: [
        { id: "e001", category: "history", name: "T1旧事", summary: "", aliases: ["码头"], avatarPath: null, collections: [], images: [], dirPath: "/areas/e001", mdFiles: ["index.md"], facets: [] },
        { id: "e002", category: "history", name: "T3未来记忆", summary: "", aliases: ["码头"], avatarPath: null, collections: [], images: [], dirPath: "/areas/e002", mdFiles: ["index.md"], facets: [] },
      ],
    })),
  };
});

vi.mock("../../../fs/fileio", async () => {
  const actual = await vi.importActual<typeof import("../../../fs/fileio")>("../../../fs/fileio");
  return {
    ...actual,
    readFile: vi.fn(async (p: string) => {
      if (p.includes("e001")) return "---\nstorySceneId: \"sn-1\"\n---\n旧事";
      if (p.includes("e002")) return "---\nstorySceneId: \"sn-3\"\n---\n未来";
      return "";
    }),
  };
});

import { buildCompactedHistory, coreDoneFor, planFold } from "../../../agent/compact";
import { selectLore } from "../../../context/loreSelect";
import type { MemoryRecord } from "../../model";
import { buildStorySystemPrompt, createStorySessionMeta, refreshStoryStaticContext, seedStoryActorHistory, seedStoryNarratorHistory } from "../context";
import { injectStoryAreaRecall } from "../run";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryCastMember,
  type StoryScene,
  type TimelineFile,
} from "../model";

const member: StoryCastMember = {
  id: "sc-shen",
  control: "agent",
  name: "沈砚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  modelId: null,
  areaId: "rp-area-1",
  personaInstruction: "语调冷静。",
  createdAt: 1,
  updatedAt: 1,
};

const timeline: TimelineFile = {
  nodes: [
    { id: "tn-1", label: "第一夜", summary: "", status: "settled" },
    { id: "tn-2", label: "第二夜", summary: "", status: "active" },
    { id: "tn-3", label: "第三夜", summary: "", status: "planned" },
  ],
  scenes: [
    {
      id: "sn-1", title: "客栈", timelineNodeId: "tn-1", premise: "", goal: "",
      status: "settled", castIds: ["sc-shen"], interaction: defaultSceneInteraction(), createdAt: 1, updatedAt: 1,
    },
    {
      id: "sn-2", title: "码头", timelineNodeId: "tn-2", premise: "雨夜交锋", goal: "",
      status: "active", castIds: ["sc-shen"], interaction: defaultSceneInteraction(), createdAt: 2, updatedAt: 2,
    },
    {
      id: "sn-2p", title: "灯塔平行", timelineNodeId: "tn-2", premise: "", goal: "",
      status: "active", castIds: ["sc-shen"], interaction: defaultSceneInteraction(), createdAt: 2, updatedAt: 2,
    },
    {
      id: "sn-3", title: "终局", timelineNodeId: "tn-3", premise: "", goal: "",
      status: "draft" as StoryScene["status"], castIds: ["sc-shen"], interaction: defaultSceneInteraction(), createdAt: 3, updatedAt: 3,
    },
  ],
};

describe("story actor context isolation & compaction", () => {
  it("excludes wall clock and player stance from history[0] system prompt while documenting director cues and scene premise", () => {
    const prompt = buildStorySystemPrompt({
      member,
      personaCard: "冷静克制。",
      primaryText: "前任守灯人。",
      shared: { ...emptySharedKnowledge(), premise: "雾港封锁三日。", notes: "不得提及灯塔机关。" },
      scenePremise: "暴雨封锁码头。",
    });
    expect(prompt).toContain("雾港封锁三日。");
    expect(prompt).toContain("不得提及灯塔机关。");
    expect(prompt).toContain("暴雨封锁码头。");
    expect(prompt).toContain("【导演侧提示】");
    expect(prompt).toContain("不是场内台词或已发生的事件");
    expect(prompt).not.toContain("当前时间：");
    expect(prompt).not.toContain("我扮演：");
    expect(prompt).not.toContain("正在代演");
  });

  it("injects only causally earlier story area entries", async () => {
    const meta = createStorySessionMeta("h");
    const history = [{ role: "user" as const, content: "现在在码头" }];
    const res = await injectStoryAreaRecall({
      projectPath: "/proj",
      storyId: "st-1",
      sceneId: "sn-2",
      timeline,
      areaId: "rp-area-1",
      matchText: "码头",
      history,
      meta,
      insertIndex: 0,
      budgetChars: 500,
    });
    expect(res).not.toBeNull();
    const callIdx = vi.mocked(selectLore).mock.calls[0][1];
    expect((callIdx.history ?? []).map((e) => e.id)).toEqual(["e001"]);
  });

  it("keeps shared bound prelude and causal memory across compaction while dropping seedContext and hiding future/parallel records", async () => {
    const memory: MemoryRecord[] = [
      {
        id: "m1", kind: "pact", title: "T1 约定：子时见", body: "", status: "open",
        turn: 2, scene: 1, subject: null, updatedAt: 1, keys: [], storySceneId: "sn-1",
      },
      {
        id: "m2", kind: "event", title: "平行场事件", body: "", status: "open",
        turn: 1, scene: 1, subject: null, updatedAt: 1, keys: [], storySceneId: "sn-2p",
      },
      {
        id: "m3", kind: "event", title: "未来节点剧透", body: "", status: "open",
        turn: 1, scene: 1, subject: null, updatedAt: 1, keys: [], storySceneId: "sn-3",
      },
    ];

    const deltaTurns = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `第 ${i} 段长对话内容 ` + "雾港风云".repeat(40),
    }));

    const harborEntity = {
      id: "harbor",
      category: "locations",
      name: "雾港码头",
      summary: "",
      aliases: [],
      avatarPath: null,
      collections: [],
      images: [],
      dirPath: "/proj/lore/harbor",
      mdFiles: ["index.md"],
      facets: [],
    };

    const seeded = await seedStoryActorHistory({
      member,
      personaCard: "冷静",
      primaryText: "守灯人",
      shared: {
        ...emptySharedKnowledge(),
        premise: "雾港封锁",
        pool: [{ dirPath: harborEntity.dirPath, core: "resident" }],
      },
      scene: timeline.scenes[1],
      timeline,
      presentNames: ["沈砚"],
      loreIndex: { locations: [harborEntity] },
      memory,
      replayMessages: deltaTurns.slice(0, -1),
      deltaMessages: deltaTurns.slice(-1),
      matchText: "雨夜",
      loreBudgetChars: 2000,
    });

    expect(String(seeded.meta.boundBlock?.content ?? "")).toContain("码头常驻规则：夜间禁航。");
    const memText = String(seeded.meta.memoryBlock?.content ?? "");
    expect(memText).toContain("T1 约定：子时见");
    expect(memText).not.toContain("平行场事件");
    expect(memText).not.toContain("未来节点剧透");

    const plan = planFold(seeded.messages, seeded.meta, 500, { force: true });
    expect(plan).not.toBeNull();
    const compacted = buildCompactedHistory(seeded.messages, seeded.meta, plan!, "阶段摘要");
    const joined = compacted.map((m) => String(m.content)).join("\n");
    expect(joined).toContain("雾港封锁");
    expect(joined).toContain("码头常驻规则：夜间禁航。");
    expect(joined).toContain("T1 约定：子时见");
    expect(joined).toContain("雨夜交锋"); // scene.premise lives in history[0] and survives compaction
    expect(joined).not.toContain("检索命中文本"); // seedContext dropped on compaction
  });

  it("refreshes history[0] primary core on static refresh, dedups Windows/POSIX primary paths, and orders narrator scenes by timeline node", async () => {
    const winLoreIndex = {
      characters: [{
        id: "shen",
        category: "characters",
        name: "沈砚",
        summary: "",
        aliases: [],
        avatarPath: null,
        collections: [],
        images: [],
        dirPath: "D:\\book\\lore\\shen",
        mdFiles: ["index.md"],
        facets: [],
      }],
    };
    const seeded = await seedStoryActorHistory({
      member: { ...member, primaryDirPath: "D:/book/lore/shen" },
      personaCard: "旧人设",
      primaryText: "旧主词条",
      shared: { ...emptySharedKnowledge(), premise: "旧背景" },
      scene: timeline.scenes[1],
      timeline,
      presentNames: ["沈砚"],
      loreIndex: winLoreIndex,
      memory: [],
      replayMessages: [],
      deltaMessages: [{ role: "user", content: "开场" }],
      matchText: "码头",
      loreBudgetChars: 2000,
    });
    expect(String(seeded.messages[0].content)).toContain("旧主词条");
    expect(coreDoneFor(seeded.meta, winLoreIndex).has("D:\\book\\lore\\shen")).toBe(true);
    expect(seeded.residentPieces.filter((p) => p.kind === "primary")).toHaveLength(1);

    await refreshStoryStaticContext({
      history: seeded.messages,
      meta: seeded.meta,
      member: { ...member, primaryDirPath: "D:/book/lore/shen" },
      personaCard: "新人设",
      primaryText: "新主词条",
      shared: { ...emptySharedKnowledge(), premise: "新背景" },
      scenePremise: "新本场前提",
      loreIndex: winLoreIndex,
    });
    expect(String(seeded.messages[0].content)).toContain("新背景");
    expect(String(seeded.messages[0].content)).toContain("新本场前提");
    expect(String(seeded.messages[0].content)).toContain("新人设");
    expect(String(seeded.messages[0].content)).toContain("新主词条");
    expect(coreDoneFor(seeded.meta, winLoreIndex).has("D:\\book\\lore\\shen")).toBe(true);
    expect(seeded.meta.contextHash).toBeTruthy();

    const unorderedTimeline: TimelineFile = {
      nodes: [
        { id: "tn-1", label: "第一节点", summary: "", status: "settled" },
        { id: "tn-2", label: "第二节点", summary: "", status: "active" },
      ],
      scenes: [
        { ...timeline.scenes[1], id: "sn-late", timelineNodeId: "tn-2", title: "后场", status: "active" },
        { ...timeline.scenes[0], id: "sn-early", timelineNodeId: "tn-1", title: "前场", status: "settled" },
      ],
    };
    const narratorMsgs = seedStoryNarratorHistory({
      meta: { id: "st-1", title: "雾港", sharedKnowledge: emptySharedKnowledge(), cursorNodeId: "tn-2", activeSceneId: "sn-late", createdAt: 1, updatedAt: 1 },
      cast: [member],
    }, unorderedTimeline);
    const sysText = String(narratorMsgs[0].content);
    expect(sysText.indexOf("sn-early")).toBeLessThan(sysText.indexOf("sn-late"));
  });
});
