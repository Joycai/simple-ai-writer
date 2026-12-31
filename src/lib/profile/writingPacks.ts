import type { WorkspaceProfile } from "./profileTypes";

/**
 * 文案 — marketing / product copy.
 *
 * The knowledge base carries over almost unchanged in shape — brand, product,
 * audience, competitors are exactly the kind of thing the lore/facet system is
 * good at — so this pack is categories plus two option-generating tasks.
 */
export const COPY_PROFILE: WorkspaceProfile = {
  id: "copy",
  labelZh: "文案",
  labelEn: "Copywriting",
  categories: [
    {
      id: "brand",
      labelZh: "品牌",
      labelEn: "Brand",
      slots: [
        {
          id: "story", labelZh: "品牌故事", labelEn: "Story",
          hintZh: "来历与主张——文案要引用的那几句",
          hintEn: "Origin and claim — the few lines copy quotes",
        },
        {
          id: "forbidden", labelZh: "禁区", labelEn: "Off-limits",
          hintZh: "不能说的话、不能碰的词、法务红线",
          hintEn: "Words and claims that are off the table, legal red lines",
          // A red line is due on every piece of copy, not only when it is
          // mentioned — which is exactly what `always` means.
          defaults: { mode: "always" },
        },
      ],
      imageSlots: [
        { id: "visual", labelZh: "视觉规范", labelEn: "Visual", hintZh: "标志、配色、版式示例", hintEn: "Logo, palette, layout samples" },
      ],
    },
    {
      id: "products",
      labelZh: "产品",
      labelEn: "Products",
      slots: [
        {
          id: "selling", labelZh: "卖点", labelEn: "Selling points",
          hintZh: "一条一句，按说服力排序",
          hintEn: "One line each, strongest first",
          expected: true,
        },
        {
          id: "spec", labelZh: "规格参数", labelEn: "Specs",
          hintZh: "能被核对的事实：尺寸、成分、兼容性",
          hintEn: "Checkable facts: size, materials, compatibility",
        },
        {
          id: "pricing", labelZh: "价格与套餐", labelEn: "Pricing",
          hintZh: "档位、优惠、有效期",
          hintEn: "Tiers, discounts, validity",
        },
      ],
      imageSlots: [
        { id: "product", labelZh: "产品图", labelEn: "Product shot", hintZh: "主图与细节图", hintEn: "Hero shot and details" },
      ],
    },
    {
      id: "audience",
      labelZh: "受众",
      labelEn: "Audience",
      slots: [
        {
          id: "profile", labelZh: "画像", labelEn: "Profile",
          hintZh: "是谁、在什么场景下看到这条文案",
          hintEn: "Who they are and where they meet this copy",
          expected: true,
        },
        {
          id: "pain", labelZh: "痛点", labelEn: "Pain points",
          hintZh: "他们自己会怎么说这个问题——用他们的词",
          hintEn: "How they would phrase the problem — in their words",
          expected: true,
        },
        {
          id: "objection", labelZh: "异议", labelEn: "Objections",
          hintZh: "不买的理由，以及能回应的事实",
          hintEn: "Reasons not to buy, and the facts that answer them",
        },
      ],
    },
    { id: "competitors", labelZh: "竞品", labelEn: "Competitors" },
    { id: "style", labelZh: "调性", labelEn: "Voice" },
  ],
  sections: {
    outline: "写作要求",
    recent: "当前文案",
  },
  tasks: [
    {
      id: "headlines",
      labelKey: "ai.tasks.headlines",
      descKey: "ai.tasks.headlinesDesc",
      instructionKey: "ai.instructions.copyHeadlines",
      // Toolless, so it can fan out: the point of this task is having options,
      // and the drafts give *sets* of angles to compare, on top of the several
      // angles each response already contains.
      tools: "none",
      target: "detached",
      // Generates from a brief ("春季新品，主打通勤"); needs no existing text.
      freeform: true,
    },
    {
      id: "channel",
      labelKey: "ai.tasks.channel",
      descKey: "ai.tasks.channelDesc",
      instructionKey: "ai.instructions.copyChannel",
      tools: "none",
      // Detached rather than replace: adapting copy for another channel produces
      // an additional piece, and overwriting the original would lose the source
      // the author is adapting *from*.
      target: "detached",
      // Transforms a passage, so it needs one — and it is the first task to need
      // a selection without wanting the reference-window controls: the channel
      // comes from the author's own line, not from surrounding context.
      needsSelection: true,
      freeform: true,
    },
  ],
};

