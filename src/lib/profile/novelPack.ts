import { type WorkspaceProfile, DEFAULT_TASKS } from "./profileTypes";

/** 小说 — the original (and default) pack. */
export const NOVEL_PROFILE: WorkspaceProfile = {
  id: "novel",
  labelZh: "小说",
  labelEn: "Novel",
  // The novel pack is the only one carrying a type schema so far, on purpose:
  // the format proves itself on one real domain first, and the other packs get
  // their slot tables in phase 3 together with the prompts that consume them —
  // a checklist nothing reads yet is a half-built thing to show an author.
  // See docs/feature/lore/lore-entry-type-plan.md §6.
  categories: [
    {
      id: "characters",
      labelZh: "人物",
      labelEn: "Characters",
      slots: [
        {
          id: "appearance",
          labelZh: "外貌",
          labelEn: "Appearance",
          hintZh: "身形、发色、五官、气质——不随场景变化的那部分",
          hintEn: "Build, hair, features, bearing — the part that doesn't change per scene",
          expected: true,
        },
        {
          id: "outfit",
          labelZh: "装扮",
          labelEn: "Outfit",
          hintZh: "一套造型一条：便装、战甲、礼服。同组记录穿着的变化",
          hintEn: "One look per facet: casual, armour, formal. Group looks to track outfit changes",
          // Looks are mutually exclusive by nature, so a new one starts in the
          // group rather than needing the author to remember it.
          defaults: { group: "outfit" },
        },
        {
          id: "relations",
          labelZh: "人物关系",
          labelEn: "Relationships",
          hintZh: "与谁是什么关系、怎么称呼、有什么恩怨——写关系，不是写对方",
          hintEn: "Who they are to each other, how they address them, what stands between them",
          expected: true,
        },
        {
          id: "backstory",
          labelZh: "往事",
          labelEn: "Backstory",
          hintZh: "出身、转折、旧伤；只写会影响当下言行的部分",
          hintEn: "Origin, turning points, old wounds — only what still shapes present behaviour",
        },
        {
          id: "ability",
          labelZh: "能力",
          labelEn: "Abilities",
          hintZh: "战力、专长、限制；招式细节留给技能条目",
          hintEn: "Strength, specialities, limits — leave move-level detail to a skill entry",
        },
        {
          id: "voice",
          labelZh: "说话方式",
          labelEn: "Voice",
          hintZh: "口癖、语气、常用词——只要这个人物出场就该守住",
          hintEn: "Verbal tics, register, pet words — due whenever the character is on the page",
          // Voice has no trigger word of its own: it applies whenever the
          // character does, which is exactly what `always` means.
          defaults: { mode: "always" },
        },
      ],
      imageSlots: [
        {
          id: "portrait",
          labelZh: "人设图",
          labelEn: "Character sheet",
          hintZh: "全身或半身定妆，作为这个人物的基准形象",
          hintEn: "Full- or half-body reference — the baseline look",
          expected: true,
        },
        {
          id: "expression",
          labelZh: "表情",
          labelEn: "Expressions",
          hintZh: "情绪参考，一张一种",
          hintEn: "Emotion reference, one per image",
        },
        {
          id: "outfit",
          labelZh: "服装设定",
          labelEn: "Outfit design",
          hintZh: "造型三视或细节图，与「装扮」特征对应",
          hintEn: "Turnarounds or detail sheets, paired with the Outfit facet",
        },
      ],
    },
    {
      id: "world",
      labelZh: "世界观",
      labelEn: "World",
      slots: [
        {
          id: "geography",
          labelZh: "地理位置",
          labelEn: "Geography",
          hintZh: "在哪、周边有什么、气候、怎么进出",
          hintEn: "Where it is, what surrounds it, climate, how you get in and out",
          expected: true,
        },
        {
          id: "structure",
          labelZh: "结构布局",
          labelEn: "Layout",
          hintZh: "内部怎么分区、谁在哪一层——建筑与城邦都用它",
          hintEn: "How the inside is divided and who sits where — buildings and cities alike",
        },
        {
          id: "history",
          labelZh: "历史沿革",
          labelEn: "History",
          hintZh: "谁建的、发生过什么、留下了什么痕迹",
          hintEn: "Who built it, what happened here, what marks are left",
        },
        {
          id: "rules",
          labelZh: "运作规则",
          labelEn: "Rules",
          hintZh: "这地方的规矩、禁忌、日常秩序",
          hintEn: "Local rules, taboos, the order of an ordinary day",
        },
      ],
      imageSlots: [
        {
          id: "scene",
          labelZh: "场景概念图",
          labelEn: "Concept art",
          hintZh: "气氛与视角，一眼看出这是什么地方",
          hintEn: "Mood and vantage point — what the place feels like at a glance",
          expected: true,
        },
        {
          id: "building",
          labelZh: "建筑图",
          labelEn: "Architecture",
          hintZh: "平面/剖面/立面，说清空间关系",
          hintEn: "Plan, section, elevation — whatever makes the space legible",
        },
        {
          id: "map",
          labelZh: "地图",
          labelEn: "Map",
          hintZh: "位置与路线，标注比精美重要",
          hintEn: "Positions and routes; labels matter more than polish",
        },
      ],
    },
    {
      id: "factions",
      labelZh: "势力",
      labelEn: "Factions",
      slots: [
        {
          id: "structure",
          labelZh: "组织架构",
          labelEn: "Structure",
          hintZh: "层级、席位、谁向谁负责",
          hintEn: "Tiers, seats, who answers to whom",
          expected: true,
        },
        {
          id: "members",
          labelZh: "核心成员",
          labelEn: "Key members",
          hintZh: "关键人物与各自位置；人物细节留给人物条目",
          hintEn: "Who matters and where they sit — personal detail belongs to their own entry",
        },
        {
          id: "territory",
          labelZh: "势力范围",
          labelEn: "Territory",
          hintZh: "地盘、据点、影响力到哪为止",
          hintEn: "Ground held, strongholds, where the influence stops",
        },
        {
          id: "agenda",
          labelZh: "目标与手段",
          labelEn: "Agenda",
          hintZh: "要什么、怎么拿、底线在哪",
          hintEn: "What they want, how they take it, where the line is",
        },
      ],
      imageSlots: [
        {
          id: "emblem",
          labelZh: "徽记",
          labelEn: "Emblem",
          hintZh: "旗帜、纹章、制服上的识别标",
          hintEn: "Banner, crest, the mark on a uniform",
        },
        {
          id: "chart",
          labelZh: "组织架构图",
          labelEn: "Org chart",
          hintZh: "把层级画出来，比文字快",
          hintEn: "The hierarchy drawn — faster to read than prose",
        },
      ],
    },
    {
      id: "items",
      labelZh: "道具",
      labelEn: "Items",
      slots: [
        {
          id: "appearance",
          labelZh: "外形",
          labelEn: "Appearance",
          hintZh: "看上去什么样、拿在手里什么感觉",
          hintEn: "What it looks like and what it feels like in hand",
          expected: true,
        },
        {
          id: "effect",
          labelZh: "效果",
          labelEn: "Effect",
          hintZh: "能做什么、代价与限制",
          hintEn: "What it does, at what cost, within what limits",
        },
        {
          id: "origin",
          labelZh: "来历",
          labelEn: "Provenance",
          hintZh: "谁造的、经过谁的手、现在在哪",
          hintEn: "Who made it, whose hands it passed through, where it is now",
        },
      ],
      imageSlots: [
        {
          id: "concept",
          labelZh: "概念图",
          labelEn: "Concept art",
          hintZh: "外形与比例参考",
          hintEn: "Shape and scale reference",
        },
      ],
    },
    {
      id: "skills",
      labelZh: "技能",
      labelEn: "Skills",
      slots: [
        {
          id: "effect",
          labelZh: "效果",
          labelEn: "Effect",
          hintZh: "打出去是什么样、判定与范围",
          hintEn: "What it does on the page, its reach and its resolution",
          expected: true,
        },
        {
          id: "cost",
          labelZh: "代价",
          labelEn: "Cost",
          hintZh: "消耗、冷却、反噬——限制比威力更常被用到",
          hintEn: "Drain, cooldown, backlash — limits get used more often than power",
        },
        {
          id: "progression",
          labelZh: "进阶",
          labelEn: "Progression",
          hintZh: "怎么练上去、各阶段的差别",
          hintEn: "How it is trained up and how the stages differ",
        },
      ],
    },
    // 风格 is a bucket for tone samples, not a thing with parts — no schema.
    { id: "style", labelZh: "文风", labelEn: "Style" },
  ],
  sections: {
    priorAll: "全书前情",
    prevTail: "上一章结尾",
  },
  // Base-task overrides: the shared instructions are domain-neutral, so the
  // novel pack re-points three of them at the original fiction wording —
  // 情节、人物、世界规则 — and novel projects keep behaving as they did.
  tasks: DEFAULT_TASKS.filter((t) =>
    ["continue", "rewrite", "summary"].includes(t.id),
  ).map((t) =>
    t.id === "continue" ? { ...t, instructionKey: "ai.instructions.continueNovel" }
    : t.id === "rewrite" ? { ...t, instructionKey: "ai.instructions.rewriteNovel" }
    : { ...t, instructionKey: "ai.instructions.summaryNovel" },
  ),
};
