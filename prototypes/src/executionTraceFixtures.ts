// Fictional simulation data for the execution-trace card prototype.
// No app stores, Tauri IPC, providers, or author files are accessed.

export type SurfaceId = "chat" | "generate" | "consistency" | "roleplay";
export type DensityMode = "standard" | "minimal";
export type ReceiptMode = "below" | "inside";
export type RunScenario = "normal" | "error" | "truncated" | "stopped";
export type GenerateSubMode = "single" | "parallel";

export type StepStatus = "pending" | "running" | "done" | "error" | "warning";

export interface ChangeWindowLine {
  kind: "ctx" | "del" | "add";
  lineNo: number;
  text: string;
}

export interface TraceChange {
  id: string;
  action: "update" | "create";
  entity?: string;
  file: string;
  path: string;
  detail: string;
  added: number;
  removed: number;
  autoApproved?: boolean;
  undone?: boolean;
  lines: ChangeWindowLine[];
}

export interface TraceStep {
  id: string;
  round: number;
  kind: "context" | "reasoning" | "tool-args" | "tool" | "subagent" | "segment" | "model-attempt" | "truncation" | "error";
  status: StepStatus;
  title: string;
  subtitle?: string;
  rightMeta?: string;
  /** Determinate progress (0..1) while running a long tool or segment. */
  progress?: number;
  /** Reasoning prose (italic serif, streamed when running). */
  reasoningText?: string;
  reasoningDurationSec?: number;
  reasoningTokens?: number;
  /** Expandable raw JSON / raw machine receipt for audit. */
  rawArgs?: string;
  rawResult?: string;
  /** Nested steps for subagent / consistency segment. */
  children?: TraceStep[];
  /** Error message when kind === "error" or status === "error". */
  errorDetail?: string;
}

export interface TraceFrame {
  /** Monotonic progress timestamp in seconds for the simulation timeline. */
  atSec: number;
  /** Current live action shown in header while running. */
  liveAction: string;
  /** Live round info (e.g. 2/12). */
  currentRound: number;
  maxRounds: number;
  /** 0 = waiting TTFT; >0 = active token streaming speed; null = blocked in tool execution. */
  tokPerSec: number | null;
  /** Tool progress override shown instead of tok/s when a long tool blocks. */
  toolProgressLabel?: string;
  /** Accumulated input/output tokens so far. */
  inputTokens: number;
  outputTokens: number;
  /** Steps visible at this moment in time. */
  steps: TraceStep[];
  /** Partial reasoning override for active streaming reasoning step. */
  streamingReasoning?: { stepId: string; text: string; tokens: number };
  /** Partial prose streamed below the card. */
  prose: string;
  /** Terminal outcome when reached. */
  terminal?: "done" | "error" | "truncated";
  /** Terminal headline override (for errors/truncations). */
  terminalMessage?: string;
}

export interface SurfaceSimulation {
  surface: SurfaceId;
  modelName: string;
  modelGroup?: string;
  userPromptLabel: string;
  userPromptText: string;
  durationSec: number;
  frames: TraceFrame[];
  changes: TraceChange[];
}

export interface ParallelModelDraft {
  id: string;
  modelName: string;
  status: "generating" | "done" | "error";
  tokPerSec: number | null;
  elapsedSec: number;
  inputTokens: number;
  outputTokens: number;
  rounds: number;
  tools: number;
  prose: string;
  errorText?: string;
  steps: TraceStep[];
}

// ─── Shared sample changes ────────────────────────────────────────────────────

const LORE_REPLACE_CHANGE: TraceChange = {
  id: "chg-1",
  action: "update",
  entity: "林知微（魔法少女·流云）",
  file: "变身形象与服装.md",
  path: ".ai-writer/lore/角色/林知微/变身形象与服装.md",
  detail: "将旧词「魔力」统一替换为「灵力」",
  added: 14,
  removed: 14,
  autoApproved: true,
  lines: [
    { kind: "ctx", lineNo: 11, text: "变身完成时，袖口与裙摆边缘会浮现一层极淡的月白微光。" },
    { kind: "del", lineNo: 12, text: "这层光晕并非装饰，而是她体内魔力顺着银线纹路外溢的余波。" },
    { kind: "add", lineNo: 12, text: "这层光晕并非装饰，而是她体内灵力顺着银线纹路外溢的余波。" },
    { kind: "del", lineNo: 19, text: "当魔力消耗接近上限时，发梢的淡青色星点会率先暗下去。" },
    { kind: "add", lineNo: 19, text: "当灵力消耗接近上限时，发梢的淡青色星点会率先暗下去。" },
  ],
};

const LORE_ARTIFACT_CHANGE: TraceChange = {
  id: "chg-2",
  action: "update",
  entity: "林知微（魔法少女·流云）",
  file: "神器流云与变身方式.md",
  path: ".ai-writer/lore/角色/林知微/神器流云与变身方式.md",
  detail: "校对「灵力」称谓并保留「魔法核心」专有名词",
  added: 8,
  removed: 8,
  autoApproved: true,
  lines: [
    { kind: "ctx", lineNo: 14, text: "流云簪平时只是一枚不起眼的素银发簪，随主人的呼吸微弱吐纳。" },
    { kind: "del", lineNo: 15, text: "一旦激活变身誓词，魔力便会在半息之间贯通全身经络。" },
    { kind: "add", lineNo: 15, text: "一旦激活变身誓词，灵力便会在半息之间贯通全身经络。" },
    { kind: "ctx", lineNo: 17, text: "核心处的「魔法核心」晶体仍保留旧历时代的称呼，不可混改。" },
  ],
};

