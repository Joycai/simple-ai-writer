import type { WorkspaceProfile } from "./profileTypes";

/**
 * 标书应答 — a point-by-point bid/tender response for SaaS or software.
 *
 * Like 反馈报告, the domain's failure mode is overclaiming — but here a
 * fabricated capability doesn't just mislead, it goes into a contract and
 * becomes an acceptance criterion. So the domain tasks are built around
 * grounding: every response states its deviation verdict (正/负偏差), cites
 * the knowledge-base entries it rests on, and marks what the knowledge base
 * cannot support instead of writing it as compliant.
 *
 * The knowledge base is also the *product* of the work, not just its input:
 * 提取入库 runs the full write-capable toolset (plan-gated) to fold what a bid
 * taught us — requirements, confirmed capability wording, boundaries — back
 * into lore for the next bid.
 */
export const BID_PROFILE: WorkspaceProfile = {
  id: "bid",
  labelZh: "标书应答",
  labelEn: "Bid Response",
  categories: [
    {
      id: "capabilities",
      labelZh: "业务能力",
      labelEn: "Capabilities",
      // 标书应答按点抽取，一个条目常常几千字：拆成面之后，一条应答只带它真正
      // 要引用的那一面，而不是把整份能力说明塞进上下文。
      slots: [
        {
          id: "scope", labelZh: "功能范围", labelEn: "Scope",
          hintZh: "做到什么程度，按招标条目的说法组织",
          hintEn: "What is covered, phrased the way the tender asks",
          expected: true,
        },
        {
          id: "integration", labelZh: "接口与集成", labelEn: "Integration",
          hintZh: "对外接口、协议、可对接的系统",
          hintEn: "Interfaces, protocols, systems it connects to",
        },
        {
          id: "compliance", labelZh: "合规与安全", labelEn: "Compliance",
          hintZh: "等保/密评/信创等可核验的结论与编号",
          hintEn: "Verifiable certifications and their reference numbers",
        },
        {
          id: "metrics", labelZh: "度量", labelEn: "Metrics",
          hintZh: "容量、性能、SLA——能写进承诺的数字",
          hintEn: "Capacity, performance, SLA — numbers you can commit to",
        },
      ],
    },
    { id: "implementation", labelZh: "技术实现", labelEn: "Implementation" },
    { id: "architecture", labelZh: "架构说明", labelEn: "Architecture" },
    { id: "boundaries", labelZh: "技术边界", labelEn: "Boundaries" },
    {
      id: "cases",
      labelZh: "项目案例",
      labelEn: "Cases",
      slots: [
        {
          id: "client", labelZh: "客户与规模", labelEn: "Client",
          hintZh: "行业、体量、合同年份——评标先看这些",
          hintEn: "Sector, size, contract year — what a reviewer checks first",
          expected: true,
        },
        {
          id: "delivery", labelZh: "交付范围", labelEn: "Delivery",
          hintZh: "实际交付的内容与周期",
          hintEn: "What was actually delivered, and over how long",
        },
        {
          id: "outcome", labelZh: "成效数据", labelEn: "Outcome",
          hintZh: "可引用的结果数字及其来源",
          hintEn: "Quotable result figures and where they come from",
        },
      ],
    },
    { id: "qualifications", labelZh: "资质证书", labelEn: "Qualifications" },
    { id: "style", labelZh: "措辞风格", labelEn: "Voice" },
  ],
  sections: {
    outline: "应答大纲",
    recent: "当前应答",
  },
  tasks: [
    {
      id: "respond",
      labelKey: "ai.tasks.respond",
      descKey: "ai.tasks.respondDesc",
      instructionKey: "ai.instructions.bidRespond",
      // Must actually look the capability up — a response written from industry
      // intuition is the failure this whole profile is shaped against.
      tools: "read",
      target: "detached",
      // The selection is the tender clause being answered; the reference window
      // brings the surrounding clauses plus the extra-requirement box for
      // format/length constraints from the tender's response rules.
      needsSelection: true,
      referenceWindow: true,
      // A tender has dozens of clauses; batch mode answers them all in one
      // sweep (one full pipeline run per clause) into an output document.
      batch: true,
    },
    {
      id: "deviation",
      labelKey: "ai.tasks.deviation",
      descKey: "ai.tasks.deviationDesc",
      instructionKey: "ai.instructions.bidDeviation",
      tools: "read",
      target: "detached",
      // Audits one response passage against the knowledge base, so it needs
      // that passage selected. No reference window: what it needs is the
      // *entries*, not the surrounding paragraphs.
      needsSelection: true,
    },
    {
      id: "extract",
      labelKey: "ai.tasks.extract",
      descKey: "ai.tasks.extractDesc",
      instructionKey: "ai.instructions.bidExtract",
      // The knowledge-base write path: reads the material, then goes through
      // propose_lore_plan before any entry is touched.
      tools: "full",
      target: "detached",
      // The author scopes the sweep ("把标书第3章的技术要求提炼入库") — with no
      // scope the agent would have to guess which file is the material.
      freeform: true,
    },
  ],
};

