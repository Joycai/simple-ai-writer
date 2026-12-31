import type { AgentEvent } from "../../lib/agent/events";
import type { TaskWorkspaceHandle } from "../../lib/agent/taskWorkspace";
import type { SubAgentKind } from "../../lib/agent/subagentModel";
import type { MessageContent, StreamMessage } from "../../lib/ai/types";
import type { FacetImageCandidate } from "../../lib/context/facetImages";
import type { RoleplaySessionMeta } from "../../lib/roleplay/context";
import type { MemoryPatch } from "../../lib/roleplay/memory";
import type {
  AgentKind,
  AuthorPersona,
  FacetStateChange,
  MemoryRecord,
  RoleKnowledgeConfig,
  RoleplayAgent,
  SceneTurn,
} from "../../lib/roleplay/model";
import type { SceneRecap } from "../../lib/roleplay/recap";
import type { PreflightEstimate, TurnContextTrace } from "../../lib/roleplay/trace";
import type { AreaSummary } from "../../lib/roleplay/area";
import type { SceneReader } from "../../lib/roleplay/sceneTools";
import type { AttachedItem } from "../../lib/lore/aiTask";

export interface Job {
  authorIndex: number;
  agentId: string;
  /** 上线的内容：作者原文 + `@` 引用内联进来的材料。 */
  wire: MessageContent;
  wireText: string;
  imagePaths: string[];
  /** 旧缓存没有记录这一问是否已组装，重试时从对话记录重建。 */
  reseed?: boolean;
  restored?: boolean;
  /** 检索用的纯文本（图片没有词可匹配）。 */
  match: string;
  /**
   * `@` 引用把正文内联进 `wire` 的知识库条目（dirPath）。
   *
   * 引用块和自动检索是两条各自独立的路：不告诉后者「这一份已经在问句里了」，
   * 同一条 index.md 会在同一次请求里出现两遍。
   */
  refDirs: string[];
  /**
   * 这一问已经进过 `history` 了。
   *
   * 重试必须知道这件事：`runJob` 是**就地** push 进 `session.history` 的，所以
   * 原样重跑一遍会让同一句话在上下文里出现两次。置上之后重试直接拿现有历史
   * 开跑——失败的是模型调用，不是这一问的组装。
   */
  committed?: boolean;
  /** A retry reuses what matched that turn without saving image bytes in history. */
  facetImages?: readonly FacetImageCandidate[];
  contextTrace?: TurnContextTrace;
}