// ─── 1. 对话助手 (Chat) ───────────────────────────────────────────────────────

export const CHAT_SIMPLE_SETTLED = {
  modelName: "Claude Sonnet 4.5",
  durationSec: 3.8,
  inputTokens: 1920,
  outputTokens: 340,
  avgTokPerSec: 68,
  userText: "帮我确认一下第十二章开头天气描写的基调，要不要再冷一点？",
  assistantText:
    "第十二章开头已经用「霜气」「灰白的天光」定下了清冷基调，目前温度感足够克制。如果想再压冷一分，可以把车站长椅上的触感补进去，而不必叠加更多形容词。",
  steps: [
    {
      id: "simple-ctx",
      round: 1,
      kind: "context" as const,
      status: "done" as const,
      title: "读取上下文 · 第十二章",
      subtitle: "2,480 字",
      rightMeta: "命中 1 条知识库",
      rawResult: "已注入当前文档第十二章最近 2,480 字，命中知识库条目「旧站台场景」。",
    },
    {
      id: "simple-reason",
      round: 1,
      kind: "reasoning" as const,
      status: "done" as const,
      title: "思考过程",
      rightMeta: "1.1s · 94 tk",
      reasoningDurationSec: 1.1,
      reasoningTokens: 94,
      reasoningText:
        "作者问的是第十二章开头的基调是否需要更冷。当前片段里已经出现了霜气与灰白光影，直接建议收窄到一个具体触觉细节会比堆砌冷词更自然。",
    },
  ] satisfies TraceStep[],
};

const CHAT_STEP_CTX: TraceStep = {
  id: "chat-ctx",
  round: 1,
  kind: "context",
  status: "done",
  title: "读取上下文与检索知识库",
  subtitle: "当前文档未注入正文",
  rightMeta: "命中 3 条条目",
  rawArgs: JSON.stringify({ scope: "全库", query: "林知微 魔力 灵力" }, null, 2),
  rawResult: "激活条目：林知微（魔法少女·流云）、变身形象与服装、神器流云与变身方式（共 3,140 字）。",
};

const CHAT_STEP_SEARCH: TraceStep = {
  id: "chat-search",
  round: 1,
  kind: "tool",
  status: "done",
  title: "搜索知识库",
  subtitle: "「魔力」",
  rightMeta: "命中 4 处 · 2 个文件",
  rawArgs: JSON.stringify({ query: "魔力", scope: "lore" }, null, 2),
  rawResult:
    "Found 4 matches across 2 files:\n- 变身形象与服装.md (L12, L19)\n- 神器流云与变身方式.md (L15, L17 魔法核心)",
};

const CHAT_REASONING_1_FULL =
  "先检索全库里还残留「魔力」的文件。结果集中出现在「变身形象与服装.md」和「神器流云与变身方式.md」两份特征里。\n注意「神器流云与变身方式.md」第 17 行写的是「魔法核心」（专有名词，不是「魔力核心」），这处应当完整保留，只替换作为能量体系的「魔力」。";

const CHAT_STEP_REASON_1_DONE: TraceStep = {
  id: "chat-r1",
  round: 1,
  kind: "reasoning",
  status: "done",
  title: "思考过程",
  rightMeta: "1.8s · 142 tk",
  reasoningDurationSec: 1.8,
  reasoningTokens: 142,
  reasoningText: CHAT_REASONING_1_FULL,
};

const CHAT_STEP_EDIT_1_DONE: TraceStep = {
  id: "chat-edit-1",
  round: 2,
  kind: "tool",
  status: "done",
  title: "编辑条目",
  subtitle: "变身形象与服装 · 全部替换",
  rightMeta: "替换 2 处 · +14 −14",
  rawArgs: JSON.stringify(
    {
      entity: "林知微（魔法少女·流云）",
      file: "变身形象与服装.md",
      find: "魔力",
      replace: "灵力",
      replace_all: true,
    },
    null,
    2,
  ),
  rawResult:
    'Replaced 2 chars with 2 in 变身形象与服装.md on entity "林知微（魔法少女·流云）" (all 2 occurrences). Backup saved.',
};

const CHAT_STEP_EDIT_2_DONE: TraceStep = {
  id: "chat-edit-2",
  round: 2,
  kind: "tool",
  status: "done",
  title: "编辑条目",
  subtitle: "神器流云与变身方式 · 第 15 行",
  rightMeta: "替换 1 处 · +8 −8",
  rawArgs: JSON.stringify(
    {
      entity: "林知微（魔法少女·流云）",
      file: "神器流云与变身方式.md",
      find: "魔力便会在半息之间",
      replace: "灵力便会在半息之间",
      replace_all: false,
    },
    null,
    2,
  ),
  rawResult:
    'Replaced 9 chars with 9 in 神器流云与变身方式.md on entity "林知微（魔法少女·流云）". Line 17 "魔法核心" preserved.',
};