/**
 * 周报 — a recurring status report.
 *
 * Reports sit in date order and **last week's is the context** (what did I
 * say I would do?), which is what the 对照上期 task is for.
 */
export const WEEKLY_PROFILE: WorkspaceProfile = {
  id: "weekly",
  labelZh: "周报",
  labelEn: "Weekly Report",
  categories: [
    { id: "projects", labelZh: "项目", labelEn: "Projects" },
    { id: "people", labelZh: "相关方", labelEn: "Stakeholders" },
    { id: "metrics", labelZh: "指标", labelEn: "Metrics" },
    { id: "style", labelZh: "风格", labelEn: "Voice" },
  ],
  sections: {
    outline: "本期要点",
    priorAll: "往期回顾",
    prevTail: "上期周报",
    recent: "当前草稿",
  },
  tasks: [
    {
      id: "digest",
      labelKey: "ai.tasks.digest",
      descKey: "ai.tasks.digestDesc",
      instructionKey: "ai.instructions.weeklyDigest",
      // Toolless: the author supplies the week's raw material, so there is
      // nothing to go and find. Fans out, which is useful — two takes on the
      // same week differ mostly in what they choose to lead with.
      tools: "none",
      target: "detached",
      freeform: true,
    },
    {
      id: "carryover",
      labelKey: "ai.tasks.carryover",
      descKey: "ai.tasks.carryoverDesc",
      instructionKey: "ai.instructions.weeklyCarryover",
      // Read tools because it has to *find* the previous report: the
      // prior-document context only reaches continuation tasks, and this one
      // appends nothing. It locates the file itself via list_files/read_file.
      tools: "read",
      target: "detached",
      // Deliberately not freeform: it is useful with no input at all, and a
      // freeform task can't run on an empty box.
    },
  ],
};

/**
 * 反馈报告 — synthesising raw user feedback into a report.
 *
 * The one domain whose main failure mode is not dullness but **overclaiming**:
 * "most users complain about X" when three of two hundred did is actively
 * harmful, and it reads exactly like a good finding. Both tasks are built
 * around that.
 *
 * Source material lives in any folder in the workspace —
 * `list_files`/`search_text` discover the whole project tree (only the app's
 * `.ai-writer` data is off-limits).
 */
export const FEEDBACK_PROFILE: WorkspaceProfile = {
  id: "feedback",
  labelZh: "反馈报告",
  labelEn: "Feedback Report",
  categories: [
    { id: "sources", labelZh: "来源", labelEn: "Sources" },
    { id: "segments", labelZh: "分群", labelEn: "Segments" },
    { id: "products", labelZh: "产品", labelEn: "Products" },
    { id: "metrics", labelZh: "指标", labelEn: "Metrics" },
    { id: "style", labelZh: "风格", labelEn: "Voice" },
  ],
  sections: {
    outline: "报告要求",
    recent: "当前报告",
  },
  tasks: [
    {
      id: "themes",
      labelKey: "ai.tasks.themes",
      descKey: "ai.tasks.themesDesc",
      instructionKey: "ai.instructions.feedbackThemes",
      // Must actually read the corpus — a synthesis of feedback the model never
      // saw is the failure this whole profile is shaped against.
      tools: "read",
      target: "detached",
      freeform: true,
    },
    {
      id: "verify",
      labelKey: "ai.tasks.verify",
      descKey: "ai.tasks.verifyDesc",
      instructionKey: "ai.instructions.feedbackVerify",
      tools: "read",
      target: "detached",
      // Checks one claim in the draft, so it needs that claim selected. No
      // reference window: what it needs is the *sources*, not the surrounding
      // paragraphs.
      needsSelection: true,
    },
  ],
};
