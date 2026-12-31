import type { WorkspaceProfile } from "./profileTypes";

/**
 * 跑团模组 — a tabletop RPG scenario.
 *
 * Structurally the closest neighbour to a novel: scenes run in order, earlier
 * scenes are context for later ones. What differs is the cast of the knowledge
 * base (locations and rules matter as much as NPCs), the wording of the
 * context blocks ("上一场景结尾", not "上一章结尾"), and tasks that write for
 * a GM at the table rather than for a reader.
 */
export const TTRPG_PROFILE: WorkspaceProfile = {
  id: "ttrpg",
  labelZh: "跑团模组",
  labelEn: "TTRPG Module",
  // Slots on the four categories whose entries are long enough to be worth
  // splitting; 规则/剧情钩子/基调 entries are single-purpose and stay plain.
  categories: [
    {
      id: "npcs",
      labelZh: "NPC",
      labelEn: "NPCs",
      slots: [
        {
          id: "appearance", labelZh: "外貌", labelEn: "Appearance",
          hintZh: "第一眼看到什么——给 GM 一句能直接念出来的描述",
          hintEn: "What the party sees first — one line the GM can read aloud",
          expected: true,
        },
        {
          id: "attitude", labelZh: "态度与动机", labelEn: "Attitude",
          hintZh: "想要什么、对玩家的初始态度、什么能说服他",
          hintEn: "What they want, how they start toward the party, what persuades them",
          expected: true,
        },
        {
          id: "stats", labelZh: "数据块", labelEn: "Stat block",
          hintZh: "战斗数值与特殊能力；只在真会打起来时才需要",
          hintEn: "Combat numbers and special abilities — only if a fight is possible",
          // A stat block is dead weight until the table rolls initiative.
          defaults: { mode: "auto", keys: ["战斗", "先手", "combat", "initiative"] },
        },
        {
          id: "knowledge", labelZh: "掌握的情报", labelEn: "What they know",
          hintZh: "能透露什么、要什么代价、什么绝不说",
          hintEn: "What they can reveal, at what price, and what they never say",
        },
      ],
      imageSlots: [
        { id: "portrait", labelZh: "立绘", labelEn: "Portrait", hintZh: "给玩家看的一张脸", hintEn: "A face to show the players", expected: true },
      ],
    },
    {
      id: "locations",
      labelZh: "地点",
      labelEn: "Locations",
      slots: [
        {
          id: "position", labelZh: "位置", labelEn: "Position",
          hintZh: "在哪、怎么到、路上多久",
          hintEn: "Where it is, how you get there, how long it takes",
          expected: true,
        },
        {
          id: "layout", labelZh: "布局", labelEn: "Layout",
          hintZh: "分区与通路——玩家会问「还能往哪走」",
          hintEn: "Areas and connections — the party will ask what else leads where",
          expected: true,
        },
        {
          id: "encounters", labelZh: "遭遇", labelEn: "Encounters",
          hintZh: "这里会遇到什么，含触发条件",
          hintEn: "What happens here, and what sets it off",
        },
        {
          id: "clues", labelZh: "线索", labelEn: "Clues",
          hintZh: "能在这里拿到的信息与物件",
          hintEn: "Information and objects available here",
        },
      ],
      imageSlots: [
        { id: "map", labelZh: "地图", labelEn: "Map", hintZh: "标注比精美重要", hintEn: "Labels matter more than polish", expected: true },
        { id: "scene", labelZh: "场景图", labelEn: "Scene art", hintZh: "推到桌上的那张气氛图", hintEn: "The mood shot you slide across the table" },
      ],
    },
    {
      id: "factions",
      labelZh: "势力",
      labelEn: "Factions",
      slots: [
        {
          id: "structure", labelZh: "组织架构", labelEn: "Structure",
          hintZh: "谁说话算数、层级、加入方式",
          hintEn: "Who speaks for it, the tiers, how one joins",
          expected: true,
        },
        {
          id: "stance", labelZh: "阵营态度", labelEn: "Stance",
          hintZh: "对玩家与其他势力的态度，以及什么会改变它",
          hintEn: "How it regards the party and the other factions, and what changes that",
          expected: true,
        },
        {
          id: "territory", labelZh: "势力范围", labelEn: "Territory",
          hintZh: "地盘、据点、影响力到哪为止",
          hintEn: "Ground held, strongholds, where the influence stops",
        },
      ],
    },
    {
      id: "items",
      labelZh: "道具",
      labelEn: "Items",
      slots: [
        {
          id: "appearance", labelZh: "外形", labelEn: "Appearance",
          hintZh: "拿到手上看到什么——玩家鉴定前就能知道的部分",
          hintEn: "What it looks like in hand — what the party knows before identifying it",
          expected: true,
        },
        {
          id: "effect", labelZh: "效果与规则", labelEn: "Effect",
          hintZh: "机制、判定、次数限制",
          hintEn: "Mechanics, rolls, uses per rest",
          expected: true,
        },
        {
          id: "origin", labelZh: "来历", labelEn: "Provenance",
          hintZh: "谁造的、怎么流落到这里",
          hintEn: "Who made it and how it ended up here",
        },
      ],
    },
    { id: "rules", labelZh: "规则", labelEn: "Rules" },
    { id: "hooks", labelZh: "剧情钩子", labelEn: "Hooks" },
    { id: "style", labelZh: "基调", labelEn: "Tone" },
  ],
  sections: {
    outline: "大纲/推进方向",
    priorAll: "全模组前情",
    prevTail: "上一场景结尾",
  },
  tasks: [
    {
      id: "encounter",
      labelKey: "ai.tasks.encounter",
      descKey: "ai.tasks.encounterDesc",
      instructionKey: "ai.instructions.ttrpgEncounter",
      // Reads the module's own NPCs, locations and factions before writing —
      // an encounter that invents a rival when the module already has one is
      // worse than useless at the table. Costs the single-draft limit.
      tools: "read",
      target: "detached",
      // The author says what the encounter is *about* ("下水道，被跟踪"); the
      // built-in text is the briefing on what a usable encounter contains.
      freeform: true,
    },
    {
      id: "randomtable",
      labelKey: "ai.tasks.randomTable",
      descKey: "ai.tasks.randomTableDesc",
      instructionKey: "ai.instructions.ttrpgRandomTable",
      // Self-contained: a table of rumours or complications needs the brief and
      // the tone, not a lore sweep. Keeping it toolless is also what lets it fan
      // out — three tables to choose between is the normal way to use this.
      tools: "none",
      target: "detached",
      freeform: true,
    },
  ],
};