const CHAT_STEP_SUBAGENT_DONE: TraceStep = {
  id: "chat-sub-1",
  round: 3,
  kind: "subagent",
  status: "done",
  title: "长文检索子代理",
  subtitle: "复核其余关联文档是否残留旧称谓",
  rightMeta: "2 轮 · 已完成",
  rawResult: "全库其余 14 份条目与已关联文档均已使用「灵力」，未见残留「魔力」。",
  children: [
    {
      id: "chat-sub-1a",
      round: 1,
      kind: "tool",
      status: "done",
      title: "批量检索条目",
      subtitle: "关键词：魔力",
      rightMeta: "14 份均无命中",
    },
    {
      id: "chat-sub-1b",
      round: 2,
      kind: "reasoning",
      status: "done",
      title: "思考过程",
      rightMeta: "0.7s · 48 tk",
      reasoningDurationSec: 0.7,
      reasoningTokens: 48,
      reasoningText: "确认除「魔法核心」固定术语外，再无旧能量体系用词残留。",
    },
  ],
};

const CHAT_REASONING_2_FULL =
  "两份条目文件均已替换完毕，长文检索子代理也复核了「魔法少女流云」主档案及其余关联文档。接下来给作者列一份简洁清晰的修改清单。";

const CHAT_STEP_REASON_2_DONE: TraceStep = {
  id: "chat-r2",
  round: 3,
  kind: "reasoning",
  status: "done",
  title: "思考过程",
  rightMeta: "0.9s · 76 tk",
  reasoningDurationSec: 0.9,
  reasoningTokens: 76,
  reasoningText: CHAT_REASONING_2_FULL,
};

const CHAT_PROSE_FINAL =
  "已经把林知微知识库里剩余的「魔力」统一改成了「灵力」：\n\n1. **变身形象与服装.md**：替换了 2 处（第 12、19 行）。\n2. **神器流云与变身方式.md**：替换了第 15 行的能量描述；第 17 行的专有名词「魔法核心」按约定保留。\n\n全库其余条目已复核完毕，后续可以直接按「灵力」体系继续写作。";