/**
 * 微信公众号 — articles for a WeChat Official Account.
 *
 * What is genuinely different about the domain is that the *packaging* is half
 * the work. A WeChat article lives or dies on two numbers the author can
 * actually move — 打开率 (the title) and 完读率 (the opening) — so those get
 * tasks of their own rather than being left to 自定义. And 合规 is not optional
 * decoration: 广告法 absolute superlatives, medical/financial claims and
 * 诱导分享 get articles deleted or the account restricted, which is why 合规红线
 * is a knowledge-base category and the audit is a task that reads it.
 */
export const WECHAT_PROFILE: WorkspaceProfile = {
  id: "wechat",
  labelZh: "微信公众号",
  labelEn: "WeChat Article",
  categories: [
    {
      id: "account",
      labelZh: "账号定位",
      labelEn: "Account",
      slots: [
        {
          id: "positioning", labelZh: "定位", labelEn: "Positioning",
          hintZh: "写给谁、解决什么、和同类号的差别",
          hintEn: "Who it is for, what it solves, how it differs",
          expected: true,
        },
        {
          id: "compliance", labelZh: "合规红线", labelEn: "Compliance",
          hintZh: "广告法用词、诱导分享、行业禁忌——每篇都要守",
          hintEn: "Ad-law wording, share-baiting, industry taboos — due on every article",
          // Not keyword-triggered: a red line applies to every draft.
          defaults: { mode: "always" },
        },
        {
          id: "columns", labelZh: "固定栏目", labelEn: "Columns",
          hintZh: "常设系列与各自的格式",
          hintEn: "Recurring series and the format each uses",
        },
      ],
    },
    {
      id: "audience",
      labelZh: "读者画像",
      labelEn: "Audience",
      slots: [
        {
          id: "profile", labelZh: "画像", labelEn: "Profile",
          hintZh: "是谁、什么时候刷到、读完想干什么",
          hintEn: "Who they are, when they scroll past, what they want next",
          expected: true,
        },
        {
          id: "language", labelZh: "他们的说法", labelEn: "Their words",
          hintZh: "读者自己的用词与梗——标题要用的就是这些",
          hintEn: "The words and in-jokes they use — headlines live here",
        },
      ],
    },
    {
      id: "topics",
      labelZh: "选题库",
      labelEn: "Topics",
      slots: [
        {
          id: "angle", labelZh: "切入角度", labelEn: "Angle",
          hintZh: "同一个题材可以怎么写，一条一个角度",
          hintEn: "Ways into the same subject, one per facet",
          expected: true,
        },
        {
          id: "evidence", labelZh: "素材与依据", labelEn: "Evidence",
          hintZh: "数据、案例、引文及其出处",
          hintEn: "Figures, cases, quotes — with where each came from",
        },
      ],
    },
    { id: "products", labelZh: "产品服务", labelEn: "Products" },
    { id: "references", labelZh: "对标爆款", labelEn: "References" },
    { id: "style", labelZh: "文风", labelEn: "Voice" },
    // Not a nicety: an article that trips 广告法 or 诱导分享 gets deleted, so
    // the red lines are material the audit task has to be able to look up.
    { id: "compliance", labelZh: "合规红线", labelEn: "Compliance" },
  ],
  sections: {
    outline: "写作要求",
    recent: "当前文章",
  },
  tasks: [
    {
      id: "topic",
      labelKey: "ai.tasks.topic",
      descKey: "ai.tasks.topicDesc",
      instructionKey: "ai.instructions.wechatTopic",
      // Read tools because the failure mode is proposing an angle the account
      // already published: it has to list the existing articles and the 选题库
      // itself, which no amount of injected context can substitute for. Costs
      // the fan-out, but one run already returns a spread of angles.
      tools: "read",
      target: "detached",
      // The author gives the direction ("聊远程办公，偏职场向"); with no scope
      // the task would have to guess what the account is about this week.
      freeform: true,
    },
    {
      id: "titles",
      labelKey: "ai.tasks.titles",
      descKey: "ai.tasks.titlesDesc",
      instructionKey: "ai.instructions.wechatTitles",
      // Toolless, so it fans out: the point is having options, and the drafts
      // give *sets* of angles to compare on top of the several in each response.
      tools: "none",
      target: "detached",
      // Deliberately not freeform: by the time you need titles the article is
      // written and sits in 【当前文章】, and a freeform task can't run on an
      // empty box — it would force the author to retype the gist.
    },
    {
      id: "hook",
      labelKey: "ai.tasks.hook",
      descKey: "ai.tasks.hookDesc",
      instructionKey: "ai.instructions.wechatHook",
      tools: "none",
      // Detached rather than replace: the author compares openings and inserts
      // one, so overwriting the existing opening would lose what it's competing
      // against.
      target: "detached",
    },
    {
      id: "compliance",
      labelKey: "ai.tasks.compliance",
      descKey: "ai.tasks.complianceDesc",
      instructionKey: "ai.instructions.wechatCompliance",
      // Must actually read the 合规红线 entries — a check run from general
      // memory of 广告法 flags the wrong words and misses the account's own
      // accumulated rules.
      tools: "read",
      target: "detached",
      // Not freeform and no selection: it audits the whole open article, which
      // is the only useful scope for this — a red line missed in the paragraph
      // you didn't select is exactly as fatal.
    },
  ],
};