/** 一个活着的会话。只有被打开过的 agent 才有。 */
export interface LiveSession {
  /** 显示用的对话，**从 transcript 派生**——不从 session.json 来。 */
  turns: SceneTurn[];
  initialFacetStates?: readonly FacetStateChange[];
  /**
   * 当前这一场是第几场（`peekNextArchiveNo` 的口径：最大归档号 + 1）。
   *
   * **不按 `listArchives().length + 1` 数**——作者手删过一场归档之后两者就错开，
   * 而记忆记录里的场号是按前者写下的。存在会话上而不是每处现算，是因为记事本
   * 面板要用它判断「这条记忆是不是本场记的」：不是本场的，那个「第 14 轮」的
   * 跳转按钮指向的是**另一场**的第 14 轮，点下去只会跳到一段不相干的对话。
   */
  sceneNo: number;
  /** 本次运行的执行日志，按轮号。只在内存：它是调试信息，不是作品。 */
  log: Record<number, AgentEvent[]>;
  history: StreamMessage[] | null;
  meta: RoleplaySessionMeta | null;
  /** 流式中的回复正文。 */
  streaming: string;
  /** 本轮的执行日志（还没有轮号可挂）。 */
  liveLog: AgentEvent[];
  usage: { inputTokens: number; outputTokens: number; cost: number } | null;
  /** 失效的绑定（条目/特征已删）。基线哈希在 `RoleplayAgent.contextHash` 上。 */
  stalePaths: string[];
  /** 这个 agent 的记忆，记事本面板的数据源；写入后同步更新。 */
  memory: MemoryRecord[];
  /** 磁盘上的记忆已经变了，但注入块还没刷新（见 refreshMemoryBlock 的四个时刻）。 */
  memoryStale: boolean;
  workspace: TaskWorkspaceHandle | null;
  /**
   * 这一轮是被作者按停的（不是报错）。
   *
   * 和 `error` 分开，因为它们不是同一件事：报错是「出了问题」，按停是「我不想
   * 要这一条了」。但**后果一样**——这一问已经在 transcript 里，却没有回复。所以
   * 两边都通向同一个 `retry`。
   */
  stopped: boolean;
  /**
   * 每一轮的取材事实：常驻了哪些条目、检索命中了什么、想起了记忆区里的哪几条、
   * 作者 `@` 了什么。稿面上那道「想起了…」的痕迹和取材条都读它。
   *
   * **按轮号存而不是只留最新一条**：作者往回翻的时候，第 12 轮为什么那么答，
   * 要能在第 12 轮的位置看见。`log` 也是这么存的，`rewind` 一起按轮号截断。
   *
   * 曾经这里只有一个 `recalled`（每轮想起了哪几条）。它现在是
   * `contextTrace[n].area` 的一部分——两份真相迟早会对不上，而它们本来就是同
   * 一次检索的产物。
   *
   * 和 `log` 一样**只在内存**：它是「为什么这么答」的旁证，不是作品。代价是
   * 重启后历史轮次没有痕迹，界面必须把「本次运行之前没有记录」和「这一轮什么
   * 都没命中」说成两句话——后者是有价值的信息，不能被前者吞掉。
   */
  contextTrace: Record<number, TurnContextTrace>;
  /**
   * 这一场关掉了哪些子代理。**只减不增**——芯片关不出一个没绑模型的子代理来。
   *
   * 存在会话上而不是 agentStore：对话助手和三个并发的扮演 agent 是四段互不相干
   * 的对话，共用一份「本次关掉了什么」就等于互相改设置。
   */
  disabledSubAgents: SubAgentKind[];
  /**
   * 任务工作区的 id，跨重启活下来。
   *
   * 存在会话上而不是 `RoleplayAgent` 上：它跟着**这一场**走，「新开会话」就该
   * 换一个。（`RoleplayAgent.taskId` 曾经存在过，但从来没有人写回去，所以每次
   * 重启都会新建一个再也没人认领的工作区目录。）
   */
  taskId: string | null;
  /**
   * `history` 变过几次。
   *
   * 上下文构成条要靠它才知道该重算：那个数组是**就地** push 的（`runJob` 里
   * 的注入、提问、runAgent 自己的工具轮），引用从头到尾不变，React 看不见。
   *
   * **就地改一条消息的 `content` 也算**，而且是更容易漏的那一半：
   * `refreshBoundBlock` / `refreshMemoryBlock` / `refreshSystemPrompt` 全都刻意
   * 不换消息对象（`meta` 和账本按身份持有它们），于是连 `meta` 的引用都不动。
   * 凡是走这条路的地方，`patchSession` 必须自己带上一次 `+ 1`——否则作者点完
   * 「刷新绑定」，构成条会一直画着刷新之前的尺寸。见 05-implementation-notes §12。
   */
  contextVersion: number;
  error: string | null;
  /**
   * 上一次跑过的作业，重试用。重试入口只在 `error` 亮着时露出——「重试」在这里
   * 的含义是**这一轮压根没有回复**（网络断了、密钥不对、模型返回错误）。模型
   * 答了、只是答得不合意，不属于这一类：那已经是 transcript 里的一轮。
   */
  lastJob: Job | null;
}

export interface RoleplayState {
  projectPath: string | null;
  loaded: boolean;
  rosterError: string | null;

  order: string[];
  agents: Record<string, RoleplayAgent>;
  authorPersona: AuthorPersona;

  sessions: Record<string, LiveSession>;
  activeAgentId: string | null;

  /** 正在生成的 agentId。上限 MAX_CONCURRENT_RUNS。 */
  running: string[];
  /** 正在手动归纳的 agentId（compactNow）。归纳期间不接受发送。 */
  compacting: string[];
  /** 排队中的作业，FIFO。 */
  queue: Job[];
  aborts: Record<string, AbortController>;
  /** 有新回复但作者没看的 agent。 */
  unread: Record<string, boolean>;
  /** 绑定的设定在会话开始后被改过。 */
  stale: Record<string, boolean>;
  /**
   * 每个 agent 的**首轮预估**：还没开口之前，下一次发送会带上多大的 system 层 /
   * 绑定块 / 记忆块，以及哪些条目会常驻。
   *
   * 放在 store 级而不是 `LiveSession` 上，理由和 `stale` 一样：`checkBindings`
   * 跑遍整个花名册，而没打开过的 agent 根本没有会话。**没有基线的 agent 也在
   * 这里**——它恰恰是最需要预估的那个（见 `checkBindings` 的注释）。
   *
   * 不含检索：那取决于作者还没打出来的那句话。少一段已知的未知，好过多一段
   * 编出来的确定。
   */
  preflight: Record<string, PreflightEstimate>;
  /**
   * 项目里所有的记忆区，含条目数和占用情况。绑定选择器读它。
   *
   * 单独一份而不是挂在 agent 上：空闲的区**不属于任何 agent**，那正是继承要用
   * 到的那一批。
   */
  areas: AreaSummary[];

  load: (projectPath: string) => Promise<void>;
  reset: () => void;