export const CHAT_SIMULATION: SurfaceSimulation = {
  surface: "chat",
  modelName: "Claude Sonnet 4.5",
  modelGroup: "主力写作组",
  userPromptLabel: "作者",
  userPromptText: "帮我把林知微知识库条目里剩下的「魔力」统一改成「灵力」，但专有名词「魔法核心」不要动。",
  durationSec: 11.4,
  changes: [LORE_REPLACE_CHANGE, LORE_ARTIFACT_CHANGE],
  frames: [
    {
      atSec: 0,
      liveAction: "读取上下文与知识库…",
      currentRound: 1,
      maxRounds: 12,
      tokPerSec: 0,
      inputTokens: 12400,
      outputTokens: 0,
      prose: "",
      steps: [{ ...CHAT_STEP_CTX, status: "running", rightMeta: "检索中…" }],
    },
    {
      atSec: 0.9,
      liveAction: "搜索知识库 · 「魔力」",
      currentRound: 1,
      maxRounds: 12,
      tokPerSec: null,
      toolProgressLabel: "扫描 16 份条目…",
      inputTokens: 14800,
      outputTokens: 64,
      prose: "",
      steps: [
        CHAT_STEP_CTX,
        { ...CHAT_STEP_SEARCH, status: "running", rightMeta: "检索中…", progress: 0.55 },
      ],
    },
    {
      atSec: 1.9,
      liveAction: "思考中…",
      currentRound: 1,
      maxRounds: 12,
      tokPerSec: 54,
      inputTokens: 14800,
      outputTokens: 132,
      prose: "",
      streamingReasoning: {
        stepId: "chat-r1",
        text: CHAT_REASONING_1_FULL.slice(0, 74),
        tokens: 68,
      },
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        {
          id: "chat-r1",
          round: 1,
          kind: "reasoning",
          status: "running",
          title: "思考中…",
          rightMeta: "68 tk",
          reasoningText: CHAT_REASONING_1_FULL.slice(0, 74),
        },
      ],
    },
    {
      atSec: 3.1,
      liveAction: "思考中…",
      currentRound: 1,
      maxRounds: 12,
      tokPerSec: 63,
      inputTokens: 14800,
      outputTokens: 206,
      prose: "",
      streamingReasoning: {
        stepId: "chat-r1",
        text: CHAT_REASONING_1_FULL,
        tokens: 142,
      },
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        {
          id: "chat-r1",
          round: 1,
          kind: "reasoning",
          status: "running",
          title: "思考中…",
          rightMeta: "142 tk",
          reasoningText: CHAT_REASONING_1_FULL,
        },
      ],
    },
    {
      atSec: 4.1,
      liveAction: "正在起草 编辑条目 · 93 字",
      currentRound: 2,
      maxRounds: 12,
      tokPerSec: 58,
      inputTokens: 18600,
      outputTokens: 299,
      prose: "",
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        {
          id: "chat-edit-1",
          round: 2,
          kind: "tool-args",
          status: "running",
          title: "正在起草 编辑条目 参数",
          subtitle: "93 字",
          rightMeta: "流式组装参数…",
        },
      ],
    },
    {
      atSec: 5.1,
      liveAction: "编辑条目 · 变身形象与服装",
      currentRound: 2,
      maxRounds: 12,
      tokPerSec: null,
      toolProgressLabel: "写入并备份…",
      inputTokens: 18600,
      outputTokens: 320,
      prose: "",
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        {
          ...CHAT_STEP_EDIT_1_DONE,
          status: "running",
          rightMeta: "写入并备份…",
          progress: 0.72,
        },
      ],
    },
    {
      atSec: 6.1,
      liveAction: "编辑条目 · 神器流云与变身方式",
      currentRound: 2,
      maxRounds: 12,
      tokPerSec: null,
      toolProgressLabel: "写入第 15 行…",
      inputTokens: 18600,
      outputTokens: 356,
      prose: "",
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        CHAT_STEP_EDIT_1_DONE,
        {
          ...CHAT_STEP_EDIT_2_DONE,
          status: "running",
          rightMeta: "写入第 15 行…",
          progress: 0.65,
        },
      ],
    },
    {
      atSec: 7.2,
      liveAction: "长文检索子代理 · 复核关联文档",
      currentRound: 3,
      maxRounds: 12,
      tokPerSec: null,
      toolProgressLabel: "子代理 1/2 轮",
      inputTokens: 22400,
      outputTokens: 410,
      prose: "",
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        CHAT_STEP_EDIT_1_DONE,
        CHAT_STEP_EDIT_2_DONE,
        {
          ...CHAT_STEP_SUBAGENT_DONE,
          status: "running",
          rightMeta: "子代理运行中…",
          progress: 0.5,
        },
      ],
    },
    {
      atSec: 8.4,
      liveAction: "思考中…",
      currentRound: 3,
      maxRounds: 12,
      tokPerSec: 66,
      inputTokens: 22400,
      outputTokens: 486,
      prose: "",
      streamingReasoning: {
        stepId: "chat-r2",
        text: CHAT_REASONING_2_FULL,
        tokens: 76,
      },
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        CHAT_STEP_EDIT_1_DONE,
        CHAT_STEP_EDIT_2_DONE,
        CHAT_STEP_SUBAGENT_DONE,
        {
          id: "chat-r2",
          round: 3,
          kind: "reasoning",
          status: "running",
          title: "思考中…",
          rightMeta: "76 tk",
          reasoningText: CHAT_REASONING_2_FULL,
        },
      ],
    },
    {
      atSec: 9.4,
      liveAction: "正在生成回复正文",
      currentRound: 3,
      maxRounds: 12,
      tokPerSec: 71,
      inputTokens: 22400,
      outputTokens: 590,
      prose: CHAT_PROSE_FINAL.slice(0, 95),
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        CHAT_STEP_EDIT_1_DONE,
        CHAT_STEP_EDIT_2_DONE,
        CHAT_STEP_SUBAGENT_DONE,
        CHAT_STEP_REASON_2_DONE,
      ],
    },
    {
      atSec: 10.6,
      liveAction: "正在生成回复正文",
      currentRound: 3,
      maxRounds: 12,
      tokPerSec: 69,
      inputTokens: 22400,
      outputTokens: 690,
      prose: CHAT_PROSE_FINAL,
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        CHAT_STEP_EDIT_1_DONE,
        CHAT_STEP_EDIT_2_DONE,
        CHAT_STEP_SUBAGENT_DONE,
        CHAT_STEP_REASON_2_DONE,
      ],
    },
    {
      atSec: 11.4,
      liveAction: "完成",
      currentRound: 3,
      maxRounds: 12,
      tokPerSec: 64,
      inputTokens: 22400,
      outputTokens: 718,
      prose: CHAT_PROSE_FINAL,
      terminal: "done",
      steps: [
        CHAT_STEP_CTX,
        CHAT_STEP_SEARCH,
        CHAT_STEP_REASON_1_DONE,
        CHAT_STEP_EDIT_1_DONE,
        CHAT_STEP_EDIT_2_DONE,
        CHAT_STEP_SUBAGENT_DONE,
        CHAT_STEP_REASON_2_DONE,
      ],
    },
  ],
};

// ─── 2. 生成 (Generate) ───────────────────────────────────────────────────────

const GEN_PROSE =
  "站台的铸铁柱子上凝着一层白霜。林知微把流云簪别回发髻时，指尖仍残留着一丝微凉的灵力余韵。\n\n远处第一班早车尚未进站，铁轨尽头只有信号灯一明一灭。她望向站牌下那个熟悉的轮廓，确认方才的波动并未波及普通人的视线。";

