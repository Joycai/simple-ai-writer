import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnOptions } from "../../../ai/conn";
import type { LoreEntity, LoreIndex } from "../../../lore/model";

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
import {
  castMemoryPath,
  sceneSummaryPath,
} from "../store";

const PROJECT = "/proj";
const STORY_ID = "st-dir";
const LORE_SHEN = "/proj/.ai-writer/lore/characters/shen";
const LORE_HARBOR = "/proj/.ai-writer/lore/places/harbor";
const LORE_SECRET_ITEM = "/proj/.ai-writer/lore/items/brass-key";
const LORE_PLAYER = "/proj/.ai-writer/lore/characters/traveler";

function makeEntity(opts: {
  id: string;
  name: string;
  dirPath: string;
  category?: string;
  summary?: string;
  facets?: { file: string; title: string; hidden?: boolean; hiddenNote?: string }[];
}): LoreEntity {
  return {
    id: opts.id,
    name: opts.name,
    category: opts.category ?? "characters",
    dirPath: opts.dirPath,
    aliases: [],
    summary: opts.summary ?? "",
    avatarPath: null,
    collections: [],
    mdFiles: ["index.md", ...(opts.facets ?? []).map((f) => f.file)],
    images: [],
    facets: (opts.facets ?? []).map((f) => ({
      file: f.file,
      title: f.title,
      slot: null,
      keys: [],
      group: null,
      priority: 0,
      mode: "auto" as const,
      charCount: 40,
      ...(f.hidden !== undefined ? { hidden: f.hidden } : {}),
      ...(f.hiddenNote ? { hiddenNote: f.hiddenNote } : {}),
    })),
  };
}

const LONG_SHEN_TAIL = "习惯在雾天擦拭黄铜灯芯并在袖口藏一把应急折叠刻刀，绝不轻信任何未报出灯塔暗号的船夫。";

const SHEN: StoryCastMember = {
  id: "sc-shen",
  control: "agent",
  name: "沈砚",
  primaryDirPath: LORE_SHEN,
  knowledge: {
    mode: "restricted",
    primaryFacets: { "secret.md": "hidden" },
    pool: [{ dirPath: LORE_SECRET_ITEM, core: "resident" }],
  },
  areaId: null,
  modelId: null,
  personaInstruction: `冷静守灯人，说话极简。\n第二行设定：${LONG_SHEN_TAIL}`,
  createdAt: 1,
  updatedAt: 1,
};