  createAgent: (draft: AgentDraft, areaChoice?: string | null) => Promise<string | null>;
  updateAgent: (id: string, draft: AgentDraft, areaChoice?: string | null) => Promise<void>;
  removeAgent: (id: string) => Promise<void>;
  /**
   * 转场：把当前这一场封存进 `archive/`，agent 从空白开始。设定、绑定、人设卡
   * 全部保留——「重新开始」不该等于删了重建。
   *
   * 两支（`docs/feature/roleplay/06-scene-and-memory-area.md` §5）：
   * - `fresh` 另起一场，和上一场无关，可选一并清空记忆。
   * - `continue` 接续（客厅 → 卧室）：先让**角色自己**写一份前情，再封存。
   *   细节不留，前情留下。
   */
  canChangeScene: (id: string) => boolean;
  newSession: (id: string, opts: NewSessionOptions) => Promise<boolean>;
  /**
   * 只跑摘要，不封存——给「接续」的预览用。作者看过、改过，再调 `newSession`
   * 把它带进去。返回 null 表示跑不出来（原因已经写进 `session.error`）。
   */
  previewRecap: (id: string, brief: string) => Promise<SceneRecap | null>;
  setAuthorPersona: (persona: AuthorPersona) => Promise<void>;
  /**
   * 只为这一个 agent 覆盖「我此刻是谁」。`null` = 撤销覆盖，跟回全局。
   *
   * 有这一层是因为作者不一定用同一个身份面对所有角色：对甲是「桐谷萤」，对乙
   * 可能是「一个陌生人」。类型上一直有（`RoleplayAgent.authorPersona`，`runJob`
   * 也一直读它），只是没有入口。
   */
  setAgentPersona: (id: string, persona: AuthorPersona | null) => Promise<void>;
  setAgentModel: (id: string, modelId: string | null) => Promise<void>;
  /** 这一场开/关一个子代理。只减不增，见 `LiveSession.disabledSubAgents`。 */
  toggleSubAgent: (id: string, kind: SubAgentKind) => void;

  select: (id: string | null) => Promise<void>;
  /** Ensure a session's persisted history/memory are loaded without switching `activeAgentId`. */
  ensureSession: (id: string) => Promise<void>;
  /** `quote` = 编辑器里选中的正文，随这一条消息上线（transcript 里仍只存作者敲的字）。 */
  send: (agentId: string, text: string, refs?: AttachedItem[], quote?: string) => Promise<void>;
  stop: (agentId: string) => void;
  /**
   * 作者的「立即归纳」：force 档折叠，不看自动归纳开关、不看阈值（同
   * agentStore.compactChatNow）。落地后的摘要落盘与记忆块刷新走 lib 的
   * afterCompaction——和自动那条路是同一步。
   */
  compactNow: (agentId: string) => Promise<void>;
  /** 重跑上一次失败的作业。只在 `session.error` 亮着时有意义。 */
  retry: (agentId: string) => void;
  /**
   * 回退到某一个作者轮：那一轮及其之后的全部记录被撤销，原文交还给调用方去
   * 重编辑。返回被撤销的那一句，agent 不存在 / 正在跑 / 轮号不对时返回 null。
   */
  rewind: (agentId: string, turnIndex: number) => Promise<string | null>;
  dequeue: (agentId: string) => void;
  promote: (agentId: string) => void;
  refreshBinding: (agentId: string) => Promise<void>;
  /** 把磁盘上的记忆重新灌进注入块（作者手动，或改过记事本之后）。 */
  refreshMemory: (agentId: string) => Promise<void>;
  /** 记事本面板的编辑入口。作者和角色共同维护这一本。 */
  addMemory: (agentId: string, rec: {
    kind: MemoryRecord["kind"]; title: string; body: string; subject: string | null;
    keys?: string[];
  }) => Promise<void>;
  reviseMemory: (
    agentId: string, id: string, patch: MemoryPatch,
  ) => Promise<void>;
  checkBindings: () => Promise<void>;
  /** 重扫记忆区列表。建/绑/解绑之后调。 */
  refreshAreas: () => Promise<void>;
  /**
   * 把一个 agent 绑到某个区上。`"new"` = 新建一个空的，`null` = 解绑。
   *
   * 一个区同时只能挂在一个 agent 上，所以这里会先把它从别人身上摘下来——由这一处
   * 统一维护，比让每个调用方自己记得靠谱。
   */
  bindArea: (agentId: string, target: string | "new" | null) => Promise<void>;
  /** 旁白的只读通道；传给 ToolContext.scenes。 */
  sceneReader: () => SceneReader;
}

interface NewSessionOptions {
  mode: "fresh" | "continue";
  /** 仅 `fresh`：连记忆一起封存。接续不给这个选项——它明摆着要保留。 */
  clearMemory?: boolean;
  /**
   * 仅 `continue`：已经确认过的前情。
   *
   * 由调用方传进来而不是在这里现跑，是因为作者要先看一眼、能改——一份会成为
   * 角色长期记忆的东西，不该在他没看见的时候就落盘。
   */
  recap?: SceneRecap;
}

export interface AgentDraft {
  kind: AgentKind;
  name: string;
  primaryDirPath: string | null;
  boundPaths: string[];
  knowledge?: RoleKnowledgeConfig;
  modelId: string | null;
  instruction: string;
  /** Initial persisted area id for direct creation callers. The editor passes its explicit area choice separately. */
  areaId?: string | null;
}