export const GENERATE_SIMULATION: SurfaceSimulation = {
  surface: "generate",
  modelName: "Claude Sonnet 4.5",
  userPromptLabel: "续写指令",
  userPromptText: "续写下一段：林知微收起流云簪，观察站台周围有没有被普通人察觉。",
  durationSec: 6.2,
  changes: [],
  frames: [
    {
      atSec: 0,
      liveAction: "装配上下文与知识库…",
      currentRound: 1,
      maxRounds: 6,
      tokPerSec: 0,
      inputTokens: 16200,
      outputTokens: 0,
      prose: "",
      steps: [
        {
          id: "gen-ctx",
          round: 1,
          kind: "context",
          status: "running",
          title: "装配正文与关联条目",
          subtitle: "第十二章 · 3,420 字",
          rightMeta: "检索中…",
        },
      ],
    },
    {
      atSec: 1.1,
      liveAction: "读取条目细节 · 流云簪",
      currentRound: 1,
      maxRounds: 6,
      tokPerSec: null,
      toolProgressLabel: "读取 1/1 份条目",
      inputTokens: 17100,
      outputTokens: 48,
      prose: "",
      steps: [
        {
          id: "gen-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装配正文与关联条目",
          subtitle: "第十二章 · 3,420 字",
          rightMeta: "命中 2 条条目",
        },
        {
          id: "gen-tool",
          round: 1,
          kind: "tool",
          status: "running",
          title: "读取条目",
          subtitle: "神器流云与变身方式",
          rightMeta: "读取中…",
          progress: 0.6,
        },
      ],
    },
    {
      atSec: 2.3,
      liveAction: "思考中…",
      currentRound: 2,
      maxRounds: 6,
      tokPerSec: 59,
      inputTokens: 18400,
      outputTokens: 142,
      prose: "",
      steps: [
        {
          id: "gen-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装配正文与关联条目",
          subtitle: "第十二章 · 3,420 字",
          rightMeta: "命中 2 条条目",
        },
        {
          id: "gen-tool",
          round: 1,
          kind: "tool",
          status: "done",
          title: "读取条目",
          subtitle: "神器流云与变身方式",
          rightMeta: "已读 860 字",
          rawArgs: JSON.stringify({ entity: "林知微", file: "神器流云与变身方式.md" }, null, 2),
          rawResult: "Read 860 chars from 神器流云与变身方式.md",
        },
        {
          id: "gen-r1",
          round: 2,
          kind: "reasoning",
          status: "running",
          title: "思考中…",
          rightMeta: "86 tk",
          reasoningText: "上文刚改用「灵力」称谓，续写时顺手把流云簪收纳时的微弱灵力余韵写实，同时保持清晨旧站台的冷清节奏。",
        },
      ],
    },
    {
      atSec: 4.0,
      liveAction: "正在生成续写正文",
      currentRound: 2,
      maxRounds: 6,
      tokPerSec: 67,
      inputTokens: 18400,
      outputTokens: 295,
      prose: GEN_PROSE.slice(0, 62),
      steps: [
        {
          id: "gen-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装配正文与关联条目",
          subtitle: "第十二章 · 3,420 字",
          rightMeta: "命中 2 条条目",
        },
        {
          id: "gen-tool",
          round: 1,
          kind: "tool",
          status: "done",
          title: "读取条目",
          subtitle: "神器流云与变身方式",
          rightMeta: "已读 860 字",
        },
        {
          id: "gen-r1",
          round: 2,
          kind: "reasoning",
          status: "done",
          title: "思考过程",
          rightMeta: "1.4s · 86 tk",
          reasoningDurationSec: 1.4,
          reasoningTokens: 86,
          reasoningText: "上文刚改用「灵力」称谓，续写时顺手把流云簪收纳时的微弱灵力余韵写实，同时保持清晨旧站台的冷清节奏。",
        },
      ],
    },
    {
      atSec: 6.2,
      liveAction: "完成",
      currentRound: 2,
      maxRounds: 6,
      tokPerSec: 64,
      inputTokens: 18400,
      outputTokens: 386,
      prose: GEN_PROSE,
      terminal: "done",
      steps: [
        {
          id: "gen-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装配正文与关联条目",
          subtitle: "第十二章 · 3,420 字",
          rightMeta: "命中 2 条条目",
        },
        {
          id: "gen-tool",
          round: 1,
          kind: "tool",
          status: "done",
          title: "读取条目",
          subtitle: "神器流云与变身方式",
          rightMeta: "已读 860 字",
        },
        {
          id: "gen-r1",
          round: 2,
          kind: "reasoning",
          status: "done",
          title: "思考过程",
          rightMeta: "1.4s · 86 tk",
          reasoningDurationSec: 1.4,
          reasoningTokens: 86,
          reasoningText: "上文刚改用「灵力」称谓，续写时顺手把流云簪收纳时的微弱灵力余韵写实，同时保持清晨旧站台的冷清节奏。",
        },
      ],
    },
  ],
};

export const PARALLEL_DRAFTS: ParallelModelDraft[] = [
  {
    id: "draft-claude",
    modelName: "Claude Sonnet 4.5",
    status: "done",
    tokPerSec: 64,
    elapsedSec: 6.2,
    inputTokens: 18400,
    outputTokens: 386,
    rounds: 2,
    tools: 1,
    prose: GEN_PROSE,
    steps: GENERATE_SIMULATION.frames[GENERATE_SIMULATION.frames.length - 1].steps,
  },
  {
    id: "draft-gpt5",
    modelName: "GPT-5",
    status: "generating",
    tokPerSec: 82,
    elapsedSec: 4.1,
    inputTokens: 18400,
    outputTokens: 214,
    rounds: 1,
    tools: 0,
    prose: "清晨的站台空旷寂静，铸铁屋檐下挂着未融的寒霜。林知微抬手抚过发髻间的流云簪，余留的灵力顺着指节悄然散尽。",
    steps: [
      {
        id: "gpt-ctx",
        round: 1,
        kind: "context",
        status: "done",
        title: "装配正文与关联条目",
        subtitle: "第十二章 · 3,420 字",
        rightMeta: "命中 2 条条目",
      },
      {
        id: "gpt-r1",
        round: 1,
        kind: "reasoning",
        status: "running",
        title: "思考中…",
        rightMeta: "64 tk",
        reasoningText: "突出视觉与寒意反差，结尾给一个站牌处人物的远景停留。",
      },
    ],
  },
  {
    id: "draft-r1",
    modelName: "DeepSeek-R1",
    status: "error",
    tokPerSec: null,
    elapsedSec: 3.4,
    inputTokens: 18400,
    outputTokens: 0,
    rounds: 1,
    tools: 0,
    prose: "",
    errorText: "上游返回 429 Too Many Requests（每分钟请求已达上限）",
    steps: [
      {
        id: "r1-err",
        round: 1,
        kind: "error",
        status: "error",
        title: "上游限流 · 429",
        subtitle: "等待重试后仍超过速率上限",
        rightMeta: "3.4s",
        errorDetail: "HTTP 429: rate_limit_exceeded on provider DeepSeek Official.",
      },
    ],
  },
];