const PLAYER: StoryCastMember = {
  id: "sc-player",
  control: "player",
  name: "旅行者",
  primaryDirPath: LORE_PLAYER,
  modelId: null,
  areaId: null,
  personaInstruction: "外乡旅人，来码头寻找失踪的兄长。",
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
  it("gives Director a global view of present cast dossiers, shared lore, and private cues while isolating future/parallel/discarded scenes", async () => {
    const loreIndex: LoreIndex = {
      characters: [
        makeEntity({
          id: "shen",
          name: "沈砚",
          dirPath: LORE_SHEN,
          summary: "雾港守灯人",
          facets: [
            { file: "appearance.md", title: "外貌装束", hidden: false },
            { file: "world-secret.md", title: "守灯人密约", hidden: true, hiddenNote: "仅守灯人知晓，勿主动吐露" },
            { file: "secret.md", title: "秘密身世", hidden: false },
          ],
        }),
        makeEntity({
          id: "traveler",
          name: "旅行者",
          dirPath: LORE_PLAYER,
          summary: "外乡寻亲者",
          facets: [{ file: "offstage-secret.md", title: "场外秘密" }],
        }),
      ],
      places: [
        makeEntity({ id: "harbor", name: "雾港码头", dirPath: LORE_HARBOR, category: "places" }),
      ],
      items: [
        makeEntity({ id: "brass-key", name: "铜钥匙", dirPath: LORE_SECRET_ITEM, category: "items" }),
      ],
    };

    const storyWithShared: StoryFile = {
      ...STORY,
      meta: {
        ...STORY.meta,
        sharedKnowledge: {
          ...STORY.meta.sharedKnowledge,
          pool: [{ dirPath: LORE_HARBOR, core: "resident" }],
        },
      },
    };

    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-1"), "上游已确认：沈砚在码头捡到断绳。");
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-discarded"), "SECRET_DISCARDED_LEAK");
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-2b"), "SECRET_PARALLEL_LEAK");
    files.set(sceneSummaryPath(PROJECT, STORY_ID, "sn-3"), "SECRET_FUTURE_LEAK");

    files.set(
      castMemoryPath(PROJECT, STORY_ID, "sc-shen").replace(/\/memory\.md$/, "/agent.md"),
      `磁盘最新扮演指令：${LONG_SHEN_TAIL}`,
    );
    files.set(`${LORE_SHEN}/index.md`, "---\nname: 沈砚\n---\n三十岁，左眼角有旧疤，长期驻守雾港南灯塔。");
    files.set(`${LORE_SHEN}/appearance.md`, "---\ntitle: 外貌装束\n---\n常穿深蓝油布风衣，指节微茧。");
    files.set(`${LORE_SHEN}/world-secret.md`, "---\ntitle: 守灯人密约\n---\n十年前与老船长立下暗号约定。");
    files.set(`${LORE_SHEN}/secret.md`, "---\ntitle: 秘密身世\n---\n其实是前任港口监督官之子。");
    files.set(`${LORE_HARBOR}/index.md`, "---\nname: 雾港码头\n---\n三面环礁，大雾天能见度不足十步。");
    files.set(`${LORE_SECRET_ITEM}/index.md`, "---\nname: 铜钥匙\n---\n能开启钟楼底层暗门的旧铜匙。");
    files.set(`${LORE_PLAYER}/index.md`, "---\nname: 旅行者\n---\n身穿防水灰斗篷。");
    files.set(`${LORE_PLAYER}/offstage-secret.md`, "---\ntitle: 场外秘密\n---\nOFFSTAGE_FACET_SHOULD_STAY_COMPACT");

    files.set(
      castMemoryPath(PROJECT, STORY_ID, "sc-shen"),
      [
        "<!-- roleplay-memory v1 agent=sc-shen next=5 -->",
        "",
        "## 事件 <!-- event -->",
        "",
        "### [m1] 断绳线索 · open · storyScene=sn-1 · turn 3",
        "确认有人剪断了救生艇缆绳。",
        "",
        "### [m2] 当场察觉异样 · open · storyScene=sn-2 · turn 4",
        "发现门锁内侧有新鲜刮痕。",
        "",
        "### [m3] 未来记忆不泄露 · open · storyScene=sn-3 · turn 9",
        "SECRET_FUTURE_MEMORY_LEAK",
        "",
        "### [m4] 作废传闻 · void · storyScene=sn-1 · turn 2",
        "VOID_MEMORY_OMITTED",
      ].join("\n"),
    );
    files.set(
      castMemoryPath(PROJECT, STORY_ID, "sc-player"),
      [
        "<!-- roleplay-memory v1 agent=sc-player next=2 -->",
        "",
        "## 事件 <!-- event -->",
        "",
        "### [m1] 场外私密记忆 · open · storyScene=sn-1 · turn 1",
        "OFFSTAGE_MEMORY_SHOULD_STAY_COMPACT",
      ].join("\n"),
    );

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
        text: "导演发给沈砚的私密内心线索。",
      },
    ];

    const bundle = await buildDirectorContext({
      projectPath: PROJECT,
      story: storyWithShared,
      timeline: TIMELINE,
      scene: TIMELINE.scenes[2], // sn-2
      turns,
      loreIndex,
      loreScope: null,
    });

    expect(bundle.presentCast.map((c) => c.id)).toEqual(["sc-shen"]);
    expect(bundle.offstageCast.map((c) => c.id)).toEqual(["sc-player"]);

    // Shared knowledge + shared resident lore (frontmatter stripped) + upstream + present dossier + private cues
    expect(bundle.summaryText).toContain("雾港封港三日。");
    expect(bundle.summaryText).toContain("## 雾港码头\n三面环礁，大雾天能见度不足十步。");
    expect(bundle.summaryText).toContain("上游已确认：沈砚在码头捡到断绳。");
    expect(bundle.summaryText).toContain(LONG_SHEN_TAIL);
    expect(bundle.summaryText).toContain("三十岁，左眼角有旧疤，长期驻守雾港南灯塔。");
    expect(bundle.summaryText).toContain("人物分面（外貌装束）：\n常穿深蓝油布风衣，指节微茧。");
    expect(bundle.summaryText).toContain("人物分面（守灯人密约｜隐藏信息：仅导演与知情者掌握，公开场面勿直接泄露；披露提示：仅守灯人知晓，勿主动吐露）：\n十年前与老船长立下暗号约定。");
    expect(bundle.summaryText).toContain("人物分面（秘密身世｜隐藏信息：该角色本人亦不知情，切勿在公开场面或发给该角色的私密提示中泄露）：\n其实是前任港口监督官之子。");
    expect(bundle.summaryText).toContain("## 铜钥匙\n能开启钟楼底层暗门的旧铜匙。");
    expect(bundle.summaryText).toContain("确认有人剪断了救生艇缆绳。");
    expect(bundle.summaryText).toContain("发现门锁内侧有新鲜刮痕。");
    expect(bundle.summaryText).toContain("钟楼顶的风把雾吹散了一角。");
    expect(bundle.summaryText).toContain("[私密·仅 沈砚 可见]");
    expect(bundle.summaryText).toContain("导演发给沈砚的私密内心线索。");
    expect(bundle.summaryText).not.toContain("name: 雾港码头");
    expect(bundle.summaryText).not.toContain("VOID_MEMORY_OMITTED");
    expect(bundle.summaryText).not.toContain("read_lore_entity");
    expect(bundle.summaryText).not.toContain("recall");

    // Offstage cast stays compact (roster gist only, no offstage facets/memories)
    expect(bundle.summaryText).toContain("外乡旅人，来码头寻找失踪的兄长。");
    expect(bundle.summaryText).toContain("外乡寻亲者");
    expect(bundle.summaryText).not.toContain("OFFSTAGE_FACET_SHOULD_STAY_COMPACT");
    expect(bundle.summaryText).not.toContain("OFFSTAGE_MEMORY_SHOULD_STAY_COMPACT");

    // Timeline causality strictly holds
    expect(bundle.summaryText).not.toContain("SECRET_DISCARDED_LEAK");
    expect(bundle.summaryText).not.toContain("SECRET_PARALLEL_LEAK");
    expect(bundle.summaryText).not.toContain("SECRET_FUTURE_LEAK");
    expect(bundle.summaryText).not.toContain("SECRET_FUTURE_MEMORY_LEAK");
  });

  it("handles budget fairness for 5+ cast, deduplicates shared/private pins, strips empty frontmatter, and handles # paths cleanly", async () => {
    const hashDir = "/proj/draft#1/.ai-writer/lore/characters/lin";
    const bigItemDir = "/proj/draft#1/.ai-writer/lore/items/long-doc";
    const emptyBodyDir = "/proj/draft#1/.ai-writer/lore/characters/empty";

    const richCast: StoryCastMember[] = Array.from({ length: 6 }, (_, idx) => ({
      id: `sc-c${idx + 1}`,
      control: "agent" as const,
      name: `角色${idx + 1}`,
      primaryDirPath: idx === 0 ? hashDir : idx === 1 ? emptyBodyDir : null,
      knowledge: idx === 0
        ? {
            mode: "restricted" as const,
            pool: [{ dirPath: bigItemDir, core: "resident" as const }],
          }
        : { mode: "restricted" as const, pool: [] },
      areaId: null,
      modelId: null,
      personaInstruction: "甲".repeat(5200),
      createdAt: 1,
      updatedAt: 1,
    }));

    const richStory: StoryFile = {
      ...STORY,
      meta: {
        ...STORY.meta,
        sharedKnowledge: {
          ...STORY.meta.sharedKnowledge,
          pool: [{ dirPath: bigItemDir, core: "resident" }],
        },
      },
      cast: richCast,
    };

    const hashLore: LoreIndex = {
      characters: [
        makeEntity({
          id: "lin",
          name: "角色1",
          dirPath: hashDir,
          facets: [{ file: "hidden.md", title: "深层暗线", hidden: true }],
        }),
        makeEntity({ id: "empty", name: "角色2", dirPath: emptyBodyDir }),
      ],
      items: [makeEntity({ id: "long-doc", name: "长卷宗", dirPath: bigItemDir, category: "items" })],
    };

    files.set(`${hashDir}/index.md`, `---\nname: 角色1\n---\n${"档".repeat(4500)}`);
    files.set(`${hashDir}/hidden.md`, "---\ntitle: 深层暗线\n---\n角色1的关键隐藏动机。");
    files.set(`${emptyBodyDir}/index.md`, "---\nname: 角色2\n---\n");
    files.set(`${bigItemDir}/index.md`, `---\nname: 长卷宗\n---\n${"卷".repeat(5000)}`);

    const manyMemLines = [
      "<!-- roleplay-memory v1 agent=sc-c1 next=25 -->",
      "## 待办 <!-- todo -->",
      "### [m1] 旧日已完成 · done · storyScene=sn-1 · turn 1",
      "OLD_DONE_LOW_PRIORITY",
      "## 事件 <!-- event -->",
    ];
    for (let i = 2; i <= 20; i++) {
      manyMemLines.push(`### [m${i}] 事件${i} · open · storyScene=sn-1 · turn ${i}`);
      manyMemLines.push(`MEM_${i}_${"细".repeat(140)}`);
    }
    files.set(castMemoryPath(PROJECT, STORY_ID, "sc-c1"), manyMemLines.join("\n"));

    const bundle = await buildDirectorContext({
      projectPath: PROJECT,
      story: richStory,
      timeline: {
        ...TIMELINE,
        scenes: TIMELINE.scenes.map((s) =>
          s.id === "sn-2" ? { ...s, castIds: richCast.map((c) => c.id) } : s,
        ),
      },
      scene: { ...TIMELINE.scenes[2], castIds: richCast.map((c) => c.id) },
      turns: [],
      loreIndex: hashLore,
      loreScope: null,
    });

    // All 6 present characters remain on roster even under PRESENT_CAST_TOTAL_CAP.
    for (let i = 1; i <= 6; i++) {
      expect(bundle.summaryText).toContain(`### sc-c${i} | 角色${i} (AI角色)`);
    }
    // Hidden facet + newest memory survive even when persona + primary index are 9k+ chars.
    expect(bundle.summaryText).toContain("角色1的关键隐藏动机。");
    expect(bundle.summaryText).toContain("MEM_20_");
    expect(bundle.summaryText).toContain("未展开");
    expect(bundle.summaryText).not.toContain("OLD_DONE_LOW_PRIORITY");
    // Empty frontmatter-only body does not leak YAML.
    expect(bundle.summaryText).not.toContain("name: 角色2");
    // Tool names never leak.
    expect(bundle.summaryText).not.toContain("read_lore_entity");
    expect(bundle.summaryText).not.toContain("recall");
    // Shared/private duplicate entity appears only once under shared section, not private lore section.
    expect(bundle.summaryText.match(/## 长卷宗/g)?.length ?? 0).toBe(1);
    expect(bundle.summaryText).not.toContain("关联私有资料");
  });

  it("handles offstage index.md fallback, empty ---/--- delimiters, accurate omitted counts, # path keys, and tight per-char budgets", async () => {
    const fooDir = "/proj/.ai-writer/lore/places/foo";
    const fooHashDir = "/proj/.ai-writer/lore/places/foo#bar";
    const sharedLarge1 = "/proj/.ai-writer/lore/places/shared1";
    const sharedLarge2 = "/proj/.ai-writer/lore/places/shared2";
    const missingDir = "/proj/.ai-writer/lore/places/missing";
    const emptyFenceDir = "/proj/.ai-writer/lore/characters/blank-fence";
    const offstageIndexDir = "/proj/.ai-writer/lore/characters/offstage-only-index";

    const edgeLore: LoreIndex = {
      characters: [
        makeEntity({
          id: "foo-owner",
          name: "甲",
          dirPath: "/proj/.ai-writer/lore/characters/a",
          facets: [],
        }),
        makeEntity({ id: "blank-fence", name: "空围栏", dirPath: emptyFenceDir }),
        makeEntity({ id: "offstage-idx", name: "场外客", dirPath: offstageIndexDir }),
      ],
      places: [
        makeEntity({
          id: "foo",
          name: "甲地",
          dirPath: fooDir,
          category: "places",
          facets: [{ file: "bar.md", title: "暗室" }],
        }),
        makeEntity({ id: "fooHash", name: "甲地井栏", dirPath: fooHashDir, category: "places" }),
        makeEntity({ id: "s1", name: "共享一", dirPath: sharedLarge1, category: "places" }),
        makeEntity({ id: "s2", name: "共享二", dirPath: sharedLarge2, category: "places" }),
      ],
    };

    const edgeCast: StoryCastMember[] = [
      {
        id: "sc-a",
        control: "agent",
        name: "甲",
        primaryDirPath: "/proj/.ai-writer/lore/characters/a",
        knowledge: {
          mode: "restricted",
          pool: [
            { dirPath: fooHashDir, core: "resident" },
            { dirPath: sharedLarge2, core: "resident" },
          ],
        },
        areaId: null,
        modelId: null,
        personaInstruction: "冷静。",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "sc-blank",
        control: "agent",
        name: "乙",
        primaryDirPath: emptyFenceDir,
        knowledge: { mode: "restricted", pool: [] },
        areaId: null,
        modelId: null,
        personaInstruction: "甲".repeat(30),
        createdAt: 1,
        updatedAt: 1,
      },
      ...Array.from({ length: 18 }, (_, i) => ({
        id: `sc-extra-${i}`,
        control: "agent" as const,
        name: `路人${i}`,
        primaryDirPath: null,
        knowledge: { mode: "restricted" as const, pool: [] },
        areaId: null,
        modelId: null,
        personaInstruction: "乙".repeat(350),
        createdAt: 1,
        updatedAt: 1,
      })),
      {
        id: "sc-off",
        control: "agent",
        name: "场外客",
        primaryDirPath: offstageIndexDir,
        knowledge: { mode: "restricted", pool: [] },
        areaId: null,
        modelId: null,
        personaInstruction: "场外简短指令。",
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const edgeStory: StoryFile = {
      ...STORY,
      meta: {
        ...STORY.meta,
        sharedKnowledge: {
          ...STORY.meta.sharedKnowledge,
          pool: [
            { dirPath: fooDir, core: "default", facets: { "bar.md": "resident" } },
            { dirPath: sharedLarge1, core: "resident" },
            { dirPath: sharedLarge2, core: "resident" },
            { dirPath: missingDir, core: "resident" },
            { dirPath: emptyFenceDir, core: "resident" },
          ],
        },
      },
      cast: edgeCast,
    };

    const presentIds = edgeCast.filter((c) => c.id !== "sc-off").map((c) => c.id);
    files.set(`${fooDir}/bar.md`, "---\ntitle: 暗室\n---\n暗室正文。");
    files.set(`${fooHashDir}/index.md`, "---\nname: 甲地井栏\n---\n井栏正文。");
    files.set(`${sharedLarge1}/index.md`, `---\nname: 共享一\n---\n${"一".repeat(3945)}`);
    files.set(`${sharedLarge2}/index.md`, `---\nname: 共享二\n---\n因共享区超限而被略去的条目二。${"二".repeat(40)}`);
    files.set(`${emptyFenceDir}/index.md`, "---\n---\n");
    files.set(`${offstageIndexDir}/index.md`, "---\n---\n场外客正从北门赶来。");

    // Memory lines check: total <= 100 must NOT prematurely drop the second line.
    files.set(
      castMemoryPath(PROJECT, STORY_ID, "sc-a"),
      [
        "<!-- roleplay-memory v1 agent=sc-a next=3 -->",
        "## 事件 <!-- event -->",
        "### [m1] 首条 · open · storyScene=sn-1 · turn 1",
        "一".repeat(60),
        "### [m2] 次条 · open · storyScene=sn-1 · turn 2",
        "次条正文。",
      ].join("\n"),
    );

    const bundle = await buildDirectorContext({
      projectPath: PROJECT,
      story: edgeStory,
      timeline: {
        ...TIMELINE,
        scenes: TIMELINE.scenes.map((s) => (s.id === "sn-2" ? { ...s, castIds: presentIds } : s)),
      },
      scene: { ...TIMELINE.scenes[2], castIds: presentIds },
      turns: [],
      loreIndex: edgeLore,
      loreScope: null,
    });

    // Shared section hits cap cleanly: `fooDir#bar` + `sharedLarge1` fit (sharedLarge1 clipped or omitted `sharedLarge2`),
    // missing/emptyTrailing pins are NOT counted as omitted -> only 1 omitted pin (`sharedLarge2`).
    expect(bundle.summaryText).toContain("（其余 1 条关联资料已略去）");
    expect(bundle.summaryText).not.toContain("---\n---");
    // `sharedLarge2` was omitted from shared pool -> still rendered in sc-a's private lore;
    // `fooDir#bar` did NOT falsely collide with `fooHashDir`.
    expect(bundle.summaryText).toContain("## 甲地 · 暗室\n暗室正文。");
    expect(bundle.summaryText).toContain("## 甲地井栏\n井栏正文。");
    expect(bundle.summaryText).toContain("## 共享二\n因共享区超限而被略去的条目二。");
    // Short (<24-char) complete persona card survives even under tight budget.
    expect(bundle.summaryText).toContain("扮演指令：\n冷静。");
    // Offstage cast falls back to index.md when entity.summary is empty, and strips empty `---\n---`.
    expect(bundle.summaryText).toContain("- sc-off | 场外客 (AI角色) — 场外简短指令。；设定：场外客正从北门赶来。");
    // No cast starved.
    for (const id of presentIds) {
      expect(bundle.summaryText).toContain(`### ${id} |`);
    }
  });

  it("annotates shared resident pins when a present character privately marks a facet hidden", async () => {
    const loreIndex: LoreIndex = {
      characters: [
        makeEntity({
          id: "shen",
          name: "沈砚",
          dirPath: LORE_SHEN,
          facets: [{ file: "origin.md", title: "旧籍" }],
        }),
      ],
      places: [
        makeEntity({
          id: "harbor",
          name: "雾港码头",
          dirPath: LORE_HARBOR,
          category: "places",
          facets: [{ file: "secret.md", title: "暗渠入口" }],
        }),
      ],
    };
    const storyWithOverride: StoryFile = {
      ...STORY,
      meta: {
        ...STORY.meta,
        sharedKnowledge: {
          ...STORY.meta.sharedKnowledge,
          pool: [
            { dirPath: LORE_HARBOR, core: "default", facets: { "secret.md": "resident" } },
            { dirPath: LORE_SHEN, core: "default", facets: { "origin.md": "resident" } },
          ],
        },
      },
      cast: [
        {
          ...SHEN,
          knowledge: {
            mode: "restricted",
            primaryFacets: { "origin.md": "hidden" },
            pool: [{ dirPath: LORE_HARBOR, core: "default", facets: { "secret.md": "hidden" } }],
          },
        },
      ],
    };
    files.set(`${LORE_HARBOR}/secret.md`, "---\ntitle: 暗渠入口\n---\n退潮时可见铁栅。");
    files.set(`${LORE_SHEN}/origin.md`, "---\ntitle: 旧籍\n---\n尘封档案。");

    const bundle = await buildDirectorContext({
      projectPath: PROJECT,
      story: storyWithOverride,
      timeline: TIMELINE,
      scene: TIMELINE.scenes[2],
      turns: [],
      loreIndex,
    });
    expect(bundle.summaryText).toContain("## 雾港码头 · 暗渠入口（对 沈砚 隐藏，勿向其泄露）");
    expect(bundle.summaryText).toContain("## 沈砚 · 旧籍（对 沈砚 隐藏，勿向其泄露）");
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
          {
            kind: "narration",
            title: "钟声入夜",
            detail: "描写雾夜与钟声氛围",
            directorCue: "SHOULD_BE_STRIPPED_ON_NARRATION",
          },
          {
            kind: "cast-change",
            title: "旅人进门",
            detail: "让旅人推门入场",
            enterCastIds: ["sc-player", "sc-invalid"],
          },
          {
            kind: "interact",
            title: "钥匙试探",
            detail: "两人围绕铜钥匙试探交锋（导演视角备注）",
            targetCastIds: ["sc-shen", "sc-nonexistent"],
            maxTurns: 99,
            directorCue: "试探对方是否熟悉钟楼",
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
    expect(plan.beats[0].directorCue).toBeUndefined();
    expect(plan.beats[1].enterCastIds).toEqual(["sc-player"]);
    expect(plan.beats[2].targetCastIds).toEqual(["sc-shen"]);
    expect(plan.beats[2].maxTurns).toBe(MAX_AUTO_TURNS);
    expect(plan.beats[2].directorCue).toBe("试探对方是否熟悉钟楼");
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
    expect(vi.mocked(runStructuredTask).mock.calls[1][0].userContent).toContain("角色提示：试探对方是否熟悉钟楼");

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