// ─── 3. 一致性检查 (Consistency Check) ─────────────────────────────────────────

export const CONSISTENCY_FINDINGS = [
  {
    id: "find-1",
    severity: "conflict" as const,
    title: "灵力感知范围前后不一致",
    location: "第十二章 · L48",
    detail: "正文描写她在五十米外感知到灵力波动，但条目「变身形象与服装」记录有效感知半径仅二十米。",
  },
  {
    id: "find-2",
    severity: "warning" as const,
    title: "旧称谓「魔力」仍出现于第 2 段对白",
    location: "第十二章 · L19",
    detail: "配角台词中仍保留旧称「魔力波动」，建议确认是否为人物刻意误称。",
  },
  {
    id: "find-3",
    severity: "pass" as const,
    title: "流云簪收放形态与耗时吻合条目",
    location: "第十二章 · L11",
    detail: "已核对「神器流云与变身方式.md」。",
  },
];

export const CONSISTENCY_SIMULATION: SurfaceSimulation = {
  surface: "consistency",
  modelName: "Claude Sonnet 4.5",
  userPromptLabel: "核对范围",
  userPromptText: "核对文档：《第十二章·清晨站台.md》（18,400 字 · 切分 3 段并行取证）· 知识库：全库",
  durationSec: 18.6,
  changes: [],
  frames: [
    {
      atSec: 0,
      liveAction: "切分核对窗口 · 3 段准备就绪",
      currentRound: 1,
      maxRounds: 8,
      tokPerSec: 0,
      inputTokens: 12000,
      outputTokens: 0,
      prose: "",
      steps: [
        {
          id: "seg-1",
          round: 1,
          kind: "segment",
          status: "running",
          title: "第 1 段 · L1–L140",
          subtitle: "取证核对中",
          rightMeta: "1/8 轮",
          progress: 0.25,
          children: [
            { id: "s1-t1", round: 1, kind: "tool", status: "running", title: "读取知识库条目", subtitle: "林知微", rightMeta: "进行中" },
          ],
        },
        {
          id: "seg-2",
          round: 1,
          kind: "segment",
          status: "running",
          title: "第 2 段 · L141–L290",
          subtitle: "取证核对中",
          rightMeta: "1/8 轮",
          progress: 0.2,
          children: [],
        },
        {
          id: "seg-3",
          round: 1,
          kind: "segment",
          status: "pending",
          title: "第 3 段 · L291–L410",
          subtitle: "等待并发槽位",
          rightMeta: "排队",
        },
      ],
    },
    {
      atSec: 2.2,
      liveAction: "2/3 段核对中 · 1 完成",
      currentRound: 3,
      maxRounds: 8,
      tokPerSec: 56,
      inputTokens: 48200,
      outputTokens: 1120,
      prose: "",
      steps: [
        {
          id: "seg-1",
          round: 1,
          kind: "segment",
          status: "done",
          title: "第 1 段 · L1–L140",
          subtitle: "已记 1 提醒 · 1 通过",
          rightMeta: "3 轮 · 已完成",
          children: [
            { id: "s1-t1", round: 1, kind: "tool", status: "done", title: "读取知识库条目", subtitle: "神器流云与变身方式", rightMeta: "已读 860 字" },
            { id: "s1-t2", round: 2, kind: "tool", status: "done", title: "记录核对结论", subtitle: "L11 通过 · L19 提醒", rightMeta: "已记录 2 项" },
          ],
        },
        {
          id: "seg-2",
          round: 1,
          kind: "segment",
          status: "running",
          title: "第 2 段 · L141–L290",
          subtitle: "对比感知半径条目",
          rightMeta: "3/8 轮",
          progress: 0.65,
          children: [
            { id: "s2-r1", round: 2, kind: "reasoning", status: "running", title: "思考中…", rightMeta: "112 tk", reasoningText: "核对第 48 行的五十米感知距离与服装条目里写明的二十米上限是否存在冲突。" },
          ],
        },
        {
          id: "seg-3",
          round: 1,
          kind: "segment",
          status: "running",
          title: "第 3 段 · L291–L410",
          subtitle: "取证核对中",
          rightMeta: "2/8 轮",
          progress: 0.4,
          children: [],
        },
      ],
    },
    {
      atSec: 5.0,
      liveAction: "完成 · 3 段 · 9 轮",
      currentRound: 9,
      maxRounds: 24,
      tokPerSec: 61,
      inputTokens: 86400,
      outputTokens: 3120,
      prose: "",
      terminal: "done",
      steps: [
        {
          id: "seg-1",
          round: 1,
          kind: "segment",
          status: "done",
          title: "第 1 段 · L1–L140",
          subtitle: "1 提醒 · 1 通过",
          rightMeta: "3 轮 · 已完成",
          children: [
            { id: "s1-t1", round: 1, kind: "tool", status: "done", title: "读取知识库条目", subtitle: "神器流云与变身方式", rightMeta: "已读 860 字" },
            { id: "s1-t2", round: 2, kind: "tool", status: "done", title: "记录核对结论", subtitle: "L11 通过 · L19 提醒", rightMeta: "已记录 2 项" },
          ],
        },
        {
          id: "seg-2",
          round: 2,
          kind: "segment",
          status: "done",
          title: "第 2 段 · L141–L290",
          subtitle: "1 冲突",
          rightMeta: "4 轮 · 已完成",
          children: [
            { id: "s2-t1", round: 1, kind: "tool", status: "done", title: "读取知识库条目", subtitle: "变身形象与服装", rightMeta: "已读 1.1k 字" },
            { id: "s2-r1", round: 2, kind: "reasoning", status: "done", title: "思考过程", rightMeta: "1.3s · 112 tk", reasoningDurationSec: 1.3, reasoningTokens: 112, reasoningText: "核对第 48 行的五十米感知距离与服装条目里写明的二十米上限是否存在冲突，确认构成冲突。" },
            { id: "s2-t2", round: 3, kind: "tool", status: "done", title: "记录核对结论", subtitle: "L48 灵力感知冲突", rightMeta: "已记录 1 项" },
          ],
        },
        {
          id: "seg-3",
          round: 3,
          kind: "segment",
          status: "done",
          title: "第 3 段 · L291–L410",
          subtitle: "无冲突",
          rightMeta: "2 轮 · 已完成",
          children: [
            { id: "s3-t1", round: 1, kind: "tool", status: "done", title: "核对时间线", subtitle: "早班车时刻表", rightMeta: "无异常" },
          ],
        },
      ],
    },
  ],
};

// ─── 4. 扮演 (Roleplay) ───────────────────────────────────────────────────────

const RP_PROSE =
  "她把围巾往上拉了半寸，只露出一双眼睛，顺着你的视线望向空荡的站台尽头。\n\n「还没来得及收好，」林知微轻声道，指尖在袖口里轻轻按住那枚已经恢复冰凉的发簪，「刚才那一下……应该没有惊动站台里的人吧？」";

export const ROLEPLAY_SIMULATION: SurfaceSimulation = {
  surface: "roleplay",
  modelName: "Claude Sonnet 4.5",
  userPromptLabel: "我",
  userPromptText: "*我推开候车室玻璃门，看见她正站在站台边沿。* 「这么冷的天，你刚才是在试流云簪吗？」",
  durationSec: 5.4,
  changes: [],
  frames: [
    {
      atSec: 0,
      liveAction: "检索角色记忆与绑定条目…",
      currentRound: 1,
      maxRounds: 6,
      tokPerSec: 0,
      inputTokens: 4800,
      outputTokens: 0,
      prose: "",
      steps: [
        {
          id: "rp-ctx",
          round: 1,
          kind: "context",
          status: "running",
          title: "装载绑定条目与记忆区",
          subtitle: "常驻 3 项 · 检索本轮触发",
          rightMeta: "检索中…",
        },
      ],
    },
    {
      atSec: 1.2,
      liveAction: "思考中…",
      currentRound: 1,
      maxRounds: 6,
      tokPerSec: 52,
      inputTokens: 5120,
      outputTokens: 96,
      prose: "",
      steps: [
        {
          id: "rp-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装载绑定条目与记忆区",
          subtitle: "常驻 3 项 · 命中「流云簪」「旧站台」",
          rightMeta: "1,240 字",
        },
        {
          id: "rp-r1",
          round: 1,
          kind: "reasoning",
          status: "running",
          title: "思考中…",
          rightMeta: "96 tk",
          reasoningText: "林知微刚收起流云簪，不想在公共场合暴露变身后的异样，先顺手记录这条「被我撞见收簪」的印象。",
        },
      ],
    },
    {
      atSec: 2.6,
      liveAction: "记录角色记忆 · 记下这件事",
      currentRound: 1,
      maxRounds: 6,
      tokPerSec: null,
      toolProgressLabel: "写入记忆区…",
      inputTokens: 5120,
      outputTokens: 148,
      prose: "",
      steps: [
        {
          id: "rp-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装载绑定条目与记忆区",
          subtitle: "常驻 3 项 · 命中「流云簪」「旧站台」",
          rightMeta: "1,240 字",
        },
        {
          id: "rp-r1",
          round: 1,
          kind: "reasoning",
          status: "done",
          title: "思考过程",
          rightMeta: "1.2s · 96 tk",
          reasoningDurationSec: 1.2,
          reasoningTokens: 96,
          reasoningText: "林知微刚收起流云簪，不想在公共场合暴露变身后的异样，先顺手记录这条「被我撞见收簪」的印象。",
        },
        {
          id: "rp-mem",
          round: 1,
          kind: "tool",
          status: "running",
          title: "记下新记忆",
          subtitle: "在清晨旧站台被发现收起流云簪",
          rightMeta: "写入中…",
          progress: 0.7,
        },
      ],
    },
    {
      atSec: 4.1,
      liveAction: "正在回应对话",
      currentRound: 2,
      maxRounds: 6,
      tokPerSec: 65,
      inputTokens: 5420,
      outputTokens: 250,
      prose: RP_PROSE.slice(0, 56),
      steps: [
        {
          id: "rp-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装载绑定条目与记忆区",
          subtitle: "常驻 3 项 · 命中「流云簪」「旧站台」",
          rightMeta: "1,240 字",
        },
        {
          id: "rp-r1",
          round: 1,
          kind: "reasoning",
          status: "done",
          title: "思考过程",
          rightMeta: "1.2s · 96 tk",
          reasoningDurationSec: 1.2,
          reasoningTokens: 96,
          reasoningText: "林知微刚收起流云簪，不想在公共场合暴露变身后的异样，先顺手记录这条「被我撞见收簪」的印象。",
        },
        {
          id: "rp-mem",
          round: 1,
          kind: "tool",
          status: "done",
          title: "记下新记忆",
          subtitle: "在清晨旧站台被发现收起流云簪",
          rightMeta: "已记入记忆区",
          rawArgs: JSON.stringify({ title: "旧站台被撞见收簪", kind: "event" }, null, 2),
          rawResult: "Memory record appended to 林知微 area.",
        },
      ],
    },
    {
      atSec: 5.4,
      liveAction: "完成",
      currentRound: 2,
      maxRounds: 6,
      tokPerSec: 62,
      inputTokens: 5420,
      outputTokens: 310,
      prose: RP_PROSE,
      terminal: "done",
      steps: [
        {
          id: "rp-ctx",
          round: 1,
          kind: "context",
          status: "done",
          title: "装载绑定条目与记忆区",
          subtitle: "常驻 3 项 · 命中「流云簪」「旧站台」",
          rightMeta: "1,240 字",
        },
        {
          id: "rp-r1",
          round: 1,
          kind: "reasoning",
          status: "done",
          title: "思考过程",
          rightMeta: "1.2s · 96 tk",
          reasoningDurationSec: 1.2,
          reasoningTokens: 96,
          reasoningText: "林知微刚收起流云簪，不想在公共场合暴露变身后的异样，先顺手记录这条「被我撞见收簪」的印象。",
        },
        {
          id: "rp-mem",
          round: 1,
          kind: "tool",
          status: "done",
          title: "记下新记忆",
          subtitle: "在清晨旧站台被发现收起流云簪",
          rightMeta: "已记入记忆区",
          rawArgs: JSON.stringify({ title: "旧站台被撞见收簪", kind: "event" }, null, 2),
          rawResult: "Memory record appended to 林知微 area.",
        },
      ],
    },
  ],
};

// ─── Scenario mutation helpers (error / truncated / stopped) ──────────────────

export function applyScenarioToFrame(
  frame: TraceFrame,
  scenario: RunScenario,
): TraceFrame {
  if (scenario === "normal") return frame;

  if (scenario === "error") {
    const errSteps = frame.steps.slice(0, Math.max(1, Math.min(3, frame.steps.length))).map((s) =>
      s.status === "running" ? { ...s, status: "done" as const } : s,
    );
    const attemptStep: TraceStep = {
      id: "err-attempt",
      round: 2,
      kind: "model-attempt",
      status: "done",
      title: "模型组回退 · 主力写作组",
      subtitle: "1. Claude Sonnet 4.5 失败 → 切换 GPT-5",
      rightMeta: "自动切换",
      rawResult: "Candidate #1 returned 429 rate_limit_exceeded; fallback candidate #2 timed out after 10s.",
    };
    const errorStep: TraceStep = {
      id: "err-terminal",
      round: 2,
      kind: "error",
      status: "error",
      title: "上游连接超时（HTTP 429 / 504）",
      subtitle: "第 2 轮工具结果回传阶段中止",
      rightMeta: "请求失败",
      errorDetail:
        "Provider \"Anthropic / 主力写作组\" failed at round 2: 429 Too Many Requests (retry-after: 18s).\n已完成的前置检索与第 1 轮结果仍保留在上方轨迹中。",
    };
    return {
      ...frame,
      tokPerSec: null,
      liveAction: "运行出错 · 第 2 轮 · 上游连接超时（429）",
      terminal: "error",
      terminalMessage: "运行出错 · 第 2 轮 · 上游连接超时（429）",
      prose: "",
      steps: [...errSteps, attemptStep, errorStep],
    };
  }

  if (scenario === "truncated") {
    const baseSteps = frame.steps.map((s) =>
      s.status === "running" ? { ...s, status: "done" as const } : s,
    );
    const truncStep: TraceStep = {
      id: "trunc-warn",
      round: frame.currentRound,
      kind: "truncation",
      status: "warning",
      title: "思考与输出达到单次上限 · 已自动续写 1 次后仍触顶",
      subtitle: "max_output_tokens = 4,096",
      rightMeta: "已截断",
      rawResult: "finish_reason: length (output_cap). Partial prose preserved below.",
    };
    return {
      ...frame,
      tokPerSec: 52,
      liveAction: "输出被上限截断",
      terminal: "truncated",
      terminalMessage: "输出被上限截断 · 已保留已生成内容",
      prose: frame.prose || "（已生成的前半段正文已保留在下方，可在设置中调高单次输出上限或发送「继续」。）",
      steps: [...baseSteps, truncStep],
    };
  }

  // stopped
  const stoppedSteps = frame.steps.map((s) =>
    s.status === "running"
      ? { ...s, status: "warning" as const, rightMeta: "已手动停止", progress: undefined }
      : s,
  );
  return {
    ...frame,
    tokPerSec: null,
    liveAction: "已手动停止",
    terminal: "truncated",
    terminalMessage: `已手动停止 · 停在第 ${frame.currentRound} 轮`,
    steps: stoppedSteps,
  };
}
