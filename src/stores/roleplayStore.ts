import { isGroupSelection, resolveModelSelection } from "../lib/ai/modelGroups";
import { distributionAllows } from "../lib/distribution";
/**
 * 互动式角色扮演的状态：花名册 + 每个 agent 的活会话 + 并发闸。
 *
 * ## 为什么是一个新 store 而不是改造 agentStore
 *
 * `agentStore` 从字段设计上就是「当前只有一个对话」（`turns` / `chatHistory` /
 * `chatRunning` / `chatAbort` / `chatSessionId` … 全是单值）。把它改成
 * `Map<id, Session>` 会波及 AgentChat、AiDrawer、审批队列、任务工作区——用一次
 * 高风险重构换「代码复用」。这里天然就是 `Record<agentId, …>`，而 agentStore
 * 一行不改。
 *
 * 复用的接缝落在 `runAgent()` 和 `lib/roleplay/context`，**不在
 * `agentStore.sendChat()`**：那 270 行里塞满了写作助手专有的东西（文档焦点、
 * 故事记忆、计划模式、任务清单），扮演一样都不需要。
 *
 * ## 三条落在这个文件里的不变量
 *
 * 1. **transcript 先写、后跑模型。** 作者按下发送的那一刻字就落盘了；模型
 *    调用失败、被中止、应用崩溃，都不该让作者写的那句话消失。
 * 2. **绑定块的对象身份由 meta 持有**（见 lib/roleplay/context），所以刷新
 *    绑定是就地改 content，不是换消息。
 * 3. **旁白的 SceneReader 每次都读盘**，因为 ToolContext 是运行快照，而作者
 *    完全可能在旁白思考的这十几秒里去和别的角色聊了三轮。
 */

import { create } from "zustand";
import i18n from "../i18n";
import { useComposerStore } from "./composerStore";
import { backupFile, snapshotFile } from "../lib/agent/backup";
import { appendAgentEventTo, type AgentEvent } from "../lib/agent/events";
import { createStreamThrottle } from "../lib/agent/streamThrottle";
import { summarizeForCompaction } from "../lib/agent/compactRun";
import { compactTriggerFor } from "../lib/agent/compact";
import { presetFor, subAgentsFor } from "../lib/roleplay/presets";
import { routeTools } from "../lib/agent/routing";
import { repairToolCallPairing, runAgent } from "../lib/agent/runtime";
import { createTaskWorkspace, type TaskWorkspaceHandle } from "../lib/agent/taskWorkspace";
import {
  resolveSubAgentConn, withSessionOverrides, type SubAgentKind,
} from "../lib/agent/subagentModel";
import { toolAppState } from "./toolAppState";
import { useAppStore } from "./appStore";
import { connOptions, plannedLimits, resolveConn } from "../lib/ai/conn";
import { canAutoSelectAsChat, canSeeImages, costFor } from "../lib/ai/configDb";
import { imagePart, imagesWithinBudget } from "../lib/ai/imagePart";
import { recordRunOutcome } from "../lib/ai/modelHealth";
import type { MessageContent, StreamMessage } from "../lib/ai/types";
import { measureCharsPerToken } from "../lib/context/budget";
import { projectedFacetImageReport, type FacetImageCandidate } from "../lib/context/facetImages";
import { prepareTurnFacetImages } from "../lib/context/prepareTurnFacetImages";
import { loadWorkspaceInstructions, workspaceInstructionsForBudget } from "../lib/context/workspaceInstructions";
import { messageCeilingFor } from "../lib/agent/toolCost";
import { hashText } from "../lib/context/memory";
import { loadApiKey } from "../lib/keyStore";
import { imageForModel } from "../lib/image/normalize";
import { notify } from "../lib/notify";
import {
  boundFacetImages, buildBoundContent, buildSystemPrompt, contextSignature, ensureBlocks,
  recordPrimaryCore, refreshBoundBlock, residentCoreDirs,
  refreshMemoryBlock, refreshSystemPrompt,
  type BoundContent, type RoleplaySessionMeta,
} from "../lib/roleplay/context";
import { roleplayStateContext, roleplayTurnWindow } from "../lib/roleplay/facetState";
import {
  defaultCharacterKnowledge, effectiveKnowledge, residentPathsForAgent,
  resolveCharacterKnowledge, sanitizeKnowledge,
} from "../lib/roleplay/knowledge";
import {
  addRecord, dropRecordsFrom, dropSceneRecords, loadMemoryDoc, reviseRecord, saveMemoryDoc,
  takeSinkable,
  type MemoryDoc, type MemoryPatch,
} from "../lib/roleplay/memory";
import type { AgentMemoryStore } from "../lib/roleplay/memoryTools";
import {
  AREA_BUDGET_TOKENS, ARCHIVE_DETAIL_LIMIT, MAX_CONCURRENT_RUNS, NO_PERSONA,
  ROSTER_PREVIEW_CHARS, generateAgentId,
  type AgentKind, type AuthorPersona, type FacetStateChange, type MemoryRecord,
  type RoleKnowledgeConfig, type RoleplayAgent, type SceneTurn,
} from "../lib/roleplay/model";
import { scriptPreview } from "../lib/roleplay/markup";

import { runSceneRecap, type SceneRecap } from "../lib/roleplay/recap";
import {
  conversationReader, inspectAgent, loadStaticContext, prepareContinuedHistory,
  prepareSeededHistory, compactSceneNow, refreshRoleplayFacetImages,
} from "../lib/roleplay/run";
import {
  namedRefs, type PreflightEstimate, type TurnContextTrace,
} from "../lib/roleplay/trace";
import {
  addAreaEntry, areaDir, areaEntities, createArea, deleteAreaEntry, generateAreaId, isValidAreaId, listAreas, loadAreaMeta,
  saveAreaMeta, scanArea, type AreaMeta, type AreaSummary,
} from "../lib/roleplay/area";
import type {
  AreaNote, ArchiveInfo, SceneInfo, SceneReader, SceneSlice,
} from "../lib/roleplay/sceneTools";
import { currentSceneNo } from "../lib/roleplay/scene";
import {
  hasQueuedJob,
  nextRunnableJobIndex,
  onRoleplaySlotReleased,
  releaseRoleplaySlot,
  tryAcquireRoleplaySlot,
} from "../lib/roleplay/scheduler";
import {
  agentDir, archiveDir, archiveSession, deleteAgentDir, listArchives, loadPersonaCard, loadRoster,
  loadSession, loadSummary, memoryPath, peekNextArchiveNo, readPersonaSource, personaPath, rosterPath, saveRoster, savePersonaCard,
  saveSession, saveSummary, sessionPath, summaryPath, transcriptPath,
  type ArchivedScene,
} from "../lib/roleplay/store";
import {
  appendTurn, loadTranscript, renderTranscript, truncateTurns, type ParsedTranscript,
} from "../lib/roleplay/transcript";
import { fileExists, readFile, removeDir, removeFile, renamePath, writeFile } from "../lib/fs/fileio";
import { MAX_IMAGE_BYTES } from "../lib/fs/images";
import { parseFrontmatter } from "../lib/fs/markdown";
import { contributingEntities } from "../lib/context/loreSelect";
import { readEntityFile } from "../lib/lore/entity";
import type { AttachedItem } from "../lib/lore/aiTask";
import type { LoreEntity, LoreIndex } from "../lib/lore/model";
import { baseName } from "../lib/paths";
import { removeRoleplayStash, sweepRoleplayStash } from "../lib/agent/chatStash";
import { useLoreStore } from "./loreStore";
import { useAgentStore } from "./agentStore";
import { useAiStore } from "./aiStore";

interface Job {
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

interface RoleplayState {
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

function emptySession(): LiveSession {
  return {
    turns: [], sceneNo: 1, log: {}, history: null, meta: null, streaming: "", liveLog: [],
    usage: null, stalePaths: [], memory: [], memoryStale: false,
    workspace: null, stopped: false, contextTrace: {}, disabledSubAgents: [], taskId: null,
    contextVersion: 0, error: null, lastJob: null,
  };
}

function indexByDir(loreIndex: LoreIndex): Map<string, LoreEntity> {
  const byDir = new Map<string, LoreEntity>();
  for (const entities of Object.values(loreIndex)) {
    for (const e of entities ?? []) byDir.set(e.dirPath, e);
  }
  return byDir;
}

function latestUnansweredTurn(turns: readonly SceneTurn[]): SceneTurn | undefined {
  let end = turns.length;
  while (end > 0 && turns[end - 1].speaker === "agent") end--;
  const author = turns[end - 1];
  if (!author || !author.text.trim()) return undefined;
  // Queued questions can reach disk before the previous reply. Legacy
  // replies without a parent use their position in the transcript.
  return turns.slice(end).some((turn) => turn.replyTo === undefined || turn.replyTo === author.index)
    ? undefined : author;
}

export const useRoleplayStore = create<RoleplayState>((set, get) => {
  /** 局部更新一个会话，缺席时先建一个空的。 */
  const patchSession = (id: string, patch: (s: LiveSession) => LiveSession) =>
    set((st) => ({
      sessions: { ...st.sessions, [id]: patch(st.sessions[id] ?? emptySession()) },
    }));

  /**
   * transcript 的追加，按 agent 串行化；轮号在链内、追加前一刻才算出。
   *
   * 没有这条链时有一个窄但真实的竞态：发送在生成中是允许的（排队 UI 就是为此
   * 存在的），作者恰好在角色回复落盘的同一瞬按下发送，两条路径各自从**还没
   * patch 的旧 state** 读 `turns.length` 会算出同一个轮号——transcript 里出现
   * 两条 `[N]`，解析时被重排，wire history 和稿面就此错位。
   *
   * 模式同 loreStore 的扫描链：失败不楔死链（存进表里的是 catch 过的），但
   * 错误原样抛给本次调用方。
   */
  const fileChanges: Partial<Record<string, Promise<unknown>>> = {};
  let pendingSends = new Map<string, { tail: Promise<void> }>();
  let slotSeq = 0;
  const activeSlotKeys = new Set<string>();
  const releaseAllSoloSlots = () => {
    for (const key of [...activeSlotKeys]) {
      activeSlotKeys.delete(key);
      releaseRoleplaySlot(key);
    }
  };
  let bindingCheckSequence = 0;
  /** Register synchronously so scene transitions, rewind, and user/agent notes share file order. */
  async function acquireFileChange(path: string): Promise<() => void> {
    const prev = fileChanges[path];
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    fileChanges[path] = next;
    await prev;
    return () => {
      if (fileChanges[path] === next) delete fileChanges[path];
      release();
    };
  }
  async function queueFileChange<T>(path: string, write: () => Promise<T>): Promise<T> {
    const release = await acquireFileChange(path);
    try { return await write(); }
    finally { release(); }
  }
  const appendTurnChained = (
    agentId: string,
    make: () => Omit<SceneTurn, "index">,
  ): Promise<SceneTurn> => {
    const { projectPath } = get();
    if (!projectPath) return Promise.reject(new Error("project closed"));
    const path = transcriptPath(projectPath, agentId);
    const lifetime = pendingSends;
    const active = () => lifetime === pendingSends && !!get().agents[agentId];
    return queueFileChange(path, async () => {
      if (!active()) throw new Error("scene closed");
      const turns = get().sessions[agentId]?.turns ?? [];
      const turn: SceneTurn = { ...make(), index: turns.length + 1 };
      await appendTurn(path, agentId, turn);
      if (!active()) throw new Error("scene closed");
      patchSession(agentId, (s) => ({ ...s, turns: [...s.turns, turn] }));
      return turn;
    });
  };

  type RosterUpdate = (state: RoleplayState) => Partial<RoleplayState>;
  type Rollback = () => Promise<void>;
  function writeRoster(project: string, state: RoleplayState) {
    return saveRoster(project, {
      authorPersona: state.authorPersona,
      agents: state.order.flatMap(id => state.agents[id] ?? []),
    });
  }

  // Background updates and editor commits must share one file queue. Read the
  // latest roster inside it so an older turn-count flush cannot undo an edit.
  const persistRoster = async () => {
    const { projectPath } = get();
    const lifetime = pendingSends;
    if (!projectPath) return;
    try {
      await queueFileChange(rosterPath(projectPath), async () => {
        if (lifetime === pendingSends) await writeRoster(projectPath, get());
      });
    } catch (e) { console.warn("[roleplay] roster save failed:", e); }
  };

  async function commitRoster(project: string, prepare: (undo: Rollback[]) => Promise<RosterUpdate>) {
    const lifetime = pendingSends;
    return queueFileChange(rosterPath(project), async () => {
      const current = () => project === get().projectPath && lifetime === pendingSends;
      if (!current()) throw new Error("Roleplay project changed");
      const undo: Rollback[] = [];
      try {
        const change = await prepare(undo);
        if (!current()) throw new Error("Roleplay project changed");
        const state = get();
        await writeRoster(project, { ...state, ...change(state) });
        if (current()) set(change);
      } catch (error) {
        for (const restore of undo.reverse()) {
          try { await restore(); }
          catch (rollbackError) { console.error("[roleplay] rollback failed:", rollbackError); }
        }
        throw error;
      }
    });
  }

  async function newArea(project: string, name: string, now: number, undo: Rollback[]) {
    const rand = Math.random();
    const dir = areaDir(project, generateAreaId(now, rand));
    if (await fileExists(dir)) throw new Error("Memory area id already exists");
    undo.push(async () => { if (await fileExists(dir)) await removeDir(dir); });
    return createArea(project, i18n.t("roleplay.area.defaultName", { name }), now, rand);
  }

  async function changeAreaOwner(project: string, meta: AreaMeta, next: AreaMeta, undo: Rollback[]) {
    undo.push(() => saveAreaMeta(project, meta));
    await saveAreaMeta(project, next);
  }
  async function applyAreaChoice(project: string, agent: Pick<RoleplayAgent, "id" | "name" | "areaId">,
    target: string | null, undo: Rollback[], newAreaName = agent.name): Promise<string | null> {
    if (target === agent.areaId) return target;
    const meta = target === "new"
      ? await newArea(project, newAreaName, Math.floor(Date.now() / 1000), undo)
      : target ? await loadAreaMeta(project, target, true) : null;
    const nextId = meta?.id ?? null;
    const holder = nextId && get().order.find(id => id !== agent.id && get().agents[id]?.areaId === nextId);
    if (holder) throw new Error(i18n.t("roleplay.area.takenBy", { name: get().agents[holder].name }));
    if (agent.areaId && await fileExists(areaDir(project, agent.areaId))) {
      const old = await loadAreaMeta(project, agent.areaId, true);
      await changeAreaOwner(project, old, { ...old, boundTo: null, formerName: agent.name }, undo);
    }
    if (meta) await changeAreaOwner(project, meta, { ...meta, boundTo: agent.id }, undo);
    return nextId;
  }
  const persistSession = async (projectPath: string, agentId: string) => {
    const s = get().sessions[agentId];
    if (!s) return;
    const job = s.error || s.stopped ? s.lastJob : null;
    const author = job ? latestUnansweredTurn(s.turns) : undefined;
    const retry = job && author?.index === job.authorIndex ? {
      authorIndex: job.authorIndex, authorText: author.text,
      wireText: job.wireText, match: job.match, refDirs: job.refDirs, imagePaths: job.imagePaths,
      facetImages: job.facetImages?.map(({ entityDir, entityLabel, facetFile, facetTitle, imageId }) => ({
        entityDir, entityLabel, facetFile, facetTitle, imageId,
      })),
      committed: !!job.committed, error: s.error,
    } : undefined;
    if (!retry && (!s.history || !s.meta)) return;
    await saveSession(projectPath, agentId, !(retry && job?.reseed) && s.history && s.meta ? {
      history: s.history,
      snapshot: { turns: [], history: s.history, meta: s.meta, usage: null, taskId: s.taskId },
      boundBlock: s.meta.boundBlock,
      memoryBlock: s.meta.memoryBlock,
      facetStateKey: s.meta.facetStateKey,
    } : null, retry);
  };

  /**
   * 记忆的读改写，全部经过这里。
   *
   * **写前必备份**（`backupFile`，与所有 L1 写工具一致）——这是 L1 唯一的安全阀。
   * 写完不刷新注入块，只标 `memoryStale`：刷新有它自己的四个时刻（见
   * lib/roleplay/context 的 refreshMemoryBlock），在写入的当下刷新会让每记一件
   * 事就作废一次 prompt 缓存前缀，换来零收益。
   */
  const mutateMemory = async (
    agentId: string,
    change: (doc: MemoryDoc) => { doc: MemoryDoc; record: MemoryRecord } | null | Promise<{ doc: MemoryDoc; record: MemoryRecord }>,
  ): Promise<MemoryRecord | null> => {
    const { projectPath } = get();
    if (!projectPath) return null;
    const path = memoryPath(projectPath, agentId);
    const lifetime = pendingSends;
    return queueFileChange(path, async () => {
      if (lifetime !== pendingSends || !get().agents[agentId]) return null;
      const doc = await loadMemoryDoc(path, true);
      const result = await change(doc);
      if (!result) return null;
      await backupFile(projectPath, path);
      await saveMemoryDoc(path, agentId, result.doc);
      if (lifetime === pendingSends && get().agents[agentId]) {
        patchSession(agentId, (s) => ({ ...s, memory: result.doc.records, memoryStale: true }));
      }
      return result.record;
    });
  };

  /**
   * 重算一个 agent 的首轮预估。
   *
   * `checkBindings` 会顺带刷新全部 agent 的，但它只在**知识库重扫**之后跑——
   * 而改人设卡、改身份、手改 memory.md 都不会重扫知识库。这两条路（刷新绑定 /
   * 刷新记忆）是作者显式改动静态上下文的入口，各自补一次。
   */
  const refreshPreflight = async (agentId: string) => {
    const { projectPath } = get();
    const agent = get().agents[agentId];
    if (!projectPath || !agent) return;
    const { preflight } = await inspectAgent({
      projectPath, agent,
      persona: agent.authorPersona ?? get().authorPersona,
      loreIndex: useLoreStore.getState().index,
    });
    set((st) => ({ preflight: { ...st.preflight, [agentId]: preflight } }));
  };

  /**
   * 起跑一个作业。
   *
   * 作者轮**已经**在 `send` 里落盘了——这里只负责跑模型和写回复。分开是因为
   * 这两件事的失败后果完全不同：写不进 transcript 是数据丢失，跑不动模型只是
   * 一次重试。
   */
  const runJob = async (job: Job, slotKey: string) => {
    const release = () => {
      if (activeSlotKeys.delete(slotKey)) releaseRoleplaySlot(slotKey);
    };
    const finishEarly = () => {
      set((st) => ({ running: st.running.filter((x) => x !== job.agentId) }));
      release();
    };
    if (!distributionAllows("roleplay")) {
      finishEarly();
      return;
    }
    const { projectPath } = get();
    const agent = get().agents[job.agentId];
    if (!projectPath || !agent) {
      finishEarly();
      return;
    }

    const persistRun = () => persistSession(projectPath, job.agentId)
      .catch((error: unknown) => console.warn("[roleplay] session cache write failed", error));
    const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
    const resolved = resolveConn(models, providers, agent.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
    if (!resolved.ok) {
      const lifetime = pendingSends;
      patchSession(job.agentId, (s) => ({ ...s, error: resolved.error, stopped: false, lastJob: job }));
      await persistRun();
      if (lifetime !== pendingSends) {
        release();
        return;
      }
      set((st) => ({ running: st.running.filter((x) => x !== job.agentId) }));
      release();
      void pump();
      return;
    }
    const { model, provider } = resolved;

    const controller = new AbortController();
    set((st) => ({ aborts: { ...st.aborts, [job.agentId]: controller } }));
    const isCurrentRun = () => get().aborts[job.agentId] === controller;
    // 先按「还没组装」记下来：万一是压缩或检索这一步炸了，重试要整套重来。
    patchSession(job.agentId, (s) => ({
      ...s,
      streaming: "",
      liveLog: [{
        kind: "run-start",
        task: "roleplay",
        modelName: model.name || model.modelId,
        agentic: true,
        at: Date.now(),
      }],
      error: null,
      stopped: false,
      lastJob: job,
    }));

    const loreIndex = useLoreStore.getState().index;
    const preset = presetFor(agent.kind);
    const {
      loreBudgetTokens, contextUtilization, autoCompact, compactTriggerTokens, compactTriggerRatio,
    } = useAppStore.getState();
    const persona = agent.authorPersona ?? get().authorPersona;
    // 留给**消息**的上限：工具 schema 那一份已经扣掉了（lib/agent/toolCost）。
    // 压缩和 runtime 的历史裁剪都量这个数——两边各算各的，就是上下文条越过
    // 压缩线却什么都没发生的那种错位。这里算一次，下面用两次。
    const contextWindow = plannedLimits({ model, provider }).contextSize;
    const messageCeiling = messageCeilingFor(
      contextWindow,
      contextUtilization,
      preset,
      subAgentsFor(
        agent.kind,
        withSessionOverrides(subAgents, get().sessions[job.agentId]?.disabledSubAgents ?? []),
      ),
      models,
      { providers, modelGroups },
    );

    // 同 agentStore.sendChat：流式的输出文本和 reasoning 片段都是
    // latest-wins，缓冲后按节拍落一次 store；别的事件照旧即时写、写前先
    // flush 保序（见 lib/agent/streamThrottle）。声明在 try 外，失败路径
    // 也能把最后一截冲出去。
    let pendingText: string | null = null;
    let pendingReasoning: (AgentEvent & { kind: "reasoning" }) | null = null;
    const stream = createStreamThrottle(() => {
      const text = pendingText;
      const reasoning = pendingReasoning;
      pendingText = null;
      pendingReasoning = null;
      if (!isCurrentRun() || (text === null && reasoning === null)) return;
      patchSession(job.agentId, (s) => ({
        ...s,
        ...(reasoning ? { liveLog: appendAgentEventTo(s.liveLog, reasoning) } : {}),
        ...(text !== null ? { streaming: text } : {}),
      }));
    });

    try {
      const apiKey = (await loadApiKey(provider.id)) ?? "";
      controller.signal.throwIfAborted();
      const conn = connOptions({ ...resolved, apiKey });
      const session = get().sessions[job.agentId] ?? emptySession();
      let history = job.reseed ? null : session.history;
      let meta = job.reseed ? null : session.meta;
      let wire = job.wire;
      if (job.restored && job.imagePaths.length) {
        const canReadImages = canSeeImages(model)
          || resolved.modelGroup?.candidates.some(({ model: candidate }) => canSeeImages(candidate));
        if (!canReadImages) throw new Error(i18n.t("roleplay.retryImagesUnsupported"));
        const images = await Promise.all(job.imagePaths.map((path) => imageForModel(path, projectPath)
          .catch(() => { throw new Error(i18n.t("roleplay.composer.refUnreadable", { name: baseName(path) })); })));
        controller.signal.throwIfAborted();
        // The saved text numbers these images in order. Send the complete list
        // so a missing payload can never shift the meaning of the image numbers.
        if (images.some((image) => image.bytes.length > MAX_IMAGE_BYTES)
            || imagesWithinBudget(images.map((image) => image.dataUrl.length)) !== images.length) {
          throw new Error(i18n.t("roleplay.retryImagesTooLarge"));
        }
        wire = [{ type: "text", text: job.wireText }, ...images.map((image) => imagePart(image.dataUrl))];
      }
      let facetImages: readonly FacetImageCandidate[] | undefined;
      let contextTrace: TurnContextTrace | undefined;
      // Historical retrieval blocks are plain text. Re-seed from the transcript
      // when the set of managed facets changes so no stale copy survives there.
      if (meta?.facetStateKey) {
        history = null;
        meta = null;
      }

      const { prior, question } = roleplayTurnWindow(session.turns, job.authorIndex);
      const charsPerToken = measureCharsPerToken(job.match);
      const resolvedKnowledge = resolveCharacterKnowledge(agent, loreIndex, persona, useLoreStore.getState().scope);
      const stateContext = job.committed && history && meta ? {} : await roleplayStateContext({
        projectPath, agent, loreIndex, sceneNo: session.sceneNo, prior, initial: session.initialFacetStates,
        turnText: question?.text ?? job.match, matchText: job.match, refDirs: job.refDirs,
        scope: useLoreStore.getState().scope, persona, conn: { ...resolved, apiKey },
        signal: controller.signal, maxChars: loreBudgetTokens * charsPerToken,
        isCurrent: () => get().projectPath === projectPath && get().aborts[job.agentId] === controller
          && get().sessions[job.agentId]?.sceneNo === session.sceneNo,
      });
      controller.signal.throwIfAborted();

      if (job.committed && history && meta) {
        // 重试：这一问、这一轮的注入、这一次的压缩都已经在 history 里了。
        // 再走一遍下面任何一支都会把它们叠第二份。
        repairToolCallPairing(history);
        const questionMessage = meta.turnStarts[meta.turnStarts.length - 1];
        if (job.restored && Array.isArray(wire) && questionMessage?.role === "user") {
          questionMessage.content = wire;
        }
        facetImages = job.facetImages?.length
          ? refreshRoleplayFacetImages(job.facetImages, loreIndex, resolvedKnowledge.hiddenAccess)
          : undefined;
        contextTrace = job.contextTrace;
      } else if (!history || !meta) {
        // 历史准备的排序住在 lib（prepareSeededHistory），这里只剩状态：基线、
        // 会话字段、执行日志、「想起了…」。
        const seeded = await prepareSeededHistory({
          projectPath, agent, persona, loreIndex,
          loreScope: useLoreStore.getState().scope,
          wire,
          matchText: job.match,
          refDirs: job.refDirs,
          ...stateContext,
          loreBudgetChars: loreBudgetTokens * charsPerToken,
          areaBudgetChars: AREA_BUDGET_TOKENS * charsPerToken,
          currentTurns: question ? [...prior, question] : prior,
        });
        history = seeded.history;
        meta = seeded.meta;
        facetImages = seeded.facetImages;
        // 基线进花名册而不是进内存的会话：没打开过的 agent 也要能亮起
        // 「设定已更新」，而那正是刚打开应用时最需要它的时刻。
        set((st) => ({
          agents: {
            ...st.agents,
            [agent.id]: { ...st.agents[agent.id], contextHash: seeded.contextHash },
          },
          stale: { ...st.stale, [agent.id]: false },
        }));
        void persistRoster();
        patchSession(job.agentId, (s) => ({
          ...s,
          history, meta,
          stalePaths: seeded.bound.stalePaths,
          memory: seeded.memoryRecords,
          memoryStale: false,
          liveLog: appendAgentEventTo(s.liveLog, {
            kind: "context-seeded",
            documentName: null,
            recentChars: 0,
            memoryChars: 0,
            // 只数真的贡献了文字的：主角每轮都在候选里（pin），正文常驻、这一轮
            // 又没有新特征时它什么都不贡献——算进去等于报一个不存在的注入。
            loreEntities: seeded.report ? contributingEntities(seeded.report).length : 0,
            loreChars: seeded.report?.usedChars ?? 0,
            at: Date.now(),
          }),
        }));
        contextTrace = {
          // 常驻层：system 里的主角那份 + 绑定块里逐项的实况（含只写了标题的）。
          resident: seeded.resident,
          stalePaths: seeded.bound.stalePaths,
          lore: seeded.report,
          area: seeded.recall,
          refs: namedRefs(loreIndex, job.refDirs),
          ...(seeded.temporaryPersonaDir ? { temporaryPersonaDir: seeded.temporaryPersonaDir } : {}),
          charsPerToken,
        };
      } else {
        // 排序（修对 → 压缩 → 刷新记忆块 → 条目注入 → 区检索 → 提问）住在
        // lib（prepareContinuedHistory），这里只剩状态：历史/事件/记事本/
        // 「想起了…」，和摘要的 fire-and-forget 落盘。
        const cont = await prepareContinuedHistory({
          projectPath, agent, loreIndex,
          loreScope: useLoreStore.getState().scope,
          persona,
          history, meta,
          wire,
          matchText: job.match,
          refDirs: job.refDirs,
          ...stateContext,
          loreBudgetChars: loreBudgetTokens * charsPerToken,
          areaBudgetChars: AREA_BUDGET_TOKENS * charsPerToken,
          ceilingTokens: messageCeiling,
          // 同 agentStore.sendChat：自动归纳的开关和触发线（三条线取最小）。
          autoCompact,
          triggerTokens: compactTriggerFor({
            contextSize: contextWindow, messageCeiling,
            triggerTokens: compactTriggerTokens, triggerRatio: compactTriggerRatio,
          }).tokens,
          summarize: (input) =>
            summarizeForCompaction(connOptions({ ...resolved, apiKey }), input, controller.signal),
        });
        history = cont.history;
        facetImages = cont.facetImages;
        patchSession(job.agentId, (s) => ({
          ...s,
          history,
          liveLog: cont.compactedEvent
            ? appendAgentEventTo(s.liveLog, cont.compactedEvent)
            : s.liveLog,
          ...(cont.memoryRecords ? { memory: cont.memoryRecords, memoryStale: false } : {}),
        }));
        if (cont.summaryToSave) {
          await saveSummary(projectPath, job.agentId, cont.summaryToSave)
            .catch((error: unknown) => console.warn("[roleplay] summary cache write failed", error));
        }
        // 常驻层这一轮没有重算——它只在播种和「刷新绑定」时变。沿用上一轮的那
        // 份，而不是留空：作者翻到第 12 轮，绑定条目当时确实在上下文里。
        //
        // 上一轮也没有的情形是**重启**：`session.json` 把 wire 历史接了回来，而
        // 取材事实只在内存里，于是一段活得好好的会话会从此每一轮都报「零常驻」。
        // 这时退回配置推出来的那一份（`preflight`，`select` 时已经算好）。它是
        // **推断而不是实测**——作者如果在两次运行之间改了绑定却没刷新，配置和
        // 块里的内容会不一致；但那种不一致正是 `stale` 那条提示在管的事，而
        // 「什么都不显示」在任何情况下都更糟。
        const prevTrace = get().sessions[job.agentId]?.contextTrace ?? {};
        const turnNos = Object.keys(prevTrace).map(Number);
        const lastTrace = turnNos.length ? prevTrace[Math.max(...turnNos)] : undefined;
        contextTrace = {
          resident: lastTrace?.resident ?? get().preflight[job.agentId]?.resident ?? [],
          stalePaths: get().sessions[job.agentId]?.stalePaths ?? [],
          lore: cont.loreReport,
          area: cont.recall,
          refs: namedRefs(loreIndex, job.refDirs),
          ...(cont.temporaryPersonaDir ? { temporaryPersonaDir: cont.temporaryPersonaDir } : {}),
          charsPerToken,
        };
      }

      const turnContextCarrier = meta.turnStarts[meta.turnStarts.length - 1];
      const imageCandidates = [
        ...boundFacetImages(meta, loreIndex, resolvedKnowledge.hiddenAccess),
        ...(facetImages ?? []),
      ];
      if (contextTrace?.lore) {
        // On retry the author may have removed the links that supplied the
        // previous attempt. Publish only the reports from the new request.
        contextTrace = { ...contextTrace, lore: { ...contextTrace.lore, facetImages: undefined } };
      } else if (imageCandidates.length) {
        contextTrace = {
          resident: get().preflight[job.agentId]?.resident ?? [],
          stalePaths: get().sessions[job.agentId]?.stalePaths ?? [],
          area: null,
          refs: namedRefs(loreIndex, job.refDirs),
          charsPerToken,
          ...contextTrace,
          lore: { entities: [], budgetChars: loreBudgetTokens * charsPerToken, usedChars: 0 },
        };
      }
      // 到这里这一问已经在 history 里了。往后任何一步失败，重试都必须走上面
      // 那条「拿现有历史开跑」的分支。
      const committed: Job = { ...job, wire, committed: true, reseed: false, restored: false, facetImages, contextTrace };
      patchSession(job.agentId, (s) => ({ ...s, lastJob: committed }));

      const workspaceInstructions = imageCandidates.length
        ? workspaceInstructionsForBudget(await loadWorkspaceInstructions(projectPath), messageCeiling)
        : undefined;
      const turnContextParts = await prepareTurnFacetImages(imageCandidates, {
        history, conn, messageCeiling, workspaceInstructions,
        signal: controller.signal, report: contextTrace?.lore ?? undefined, turn: turnContextCarrier,
      });
      controller.signal.throwIfAborted();

      // 子代理需要一个 workspace 才拿得到 delegate；没有它，作者一开 vision
      // 子代理，routeTools 就会把 read_image 摘掉而不给替代品——看图能力凭空
      // 消失。见 docs/feature/roleplay/02-design.md §8。
      let workspace = get().sessions[job.agentId]?.workspace ?? null;
      if (!workspace) {
        workspace = createTaskWorkspace(
          projectPath, model.id, get().sessions[job.agentId]?.taskId ?? undefined,
        );
        patchSession(job.agentId, (s) => ({ ...s, workspace, taskId: workspace!.taskId }));
      }

      // 白名单在这里，不在 routeTools 里：`delegate` 该不该出现、`translate`
      // 该不该追加、`resolveSubAgent` 放行哪些 kind，三件事读的都是这一份。
      const effectiveSubs = subAgentsFor(agent.kind, withSessionOverrides(
        subAgents, get().sessions[job.agentId]?.disabledSubAgents ?? [],
      ));
      const routed = routeTools(preset, effectiveSubs, workspace, models, { providers, modelGroups });

      const result = await runAgent({
        accounting: { projectPath, model, task: agent.kind === "narrator" ? "roleplay:narrator" : "roleplay:character" },
        ...conn,
        inputCeilingTokens: messageCeiling,
        preset: { ...preset, tools: routed.tools, serverTools: routed.serverTools },
        messages: history,
        turnContextCarrier,
        turnContextParts,
        onFirstTurnContextProjection: (included) => {
          const lore = contextTrace?.lore;
          if (!contextTrace || !lore?.facetImages || !turnContextParts?.length) return;
          const facetImages = projectedFacetImageReport(lore.facetImages, turnContextParts, included);
          if (facetImages === lore.facetImages) return;
          contextTrace = { ...contextTrace, lore: { ...lore, facetImages } };
          patchSession(job.agentId, (s) => s.lastJob === committed
            ? { ...s, lastJob: { ...committed, contextTrace } } : s);
        },
        workspaceInstructions,
        toolContext: {
          projectPath,
          loreIndex: resolvedKnowledge.effectiveIndex,
          loreScope: resolvedKnowledge.effectiveScope,
          hiddenFacetAccess: resolvedKnowledge.hiddenAccess,
          multimodal: canSeeImages(model),
          appState: toolAppState,
          visionDelegate: routed.visionDelegate,
          searchReadsPages: routed.searchReadsPages,
          taskWorkspace: workspace,
          signal: controller.signal,
          // 只有旁白拿得到这个通道，所以扮演 agent 的 scene 工具即使被硬塞
          // 进 preset 也只会得到一句「你不是旁白」。双保险，不是冗余。
          scenes: agent.kind === "narrator" ? get().sceneReader() : undefined,
          // 自己这一场的记录。没有 id 参数，所以装上它不会让角色多看见任何
          // 别人的东西。和 sceneReader 一样每次读盘（见 conversationReader）。
          conversation: conversationReader(projectPath, agent.id),
          // 每次调用都读盘：同一次运行里 remember 之后紧接着的 recall 必须
          // 看得见刚记下的东西（ToolContext 是运行快照，见 registry 的注释）。
          agentMemory: {
            list: async () =>
              (await loadMemoryDoc(memoryPath(projectPath, agent.id))).records,
            add: async (rec) => {
              // 正在生成的那一轮的轮号：作者轮在 send() 里已经追加过了，所以
              // 角色轮是它的下一个。对话区据此把「记下了：…」挂在这条回复下面。
              const turn = (get().sessions[agent.id]?.turns.length ?? 0) + 1;
              // 场号在**记下的当下**取，和转场分拣用的是同一个函数——不然
              // 「另起一场」就分不清哪几条是本场记的。多一次 readDir，目录很小。
              const scene = await peekNextArchiveNo(projectPath, agent.id);
              const record = await mutateMemory(agent.id, (doc) =>
                addRecord(doc, { ...rec, turn, scene }, Math.floor(Date.now() / 1000)));
              if (!record) throw new Error("memory unavailable");
              return record;
            },
            revise: async (recId, patch) =>
              mutateMemory(agent.id, (doc) =>
                reviseRecord(doc, recId, patch, Math.floor(Date.now() / 1000))),
          } satisfies AgentMemoryStore,
          requestApproval: async (p, onApplyProgress) => {
            // key 用本 agent 的 controller，绝不能是 CHAT_AUTO_APPROVE_KEY 那样
            // 的字面量——几个 agent 共用一个字面量会让 A 的「本次都批准」
            // 悄悄覆盖到 B。
            return useAgentStore.getState().requestApproval(p, controller, {
              signal: controller.signal,
              autoApproveKey: controller,
              onApplyProgress,
              // 卡片归本 agent 的对话区渲染，不归对话助手——三个并发的 agent
              // 各看各的（lib/agent/approvalRouting）。
              surface: agent.id,
            });
          },
          resolveSubAgent: (k) =>
            resolveSubAgentConn(k, models, providers, effectiveSubs, loadApiKey, modelGroups),
        },
        signal: controller.signal,
        // 只有旁白接这两个回调。
        //
        // 扮演 agent 的 `maxRounds: 5` 是刻意的小：它的期望响应是一句台词，
        // 撞到上限说明模型在做错的事，force-text 收尾正是想要的降级——弹一张
        // 「要不要再给四轮」的卡片，只会训练作者为一个本就不该需要轮数的模式
        // 一再放行，顺带把一场戏切断。
        //
        // 旁白不同：它 `maxRounds: 20`，读几场戏再改写成正文完全可能撞上，而
        // 撞上就直接收尾等于半途而废。存盘暂停不给（`canPause: false`）——扮演
        // 这边没有恢复已暂停任务的入口，给了就是一个存进去再也拿不出来的按钮。
        ...(agent.kind === "narrator" ? {
          onRoundLimit: async (roundsUsed: number) => {
            return useAgentStore.getState().requestRoundExtension(
              roundsUsed, preset.maxRounds, controller, false, agent.id,
            );
          },
          onTruncationLimit: async (recoveries: number) => {
            return useAgentStore.getState()
              .requestTruncationDecision(recoveries, controller, agent.id);
          },
        } : {}),
        onEvent: (event) => {
          if (event.kind === "reasoning") {
            if (
              pendingReasoning &&
              (pendingReasoning.parentStep !== event.parentStep ||
                pendingReasoning.round !== event.round)
            ) {
              stream.flush();
            }
            pendingReasoning = event;
            stream.schedule();
            return;
          }
          stream.flush();
          patchSession(job.agentId, (s) => ({ ...s, liveLog: appendAgentEventTo(s.liveLog, event) }));
        },
        onOutputText: (text) => {
          pendingText = text;
          stream.schedule();
        },
      });
      // 下一行就要读 streaming 收全文——缓冲里最后一截必须先落下去。
      controller.signal.throwIfAborted();
      stream.flush();

      const doneEvent: AgentEvent = {
        kind: "run-done",
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        at: Date.now(),
      };
      const reply = get().sessions[job.agentId]?.streaming.trim() ?? "";
      if (reply) {
        const turn = await appendTurnChained(job.agentId, () => ({
          speaker: "agent",
          replyTo: job.authorIndex,
          speakerName: agent.name,
          at: Math.floor(Date.now() / 1000),
          text: reply,
        }));
        patchSession(job.agentId, (s) => ({
          ...s,
          log: { ...s.log, [turn.index]: appendAgentEventTo(s.liveLog, doneEvent) },
          // Queued sends can append author turns before this reply lands.
          ...(contextTrace ? { contextTrace: { ...s.contextTrace, [turn.index]: contextTrace } } : {}),
          streaming: "",
          liveLog: [],
          lastJob: null,
        }));
        set((st) => ({
          agents: {
            ...st.agents,
            [agent.id]: { ...st.agents[agent.id], turnCount: turn.index, updatedAt: Math.floor(Date.now() / 1000) },
          },
        }));
        void persistRoster();
      }

      const cost = result.modelGroupCost ?? costFor(model, result.inputTokens, result.outputTokens, result.cachedTokens, result.reportedCost);
      patchSession(job.agentId, (s) => ({
        ...s,
        usage: {
          inputTokens: (s.usage?.inputTokens ?? 0) + result.inputTokens,
          outputTokens: (s.usage?.outputTokens ?? 0) + result.outputTokens,
          cost: (s.usage?.cost ?? 0) + cost,
        },
      }));
      if (!resolved.modelGroup) recordRunOutcome(model.id, null);
      if (get().activeAgentId !== job.agentId) {
        set((st) => ({ unread: { ...st.unread, [job.agentId]: true } }));
        notify("done", i18n.t("notify.doneTitle"), i18n.t("roleplay.notify.replied", {
          name: agent.name, defaultValue: `${agent.name} 回复了` ,
        }));
      }
    } catch (e) {
      // 失败前已经流出来的内容仍然是作者该看到的。
      stream.flush();
      if (!isCurrentRun()) return;
      if ((e as Error).name === "AbortError") {
        // 按停之后这一问仍然孤零零地留在 transcript 里。给它一个重试的落点，
        // 否则作者只能把那句话再打一遍。
        patchSession(job.agentId, (s) => ({ ...s, stopped: true }));
      } else {
        const msg = String(e);
        patchSession(job.agentId, (s) => ({
          ...s,
          error: msg,
          liveLog: appendAgentEventTo(s.liveLog, { kind: "run-error", message: msg, at: Date.now() }),
        }));
        if (!resolved.modelGroup) recordRunOutcome(model.id, msg);
        // A reply that never came is worth a ping whichever agent is on screen —
        // the focus gate in lib/notify is what keeps it quiet in the foreground.
        notify("error", i18n.t("notify.failedTitle"), i18n.t("roleplay.notify.failed", {
          name: agent.name, error: msg, defaultValue: `${agent.name} 的回复失败了：${msg}`,
        }));
      }
    } finally {
      useAgentStore.getState().rejectAll("roleplay run ended", controller);

      if (isCurrentRun()) {
        patchSession(job.agentId, (x) => ({ ...x, contextVersion: x.contextVersion + 1 }));
        await persistRun();
        if (isCurrentRun()) {
          set((st) => {
            const aborts = { ...st.aborts };
            delete aborts[job.agentId];
            return { running: st.running.filter((x) => x !== job.agentId), aborts };
          });
          release();
          void pump();
          return;
        }
      }
      release();
    }
  };

  /** 信号量：有名额就拉起队首里第一个自己没在跑的作业。 */
  const pump = async () => {
    if (!distributionAllows("roleplay")) return;
    for (;;) {
      const { running, compacting, queue } = get();
      if (running.length >= MAX_CONCURRENT_RUNS) return;
      const idx = nextRunnableJobIndex(queue, running, compacting);
      if (idx < 0) return;
      const job = queue[idx];
      const slotKey = `solo:${job.agentId}:${++slotSeq}`;
      if (!tryAcquireRoleplaySlot(slotKey)) return;
      activeSlotKeys.add(slotKey);
      set((st) => ({
        queue: st.queue.filter((_, i) => i !== idx),
        running: [...st.running, job.agentId],
      }));
      void runJob(job, slotKey);
    }
  };

  onRoleplaySlotReleased(() => {
    if (get().queue.length > 0) void pump();
  });

  return {
    projectPath: null,
    loaded: false,
    rosterError: null,
    order: [],
    agents: {},
    authorPersona: NO_PERSONA,
    sessions: {},
    activeAgentId: null,
    running: [],
    compacting: [],
    queue: [],
    aborts: {},
    unread: {},
    stale: {},
    preflight: {},
    areas: [],

    load: async (projectPath) => {
      // **同一个项目已经装好了就直接返回。**
      //
      // 这个方法挂在 RoleplayPanel 的 mount effect 上，而抽屉一关整棵子树就卸载
      // （AiDrawer 是条件渲染 + AnimatePresence）。原来每次挂载都无条件重跑，
      // 于是关一次面板就把 sessions / running / queue / aborts 全清空——正在生成
      // 的那一轮并没有真的停下，只是界面不再认识它，`stop` 也够不到它的
      // controller 了。对话助手没有这个毛病，因为 agentStore 不在挂载时重置。
      if (get().projectPath === projectPath && get().loaded) return;

      // 换项目才是真的要清干净：先掐断在跑的，否则那些 controller 会连同
      // `aborts` 一起被丢掉，留下几个谁也停不了的运行往旧项目里写。
      if (get().projectPath !== projectPath) {
        pendingSends = new Map();
        const prevAborts = Object.values(get().aborts);
        set({ sessions: {}, running: [], compacting: [], queue: [], aborts: {}, activeAgentId: null, unread: {}, stale: {} });
        for (const c of prevAborts) c.abort();
        releaseAllSoloSlots();
      }
      set({ projectPath, loaded: false, rosterError: null });
      try {
        const { roster, rebuilt } = await loadRoster(projectPath);
        set({
          order: roster.agents.map((a) => a.id),
          agents: Object.fromEntries(roster.agents.map((a) => [a.id, a])),
          authorPersona: roster.authorPersona,
          loaded: true,
          rosterError: rebuilt
            ? i18n.t("roleplay.errors.rosterRebuilt", {
                defaultValue: "花名册损坏，已按目录重建——绑定和模型设置需要重新填。",
              })
            : null,
        });
        await get().refreshAreas();
        void sweepRoleplayStash(projectPath, new Set(roster.agents.map((a) => a.id)));
      } catch (e) {
        // 这条会直接显示给作者，所以先说人话再附上原因——一串裸 TypeError
        // 只会让人以为应用坏了，而实际上多半只是目录读不出来。
        set({
          loaded: true,
          rosterError: i18n.t("roleplay.errors.loadFailed", {
            error: String(e),
            defaultValue: `读不到扮演目录（.ai-writer/roleplay/）：${String(e)}`,
          }),
        });
      }
    },

    // 项目关掉了。先清状态并中止，再释放池位，防止同步 pump() 对旧项目再入队。
    reset: () => {
      pendingSends = new Map();
      const prevAborts = Object.values(get().aborts);
      set({
        projectPath: null, loaded: false, rosterError: null, order: [], agents: {},
        authorPersona: NO_PERSONA, sessions: {}, activeAgentId: null,
        running: [], compacting: [], queue: [], aborts: {}, unread: {}, stale: {}, preflight: {},
      });
      for (const c of prevAborts) c.abort();
      releaseAllSoloSlots();
    },

    createAgent: async (draft, areaChoice) => {
      const { projectPath } = get();
      if (!projectPath) return null;
      const now = Math.floor(Date.now() / 1000);
      const id = generateAgentId(Date.now(), Math.random());
      const name = draft.name.trim()
        || i18n.t("roleplay.kind.narrator", { defaultValue: "旁白" });

      await commitRoster(projectPath, async (undo) => {
        const dir = agentDir(projectPath, id);
        if (await fileExists(dir) || get().agents[id]) throw new Error("Role id already exists");
        const initialArea = draft.areaId && isValidAreaId(draft.areaId) ? draft.areaId : null;
        const choice = areaChoice === undefined
          ? draft.kind === "character" && draft.areaId === undefined ? "new" : initialArea
          : areaChoice;
        const areaId = draft.kind === "character"
          ? await applyAreaChoice(projectPath, {id, name, areaId: null}, choice, undo)
          : null;
        const primaryDirPath = draft.kind === "narrator" ? null : draft.primaryDirPath;
        const knowledge = draft.kind === "character"
          ? sanitizeKnowledge(draft.knowledge ?? defaultCharacterKnowledge(), primaryDirPath)
          : undefined;
        const loreIndex = useLoreStore.getState().index;
        const boundPaths = draft.kind === "character"
          ? residentPathsForAgent({ kind: "character", primaryDirPath, boundPaths: draft.boundPaths, knowledge }, loreIndex)
          : draft.boundPaths;
        const agent: RoleplayAgent = {
          id, kind: draft.kind, name, primaryDirPath,
          boundPaths, ...(knowledge ? { knowledge } : {}), modelId: draft.modelId, areaId, authorPersona: null,
          createdAt: now, updatedAt: now, turnCount: 0, contextHash: null,
        };
        undo.push(async () => { if (await fileExists(dir)) await removeDir(dir); });
        await savePersonaCard(projectPath, agent, draft.instruction);
        return st => ({ order: [...st.order, id], agents: { ...st.agents, [id]: agent } });
      });
      if (get().projectPath !== projectPath || !get().agents[id]) return null;
      await get().refreshAreas();
      if (get().projectPath !== projectPath || !get().agents[id]) return null;
      // Creation already committed. A failed first-open read must not make Retry create a second role.
      try { await get().select(id); }
      catch (cause) {
        if (get().projectPath === projectPath) {
          set({ rosterError: i18n.t("roleplay.errors.loadFailed", { error: String(cause) }) });
        }
      }
      return id;
    },

    updateAgent: async (id, draft, areaChoice) => {
      const { projectPath } = get();
      if (!projectPath) return;
      await queueFileChange(memoryPath(projectPath, id), () => commitRoster(projectPath, async (undo) => {
        const prev = get().agents[id];
        if (!prev) throw new Error("Role no longer exists");
        const primaryDirPath = prev.kind === "narrator" ? null : draft.primaryDirPath;
        const loreIndex = useLoreStore.getState().index;
        const knowledge = prev.kind === "character"
          ? sanitizeKnowledge(draft.knowledge ?? effectiveKnowledge(prev, loreIndex) ?? defaultCharacterKnowledge(), primaryDirPath)
          : undefined;
        const boundPaths = prev.kind === "character"
          ? residentPathsForAgent({ kind: "character", primaryDirPath, boundPaths: draft.boundPaths, knowledge }, loreIndex)
          : draft.boundPaths;
        const fields = {
          name: draft.name.trim() || prev.name, primaryDirPath,
          boundPaths, ...(knowledge ? { knowledge } : {}), modelId: draft.modelId, updatedAt: Math.floor(Date.now() / 1000),
        };
        const original = await readPersonaSource(projectPath, id, true);
        const path = personaPath(projectPath, id);
        undo.push(() => original === null ? removeFile(path) : writeFile(path, original));
        await savePersonaCard(projectPath, { ...prev, ...fields }, draft.instruction);
        const areaId = prev.kind === "character" && areaChoice !== undefined
          ? await applyAreaChoice(projectPath, prev, areaChoice, undo, fields.name) : prev.areaId;
        return st => ({ agents: { ...st.agents, [id]: { ...st.agents[id], ...fields, areaId } } });
      }));
      if (areaChoice !== undefined && get().projectPath === projectPath) await get().refreshAreas();
      // 改了绑定也是一种「设定变了」。不直接置 true，而是重新比对一遍——把
      // 「过期与否」的判断留在唯一的一处，否则改回原样之后那条提示会赖着不走。
      void get().checkBindings();
    },

    canChangeScene: (id) => {
      const { projectPath, agents, running, compacting, queue } = get();
      return !!projectPath && !!agents[id] && distributionAllows("roleplay")
        && !running.includes(id) && !compacting.includes(id) && !hasQueuedJob(queue, id)
        && !pendingSends.has(id) && !fileChanges[transcriptPath(projectPath, id)];
    },

    previewRecap: async (id, brief) => {
      if (!get().canChangeScene(id)) return null;
      const { projectPath } = get();
      const agent = get().agents[id];
      if (!projectPath || !agent) return null;
      const turns = get().sessions[id]?.turns ?? [];
      if (!turns.length) return null;

      const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
      const resolved = resolveConn(models, providers, agent.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
      if (!resolved.ok) {
        patchSession(id, (s) => ({ ...s, error: resolved.error }));
        return null;
      }
      const { provider } = resolved;

      try {
        const apiKey = (await loadApiKey(provider.id)) ?? "";
        let primaryText = "";
        if (agent.primaryDirPath) {
          try { primaryText = await readEntityFile(agent.primaryDirPath, "index.md"); } catch { /* 条目没了也照写 */ }
        }
        const recap = await runSceneRecap({
          ...connOptions({ ...resolved, apiKey }),
          // 角色自己的那一份 system prompt：它是**以这个角色的身份**在回忆，
          // 不是一个通用摘要器在压缩文本。见 lib/roleplay/recap 的第 1 条。
          systemPrompt: buildSystemPrompt({
            agent,
            persona: agent.authorPersona ?? get().authorPersona,
            personaCard: await loadPersonaCard(projectPath, id),
            primaryText,
            loreIndex: useLoreStore.getState().index,
          }),
          turns,
          brief,
          memory: get().sessions[id]?.memory ?? [],
        });
        patchSession(id, (s) => ({ ...s, error: null }));
        return recap;
      } catch (e) {
        patchSession(id, (s) => ({ ...s, error: String(e) }));
        return null;
      }
    },

    newSession: async (id, opts) => {
      const { projectPath, agents } = get();
      const agent = agents[id];
      if (!projectPath || !agent || !get().canChangeScene(id)) return false;

      const continuing = opts.mode === "continue" && !!opts.recap;
      /**
       * 「另起一场」＝ 这一场是试验性的，**作废**（13 §2）。
       *
       * 判据是 `mode === "fresh"` 而**不是** `!continuing`：`mode: "continue"`
       * 却没带 recap（类型允许，UI 不会产生）落在两者之间，此时照常封存但既不
       * 分拣也不丢弃——把它当成「丢弃」，一次调用方的疏忽就会删掉作者的记忆。
       */
      const discarding = opts.mode === "fresh";
      const now = Math.floor(Date.now() / 1000);
      let summaryError: string | null = null;
      set((st) => ({ compacting: [...st.compacting, id] }));

      const lifetime = pendingSends;
      const live = () => lifetime === pendingSends && !!get().agents[id];
      const releaseMemory = await acquireFileChange(memoryPath(projectPath, id));
      const undo: Array<() => Promise<void>> = [];
      try {
        if (!live()) return false;
        // **先写记忆，再封存。** 反过来的话，摘要落盘失败时上一场已经不在当前
        // transcript 里了，作者眼前一片空白却什么也没留下（06 §5.4）。
        //
        // 场次编号和封存编号必须出自同一个算法（最大值 + 1，不是文件个数）：
        // 作者手删过一场归档后，按个数算的编号会和 `archiveSession` 实际用的
        // 错开，记忆区条目的「来自第 N 场」就指错了场。
        const sceneNo = await peekNextArchiveNo(projectPath, id);
        const path = memoryPath(projectPath, id);
        const doc = await loadMemoryDoc(path, true);
        let next = doc;

        // **降级只发生在转场这一刻**（06 §3.1）。规则按性质，不按预算——分拣
        // 本身在 `takeSinkable` 里：欠着的约定和待办、关系留在常驻层；其余**移出**
        // 常驻层、沉进记忆区，各成一条，各带自己的关键字——合并成一段散文会把
        // 它们变成一份摘要，而那正是记忆当初要防的东西。
        //
        // **分拣只在正史转场时跑。** 它曾经在这里无条件执行，于是「另起一场」
        // 没有丢弃任何东西：一个试验场里记下的事件照样沉进记忆区、带着关键字，
        // 三场之后被某个关键字命中，角色就把它说出来了——恰好是作者选这一支时
        // 想避免的事（13 §1.2 差异 F）。
        if (discarding) {
          // 这一场作废：它记下的东西一并作废，不进记忆区，也不留在常驻层。
          // 备份在下面那次写入之前统一做——物理上一个字都没丢，只是不再是记忆。
          const { doc: survivors } = dropSceneRecords(doc, sceneNo);
          next = survivors;
        } else if (agent.areaId) {
          const { doc: remaining, sinking } = takeSinkable(doc);
          for (const rec of sinking) {
            const keys = rec.keys.length
              ? rec.keys
              // 没有关键字的旧记录（`remember` 那时还不收它）至少让标题和主语
              // 能命中——否则它沉下去就等于消失。
              : [rec.title, ...(rec.subject ? [rec.subject] : [])].filter(Boolean);
            const areaId = agent.areaId;
            const entryId = await addAreaEntry(projectPath, areaId, {
              title: rec.title,
              body: [rec.body, rec.status !== "open" ? `（${rec.status === "done" ? "已兑现" : "已作废"}）` : ""]
                .filter(Boolean).join("\n\n"),
              keys,
              scene: sceneNo,
            }, now);
            undo.push(() => deleteAreaEntry(projectPath, areaId, entryId, Date.now()));
          }
          // 全部写进区里才移出常驻层：中途失败最多把已沉的重复一次，绝不丢。
          if (sinking.length) next = remaining;
          const meta = await loadAreaMeta(projectPath, agent.areaId, true);
          undo.push(() => saveAreaMeta(projectPath, meta));
          await saveAreaMeta(projectPath, { ...meta, lastScene: sceneNo, boundTo: id });
        } else {
          // 没有记忆区时退回 PR 1 的行为：上一条前情作废但正文保留，只留最新的
          // 一条常驻。信息不丢，只是找不回来。
          for (const old of doc.records.filter((r) => r.kind === "scene" && r.status === "open")) {
            const revised = reviseRecord(next, old.id, { status: "void" }, now);
            if (revised) next = revised.doc;
          }
        }

        if (continuing) {
          const added = addRecord(next, {
            kind: "scene",
            title: opts.recap!.title,
            body: opts.recap!.body,
            keys: opts.recap!.keys,
            // 前情不属于任何一轮——它讲的是整整一场。
            turn: 0,
            // 它讲的是**刚刚结束的那一场**，所以带的是那一场的号，不是即将
            // 开始的这一场。两个后果都要的：作者/模型能据此读回 `#sceneNo`
            // 的原文；而下一次「另起一场」丢的是它自己那一场记的东西，不会
            // 把这条讲上一场的前情一起丢掉。
            scene: sceneNo,
            subject: null,
          }, now);
          next = added.doc;
        }

        if (next !== doc) {
          const hadMemory = await fileExists(path);
          await backupFile(projectPath, path);
          undo.push(async () => {
            if (hadMemory) await saveMemoryDoc(path, id, doc);
            else if (await fileExists(path)) await removeFile(path);
          });
          await saveMemoryDoc(path, id, next);
        }

        const archived = await archiveSession(projectPath, id, {
          clearMemory: opts.clearMemory === true,
          discard: discarding,
        });

        undo.length = 0; // Archive committed; its transcript is now the next scene’s boundary.

        // 封存把旧的 summary.md 一起搬走了，所以新的一场的摘要要在这之后写。
        // 它服务的是旁白的 read_scene_summary，以及下一次压缩的 prevSummary。
        if (continuing) {
          await saveSummary(projectPath, id, `${opts.recap!.title}\n\n${opts.recap!.body}`)
            .catch((error: unknown) => { summaryError = String(error); });
        }
        if (!live()) return false;
        // Reset the wire session after the archive is committed. The returned
        // archive number and the memory document already reflect the disk writes.
        // Archiving only memory does not create a numbered scene transcript.
        const nextSceneNo = archived !== null ? archived + 1 : sceneNo;
        set((st) => ({
          sessions: {
            ...st.sessions,
            [id]: {
              ...emptySession(), sceneNo: nextSceneNo,
              memory: opts.clearMemory ? [] : next.records, error: summaryError,
            },
          },
          unread: { ...st.unread, [id]: false },
          stale: { ...st.stale, [id]: false },
          agents: {
            ...st.agents,
            [id]: { ...st.agents[id], turnCount: 0, contextHash: null, updatedAt: now },
          },
        }));
        await persistRoster();
        return true;
      } catch (e) {
        const errors = [String(e)];
        for (const restore of undo.reverse()) {
          try { await restore(); } catch (failure) { errors.push(String(failure)); }
        }
        if (live()) patchSession(id, (s) => ({ ...s, error: errors.join("\n") }));
        return false;
      } finally {
        releaseMemory();
        if (lifetime === pendingSends) {
          set((st) => ({ compacting: st.compacting.filter((agentId) => agentId !== id) }));
          void pump();
        }
      }
    },

    removeAgent: async (id) => {
      const { projectPath } = get();
      if (!projectPath || !get().agents[id]) return;
      const lifetime = pendingSends;
      get().stop(id);
      // A stopped run still writes its retry snapshot before releasing its slot.
      if (get().running.includes(id)) {
        await new Promise<void>(resolve => {
          const off = useRoleplayStore.subscribe(state => {
            if (state.running.includes(id) && lifetime === pendingSends) return;
            off();
            resolve();
          });
        });
      }
      if (lifetime !== pendingSends) return;
      await queueFileChange(memoryPath(projectPath, id), () => commitRoster(projectPath, async (undo) => {
        const agent = get().agents[id];
        if (!agent) throw new Error("Role no longer exists");
        // Let an accepted transcript write finish before moving the directory.
        await fileChanges[transcriptPath(projectPath, id)];
        const backup = await deleteAgentDir(projectPath, id, Date.now());
        if (backup) undo.push(() => renamePath(backup, agentDir(projectPath, id)));
        if (agent.areaId && await fileExists(areaDir(projectPath, agent.areaId))) {
          const area = await loadAreaMeta(projectPath, agent.areaId, true);
          await changeAreaOwner(projectPath, area, { ...area, boundTo: null, formerName: agent.name }, undo);
        }
        return st => {
          const agents = { ...st.agents };
          const sessions = { ...st.sessions };
          delete agents[id];
          delete sessions[id];
          return {
            order: st.order.filter(x => x !== id), agents, sessions,
            queue: st.queue.filter(j => j.agentId !== id),
            activeAgentId: st.activeAgentId === id ? null : st.activeAgentId,
          };
        };
      }));
      if (get().projectPath === projectPath) {
        useComposerStore.getState().clearRoleplayComposer(id);
        void removeRoleplayStash(projectPath, id);
        await get().refreshAreas();
      }
    },
    setAuthorPersona: async (persona) => {
      set({ authorPersona: persona });
      await persistRoster();
      // 换身份和改设定是同一件事：它改的是 system 层，而活着的会话读不到。
      // **不自动重写** system——那会作废每个 agent 的 prompt 缓存前缀。亮起
      // 提示条，让作者自己决定哪一场戏值得为此重来一次前缀。
      void get().checkBindings();
    },

    toggleSubAgent: (id, kind) => patchSession(id, (s) => ({
      ...s,
      disabledSubAgents: s.disabledSubAgents.includes(kind)
        ? s.disabledSubAgents.filter((k) => k !== kind)
        : [...s.disabledSubAgents, kind],
    })),

    setAgentPersona: async (id, persona) => {
      const prev = get().agents[id];
      if (!prev) return;
      set((st) => ({ agents: { ...st.agents, [id]: { ...prev, authorPersona: persona } } }));
      await persistRoster();
      void get().checkBindings();
    },

    setAgentModel: async (id, modelId) => {
      const prev = get().agents[id];
      if (!prev) return;
      set((st) => ({ agents: { ...st.agents, [id]: { ...prev, modelId } } }));
      await persistRoster();
    },

    ensureSession: async (id) => {
      const { projectPath } = get();
      if (!id || !projectPath || get().sessions[id]) return;

      // 打开一个 agent：对话从 transcript 来，wire history 从 session.json 来。
      // 后者读不出就留空——下一次发送会重新播种，作者一个字都不会少。
      const lifetime = pendingSends;
      const path = transcriptPath(projectPath, id);
      // An append already inside the filesystem can finish after reset. Reopen
      // from its committed bytes before assigning the next transcript index.
      if (fileChanges[path]) await fileChanges[path];
      const { turns, initialFacetStates } = await loadTranscript(path);
      const saved = await loadSession(projectPath, id);
      const stored = saved?.session;
      const doc = await loadMemoryDoc(memoryPath(projectPath, id));
      // 和写记忆时取的是同一个函数，所以「这条是不是本场记的」这个比较两边同口径。
      const sceneNo = await peekNextArchiveNo(projectPath, id);
      if (lifetime !== pendingSends || !get().agents[id] || get().sessions[id]) return;
      // meta 从 blob 反序列化回来只有 ChatSessionMeta 的字段；两个块的对象身份
      // 由 SerializedSession 单独存下标、在这里重连。**两个都要重连**——漏掉
      // memoryBlock 曾经让四个刷新时刻在重启后全部静默失效（恢复正是其中之一）。
      let history: StreamMessage[] | null = null;
      let meta: RoleplaySessionMeta | null = null;
      if (stored) {
        history = stored.history;
        meta = {
          ...stored.snapshot.meta, boundBlock: stored.boundBlock, memoryBlock: stored.memoryBlock,
          facetStateKey: stored.facetStateKey,
        };
        // 旧版本播种的历史可能缺块（那时空内容不建块、序列化也不存 memoryBlock
        // 的身份）——先补齐，刷新才有落点。
        ensureBlocks(history, meta);
        // 恢复是四个刷新时刻之一：应用关着的时候作者可能手改过 memory.md。
        refreshMemoryBlock(meta, doc.records);
      }
      const author = latestUnansweredTurn(turns);
      const candidate = saved?.retry;
      const retry = author && candidate?.authorIndex === author.index && candidate.authorText === author.text
        ? candidate : null;
      const lastJob: Job | null = author ? {
        agentId: id,
        authorIndex: author.index,
        wire: retry?.wireText ?? author.text,
        wireText: retry?.wireText ?? author.text,
        match: retry?.match ?? author.text,
        refDirs: retry?.refDirs ?? [],
        imagePaths: retry?.imagePaths ?? [],
        facetImages: retry?.facetImages,
        committed: !!retry?.committed && !!meta?.turnStarts.length,
        reseed: !retry || (!!retry.committed && !meta?.turnStarts.length),
        restored: true,
      } : null;
      patchSession(id, (s) => ({
        ...s,
        turns,
        initialFacetStates,
        sceneNo,
        history,
        meta,
        // 认领上一次的工作区，而不是新开一个——否则每次重启都在
        // `.ai-writer/tasks/` 里留下一个再也没人看的目录。
        taskId: stored?.snapshot.taskId ?? null,
        memory: doc.records,
        memoryStale: false,
        lastJob,
        stopped: !!retry && retry.error === null,
        error: retry ? retry.error : author ? i18n.t("roleplay.unanswered") : null,
      }));
      void get().checkBindings();
    },

    select: async (id) => {
      set((st) => ({
        activeAgentId: id,
        unread: id ? { ...st.unread, [id]: false } : st.unread,
      }));
      if (id) await get().ensureSession(id);
    },

    send: async (agentId, text, refs = [], quote) => {
      if (!distributionAllows("roleplay")) return;
      const { projectPath } = get();
      const agent = get().agents[agentId];
      const body = text.trim();
      if (!projectPath || !agent || !body) return;
      // 归纳中不接受发送：runJob 会拿同一份 history，和折叠撞在一起（同 chat 的
      // chatCompacting）。composer 的按钮也据此禁用，这里是最后一道门。
      if (get().compacting.includes(agentId)) return;

      // Preserve enqueue order even when a later attachment finishes composing first.
      // Transcript writes and attachment reads can still proceed while waiting.
      const chain = pendingSends.get(agentId) ?? { tail: Promise.resolve() };
      const previous = chain.tail;
      const active = () => pendingSends.get(agentId) === chain;
      let release!: () => void;
      const done = new Promise<void>((resolve) => { release = resolve; });
      chain.tail = done;
      pendingSends.set(agentId, chain);
      try {
        const persona = agent.authorPersona ?? get().authorPersona;
        const personaName = persona.mode === "lore" && persona.dirPath
          ? indexByDir(useLoreStore.getState().index).get(persona.dirPath!)?.name ?? ""
          : "";

        // 先落盘，再排队。模型跑不动只是一次重试，写不进去是数据丢失。
        // 轮号由追加链在落盘前一刻算出——见 appendTurnChained。
        let authorTurn: SceneTurn;
        try {
          authorTurn = await appendTurnChained(agentId, () => ({
            speaker: "author",
            speakerName: personaName,
            at: Math.floor(Date.now() / 1000),
            text: body,
          }));
        } catch (e) {
          if (active()) patchSession(agentId, (s) => ({ ...s, error: String(e) }));
          return;
        }
        if (!active()) return;
        patchSession(agentId, (s) => ({ ...s, error: null, stopped: false }));

        // `@` 引用是**内联**的，不是提名的：作者打了 @西厢 就已经决定助手该看着
        // 它说话，把那变成模型可以跳过的建议是在赌一件已经定了的事（见
        // lib/agent/chatRefs 的开头）。transcript 里存的仍是作者敲的那句话。
        const { buildChatMessage } = await import("../lib/agent/chatRefs");
        // 图片能不能上线，取决于**这个 agent 绑的模型**，不是全局那个——两级
        // 解析和 runJob 里那一句必须是同一句话（§2.14）。识图子代理开着时另外
        // 告诉模型「图在这个路径上，可以 delegate」，那和把 base64 塞给一个读不
        // 了图的模型是两件事（docs/feature/agent/subagent-lld.md §6.1）。
        const { models, activeModelId, subAgents, modelGroups } = useAiStore.getState();
        const selection = agent.modelId ?? activeModelId;
        const selectedModels = isGroupSelection(selection)
          ? resolveModelSelection(selection, models, modelGroups, canAutoSelectAsChat)
          : models.filter((model) => model.id === selection);
        const subs = subAgentsFor(agent.kind, withSessionOverrides(
          subAgents, get().sessions[agentId]?.disabledSubAgents ?? [],
        ));
        const { visionSubAgentModel } = await import("../lib/agent/subagentModel");
        // 正文已经常驻在上下文里的条目**不再内联第二份**：绑定块（或 system 层）
        // 一份、【引用资料】一份，是同一段文字在同一次请求里出现两遍，而且会一直
        // 留到那一轮被折叠。作者敲的 `@名字` 仍在正文里，模型照样知道他在说谁——
        // 那段设定本来就在它眼前。芯片也保留：作者说过要带上，界面不该偷偷抹掉。
        const resident = residentCoreDirs(
          agent, get().sessions[agentId]?.meta ?? null,
          useLoreStore.getState().index,
        );
        const inlined = refs.filter((r) => !(r.kind === "lore" && resident.has(r.entity.dirPath)));
        const composed = await buildChatMessage(body, quote, inlined, {
          // Project-relative paths in the 【附图】 list, as the assistant's.
          projectPath: get().projectPath ?? undefined,
          allowImages: selectedModels.some(canSeeImages),
          visionDelegate: visionSubAgentModel(models, subs, modelGroups) !== null,
        });
        await previous;
        if (!active() || get().sessions[agentId]?.turns[authorTurn.index - 1] !== authorTurn) return;
        set((st) => ({
          queue: [...st.queue, {
            agentId,
            authorIndex: authorTurn.index,
            wire: composed.content,
            wireText: composed.text,
            imagePaths: composed.imagePaths,
            match: composed.matchText,
            // 只记**真的内联了**的那些：常驻的早已在账本里，重复记一笔只会把
            // carrier 换成这条问句，等它折叠掉，绑定块里还在的正文就被当成没了。
            refDirs: inlined.flatMap((r) => (r.kind === "lore" ? [r.entity.dirPath] : [])),
          }],
        }));
        void pump();
      } finally {
        // A failed append still has to pass its predecessor before releasing the next sender.
        await previous;
        release();
        if (active() && chain.tail === done) pendingSends.delete(agentId);
      }
    },

    compactNow: async (agentId) => {
      if (!distributionAllows("roleplay")) return;
      const { projectPath } = get();
      const agent = get().agents[agentId];
      const session = get().sessions[agentId];
      if (!projectPath || !agent || !session?.history || !session.meta) return;
      const state = get();
      if (
        state.running.includes(agentId) ||
        state.compacting.includes(agentId) ||
        hasQueuedJob(state.queue, agentId)
      ) return;

      // Reserve the agent before the first await. send/retry/pump all read this
      // flag, so no generation can enter the async setup window beside us.
      const controller = new AbortController();
      set((st) => ({
        compacting: [...st.compacting, agentId],
        aborts: { ...st.aborts, [agentId]: controller },
      }));
      try {
        const { models, providers, activeModelId, subAgents, modelGroups } = useAiStore.getState();
        const resolved = resolveConn(models, providers, agent.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
        if (!resolved.ok) {
          patchSession(agentId, (s) => ({ ...s, error: resolved.error }));
          return;
        }
        const { model, provider } = resolved;
        // 同 runJob 的天花板，同一个函数算——手动折叠和自动折叠不能对预算各执一词。
        const messageCeiling = messageCeilingFor(
          plannedLimits({ model, provider }).contextSize,
          useAppStore.getState().contextUtilization,
          presetFor(agent.kind),
          subAgentsFor(agent.kind, withSessionOverrides(subAgents, session.disabledSubAgents)),
          models,
          { providers, modelGroups },
        );

        const apiKey = (await loadApiKey(provider.id)) ?? "";
        const out = await compactSceneNow({
          projectPath, agent,
          history: session.history, meta: session.meta,
          ceilingTokens: messageCeiling,
          summarize: (input) =>
            summarizeForCompaction(connOptions({ ...resolved, apiKey }), input, controller.signal),
        });
        if (out.status === "nothing") return;
        if (out.status === "failed") {
          patchSession(agentId, (s) => ({ ...s, error: i18n.t("ai.chat.compactFailed") }));
          return;
        }
        patchSession(agentId, (s) => {
          // 事件挂在最近一轮的日志上：日志记的是「折叠发生在哪一轮之后」，而
          // 「就在那一轮之后」正是现在。没有轮就没有落点，事件只留在历史里。
          const last = s.turns.length ? s.turns[s.turns.length - 1] : null;
          return {
            ...s,
            history: out.history,
            memory: out.memoryRecords,
            memoryStale: false,
            contextVersion: s.contextVersion + 1,
            log: last
              ? { ...s.log, [last.index]: appendAgentEventTo(s.log[last.index] ?? [], out.event) }
              : s.log,
          };
        });
        if (out.summaryToSave) await saveSummary(projectPath, agentId, out.summaryToSave);
        // 历史刚换了形状——丢会话的那种崩溃从不提前打招呼（同 runJob 的 finally）。
        if (get().aborts[agentId] === controller) await persistSession(projectPath, agentId);
      } catch (e) {
        if ((e as Error).name !== "AbortError") {
          patchSession(agentId, (s) => ({ ...s, error: String(e) }));
        }
      } finally {
        set((st) => {
          const aborts = { ...st.aborts };
          if (aborts[agentId] === controller) delete aborts[agentId];
          return { compacting: st.compacting.filter((x) => x !== agentId), aborts };
        });
        // send() may have started its transcript write just before compaction
        // reserved the agent and joined the queue while we were summarizing.
        // pump skipped it while `compacting` was set; releasing the slot must
        // wake that otherwise-stranded job.
        void pump();
      }
    },

    stop: (agentId) => {
      pendingSends.delete(agentId);
      const controller = get().aborts[agentId];
      controller?.abort();
      // 中止信号解不开一张正阻塞着的卡片：`onRoundLimit` 等的是一个 Promise，
      // 而 abort 不会让它 reject。所以这里要像 stopChat 一样主动排空本次运行
      // 的队列，否则「停止」按下去之后这个 agent 会永远卡在那张卡片上。
      if (controller) {
        useAgentStore.getState().rejectAll("aborted by user", controller);
      }
      set((st) => ({ queue: st.queue.filter((j) => j.agentId !== agentId) }));
    },

    /**
     * 重跑上一次失败的作业。
     *
     * 作者轮**不重发**——它在 `send` 里就落盘了，重试是接着那一问再跑一次模型，
     * 不是再说一遍话。committed 的作业连组装都跳过，直接用现有 history。
     */
    retry: (agentId) => {
      if (!distributionAllows("roleplay")) return;
      const session = get().sessions[agentId];
      const job = session?.error || session?.stopped ? session.lastJob : null;
      if (!job) return;
      const { running, compacting, queue } = get();
      if (
        running.includes(agentId) ||
        compacting.includes(agentId) ||
        hasQueuedJob(queue, agentId) || pendingSends.has(agentId)
      ) return;
      patchSession(agentId, (s) => ({ ...s, error: null, stopped: false }));
      set((st) => ({ queue: [...st.queue, job] }));
      void pump();
    },

    /**
     * 回退到某一个作者轮。
     *
     * 撤销的东西分四份，各有各的理由：
     *
     * 1. **transcript** —— 截到这一轮之前，先 `backupFile`。这是唯一一处重写这个
     *    文件的地方，理由写在 `truncateTurns` 的注释里：只追加那条纪律防的是悄悄
     *    丢字，而回退是作者指名道姓要撤销哪一轮。
     * 2. **wire history 整个丢掉**（连同 `session.json`）。不做外科手术式的回卷——
     *    `meta` 里挂着轮起点、注入账本、摘要，一条条往回拆很难拆对，而下一次发送
     *    本来就会从截断后的 transcript 重新播种（§2.10 的回放）。这个功能几乎是
     *    那次修复的免费副产品。
     * 3. **记忆**里 `turn >= turnIndex` 的记录删掉。留着的话角色会言之凿凿地提起
     *    一件从没发生过的事，比丢掉它更糟。见 `dropRecordsFrom`。
     * 4. **summary.md 清掉**（先备份）。滚动摘要是散文，没法按轮号截断，而它很
     *    可能已经把被撤销的那几轮写了进去——一份悄悄断言了不存在的事的摘要，正是
     *    这个功能要消除的东西。代价是长对话的远期上下文，换回来的是不会撒谎。
     */
    rewind: async (agentId, turnIndex) => {
      const { projectPath } = get();
      const agent = get().agents[agentId];
      if (!projectPath || !agent) return null;
      const { running, compacting, queue } = get();
      if (
        running.includes(agentId) ||
        compacting.includes(agentId) ||
        hasQueuedJob(queue, agentId) || pendingSends.has(agentId) ||
        fileChanges[transcriptPath(projectPath, agentId)]
      ) return null;

      const session = get().sessions[agentId];
      const turns = session?.turns ?? [];
      const target = turns.find((t) => t.index === turnIndex);
      if (!target || target.speaker !== "author") return null;

      const kept = truncateTurns(turns, turnIndex);
      const lifetime = pendingSends;
      const live = () => lifetime === pendingSends && !!get().agents[agentId];
      set(st => ({ compacting: [...st.compacting, agentId] }));
      const tPath = transcriptPath(projectPath, agentId);
      const releaseTranscript = await acquireFileChange(tPath);
      const releaseMemory = await acquireFileChange(memoryPath(projectPath, agentId));
      const undo: Rollback[] = [];
      try {
        if (!live()) return null;
        const mPath = memoryPath(projectPath, agentId);
        const doc = await loadMemoryDoc(mPath, true);
        const { doc: nextDoc, dropped } = dropRecordsFrom(doc, turnIndex, session.sceneNo);
        const transcript = await snapshotFile(projectPath, tPath);
        if (!transcript) throw new Error("Transcript missing during rewind");
        const memory = dropped.length ? await snapshotFile(projectPath, mPath) : null;
        if (dropped.length && !memory) throw new Error("Memory missing during rewind");
        const sPath = summaryPath(projectPath, agentId);
        const summary = await snapshotFile(projectPath, sPath);
        undo.push(() => writeFile(tPath, transcript.text));
        await writeFile(tPath, renderTranscript(agentId, kept, session?.initialFacetStates));
        if (memory) {
          undo.push(() => writeFile(mPath, memory.text));
          await saveMemoryDoc(mPath, agentId, nextDoc);
        }

        if (summary) {
          undo.push(() => writeFile(sPath, summary.text));
          await removeFile(sPath);
        }
        // session.json 是缓存，不备份——一段接不回任何 transcript 的 wire
        // history 备份下来也没人读得懂。
        const jPath = sessionPath(projectPath, agentId);
        if (await fileExists(jPath)) await removeFile(jPath);

        if (!live()) return null;
        patchSession(agentId, (s) => ({
          ...s,
          turns: kept,
          log: Object.fromEntries(Object.entries(s.log).filter(([k]) => Number(k) < turnIndex)),
          // 取材事实也按轮号截：留着的话，被撤销轮号上的痕迹会错挂到重写后同
          // 轮号的新对话上——那是一条看起来完全正常、内容却属于另一段对话的记录。
          contextTrace: Object.fromEntries(
            Object.entries(s.contextTrace).filter(([k]) => Number(k) < turnIndex),
          ),
          history: null,
          meta: null,
          streaming: "",
          liveLog: [],
          error: null,
          lastJob: null,
          memory: nextDoc.records,
          memoryStale: false,
        }));
        set((st) => ({
          agents: {
            ...st.agents,
            [agentId]: { ...st.agents[agentId], turnCount: kept.length, contextHash: null },
          },
        }));
        void persistRoster();
        return target.text;
      } catch (e) {
        for (const restore of undo.reverse()) {
          try { await restore(); }
          catch (rollbackError) { console.error("[roleplay] rewind rollback failed", rollbackError); }
        }
        if (live()) patchSession(agentId, (s) => ({ ...s, error: String(e) }));
        return null;
      } finally {
        releaseMemory();
        releaseTranscript();
        if (lifetime === pendingSends) {
          set(st => ({ compacting: st.compacting.filter(id => id !== agentId) }));
          void pump();
        }
      }
    },

    dequeue: (agentId) => {
      pendingSends.delete(agentId);
      set((st) => ({ queue: st.queue.filter((j) => j.agentId !== agentId) }));
    },

    promote: (agentId) => {
      set((st) => {
        const mine = st.queue.filter((j) => j.agentId === agentId);
        if (!mine.length) return st;
        return { queue: [...mine, ...st.queue.filter((j) => j.agentId !== agentId)] };
      });
      void pump();
    },

    refreshBinding: async (agentId) => {
      const { projectPath } = get();
      const agent = get().agents[agentId];
      if (!projectPath || !agent) return;
      if (get().compacting.includes(agentId)) return;

      const loreIndex = useLoreStore.getState().index;
      const session = get().sessions[agentId];
      const persona = agent.authorPersona ?? get().authorPersona;
      const { primaryText, personaCard } = await loadStaticContext(projectPath, agent);

      // 有活的历史就就地重写绑定块（对象身份不变，meta 继续指着它）；没有的
      // 话什么都不用改写——下一次发送会重新播种，那时用的自然是新内容。两条
      // 路都要把基线更新到「现在」，否则 checkBindings 下一轮又把它标成过期。
      //
      // 先补块再刷新：旧版本播种的会话可能根本没有绑定块，而「刷新了基线、清了
      // 提示、块却没写进去」正是这个按钮最不能犯的错——作者会有理由相信已经生效。
      let bound: BoundContent;
      if (session?.meta && session.history) {
        ensureBlocks(session.history, session.meta);
        bound = await refreshBoundBlock(loreIndex, agent, session.meta);
      } else {
        bound = await buildBoundContent(loreIndex, residentPathsForAgent(agent, loreIndex));
      }

      // 绑定块之外，system 层也要一起刷：主角条目、扮演指令、作者此刻的身份
      // 全住在那里，而它们只在播种时被读过一次。少了这一句，作者改完人设点
      // 「刷新设定」，看到提示条消失，模型却什么都没变——比不刷新更糟，因为
      // 现在他有理由相信已经生效了。
      if (session?.history) {
        refreshSystemPrompt(session.history, {
          agent, persona, personaCard, primaryText, loreIndex,
        });
        // system 层刚被重写，里面那份主角正文也就换成了新的——账本要按新的
        // 指纹重记一笔。不重记的话，条目的指纹已经变了、账目还是旧的，检索会
        // 把刚刚写进 system 的同一份正文再注入一遍。
        if (session.meta) {
          recordPrimaryCore(
            session.meta, loreIndex, agent.primaryDirPath, primaryText, session.history[0],
          );
        }
      }

      set((st) => ({
        agents: {
          ...st.agents,
          [agentId]: {
            ...st.agents[agentId],
            contextHash: hashText(contextSignature({
              agent, persona, personaCard, primaryText, loreIndex, boundText: bound.text,
            })),
          },
        },
        stale: { ...st.stale, [agentId]: false },
      }));
      // 上下文构成条要靠 `contextVersion` 才知道该重算。这一次刷新**就地**改了
      // 绑定块和 system 层的 content（对象身份必须不变，账本按身份持有它们），
      // 于是 `history` / `meta` 的引用都没动——不碰这个数字的话，那条计量条会
      // 一直画着刷新之前的尺寸，直到下一轮跑完才跳。作者刚加进去几千字的设定
      // 而条纹丝不动，正是 `refreshSystemPrompt` 注释里那句「操作看起来生效了，
      // 其实没有」的另一半。
      patchSession(agentId, (s) => ({
        ...s, stalePaths: bound.stalePaths, contextVersion: s.contextVersion + 1,
      }));
      void refreshPreflight(agentId);
      void persistRoster();
    },

    refreshMemory: async (agentId) => {
      const { projectPath } = get();
      if (!projectPath) return;
      if (get().compacting.includes(agentId)) return;
      const doc = await loadMemoryDoc(memoryPath(projectPath, agentId));
      const session = get().sessions[agentId];
      // 没有活的历史就不用刷——下一次发送会重新播种，那时读的就是磁盘上的新内容。
      // 有历史先补块（旧版本播种的会话可能缺），刷新才有落点。
      if (session?.meta && session.history) {
        ensureBlocks(session.history, session.meta);
        refreshMemoryBlock(session.meta, doc.records);
      }
      // 同 refreshBinding：记忆块也是就地改 content，引用不动，计量条看不见。
      patchSession(agentId, (s) => ({
        ...s, memory: doc.records, memoryStale: false, contextVersion: s.contextVersion + 1,
      }));
      void refreshPreflight(agentId);
    },

    addMemory: async (agentId, rec) => {
      const { projectPath } = get();
      if (!projectPath) return;
      // 场号照常记：作者手写的一条也属于某一场，「另起一场」丢弃它是对的——
      // 那一场既然作废，作者在那一场里补的笔记也跟着作废。
      // 作者手加的记录 `turn: 0`（＝不详），于是它不会在对话区冒出一句
      // 「记下了：…」——那句话的意思是「角色刚刚记住了」，而这条是作者自己写的，
      // 他不需要被告知。它只活在记事本里。
      const added = await mutateMemory(agentId, async (doc) => {
        const scene = await peekNextArchiveNo(projectPath, agentId);
        return addRecord(doc, { ...rec, turn: 0, scene }, Math.floor(Date.now() / 1000));
      });
      if (!added) throw new Error("Memory entry could not be added");
    },

    reviseMemory: async (agentId, id, patch) => {
      const revised = await mutateMemory(agentId, (doc) =>
        reviseRecord(doc, id, patch, Math.floor(Date.now() / 1000)));
      if (!revised) throw new Error("Memory entry could not be updated");
    },

    refreshAreas: async () => {
      const { projectPath } = get();
      if (!projectPath) { set({ areas: [] }); return; }
      try {
        set({ areas: await listAreas(projectPath) });
      } catch (e) {
        console.warn("[roleplay] areas not listed:", e);
      }
    },

    bindArea: async (agentId, target) => {
      const { projectPath } = get();
      if (!projectPath) return;
      await queueFileChange(memoryPath(projectPath, agentId), () => commitRoster(projectPath, async (undo) => {
        const agent = get().agents[agentId];
        if (!agent) throw new Error("Role no longer exists");
        const nextId = await applyAreaChoice(projectPath, agent, target, undo);
        return st => ({ agents: { ...st.agents, [agentId]: { ...st.agents[agentId], areaId: nextId } } });
      }));
      if (projectPath === get().projectPath) await get().refreshAreas();
    },
    /**
     * 重新比对每个 agent 的绑定内容。
     *
     * 遍历**整个花名册**，不只是打开过的会话：基线 (`agent.contextHash`) 现在存在
     * 花名册里，所以刚打开应用、一个会话都没打开时，攒了十个角色的项目也能立刻
     * 看出哪几个的设定变过——那正是最需要这条提示的时刻。
     *
     * 每次比对要读绑定条目的正文——知识库索引里只有元数据，特征正文不在其中。
     * 没有为此加一层「先比元数据签名、不同再读文件」的快路：绑定通常是个位数
     * 条目、agent 通常是个位数个，而这个函数只在知识库重扫之后跑一次；先加缓存
     * 层，等于为一个还没量到的问题增加一处会和真相不同步的状态。
     *
     * **顺带刷新每个 agent 的首轮预估**（`preflight`）。读的是同一组文件，所以
     * 是白捡的；而它的**适用范围比比对宽**：没有基线的 agent（还没开过口）被
     * 排除在「设定已更新」之外——它没有任何已经烘进上下文的旧内容，标成「已更新」
     * 是在报一件没发生的事（05 §2.6）——可它恰恰是最需要预估的那一个，因为上下文
     * 构成条这时只画得出工具 schema。所以这里的跳过**只跳过 `stale` 那半边**，
     * 早先那句 `if (contextHash === null) return null` 会把预估一起吞掉。
     */
    checkBindings: async () => {
      const { projectPath, order, authorPersona: globalPersona } = get();
      if (!projectPath) return;
      const sequence = ++bindingCheckSequence;
      const lifetime = pendingSends;
      const loreIndex = useLoreStore.getState().index;

      const next: Record<string, boolean> = {};
      const preflight: Record<string, PreflightEstimate> = {};
      const stalePaths: Record<string, string[]> = {};
      // 并发而不是逐个 await：每个 agent 要读绑定条目 + 主角条目 + 人设卡 + 记忆，
      // 攒了十几个角色的项目串起来就是几十次往返，而它们之间毫无依赖。
      const rows = await Promise.all(order.map(async (id) => {
        const agent = get().agents[id];
        if (!agent) return null;
        const { signature, preflight: pre } = await inspectAgent({
          projectPath, agent, loreIndex,
          persona: agent.authorPersona ?? globalPersona,
        });
        return {
          id,
          contextHash: agent.contextHash,
          preflight: pre,
          // 没有基线 = 不参与比对，但预估照给。
          stale: agent.contextHash === null ? null : hashText(signature) !== agent.contextHash,
        };
      }));
      if (sequence !== bindingCheckSequence || lifetime !== pendingSends) return;
      const currentAgents = get().agents;
      for (const row of rows) {
        if (!row || currentAgents[row.id]?.contextHash !== row.contextHash) continue;
        if (row.stale !== null) next[row.id] = row.stale;
        preflight[row.id] = row.preflight;
        stalePaths[row.id] = row.preflight.stalePaths;
      }
      set((st) => ({
        stale: { ...st.stale, ...next },
        preflight: { ...st.preflight, ...preflight },
      }));
      for (const [id, paths] of Object.entries(stalePaths)) {
        if (get().sessions[id]) patchSession(id, (s) => ({ ...s, stalePaths: paths }));
      }
    },

    sceneReader: (): SceneReader => {
      /**
       * 归档**内容**的缓存，作用域是这一次运行（`sceneReader()` 每次运行调一次）。
       *
       * 安全的理由很具体：归档文件 rename 进 `archive/` 之后**永不再改**。而缓存
       * 它是必须的——一次跨场检索要把每个角色的每一场都读一遍。
       *
       * **只缓存内容，绝不缓存目录列表**：作者可能在旁白讨论到一半时转了一场，
       * 那一场必须立刻出现在清单里。当前 transcript 同理，一律读盘（见
       * sceneTools 的文件头）。
       */
      const archived = new Map<string, ParsedTranscript>();
      const archivedText = new Map<string, string>();

      const readArchivedTranscript = async (path: string): Promise<ParsedTranscript> => {
        const hit = archived.get(path);
        if (hit) return hit;
        const parsed = await loadTranscript(path);
        archived.set(path, parsed);
        return parsed;
      };

      const readArchivedText = async (path: string): Promise<string> => {
        const hit = archivedText.get(path);
        if (hit !== undefined) return hit;
        let text = "";
        try {
          if (await fileExists(path)) text = (await readFile(path)).trim();
        } catch { /* 归档摘要读不出来不该毁掉一次列表 */ }
        archivedText.set(path, text);
        return text;
      };

      /** 一个 agent 的归档清单（每次重读目录），新的在前。 */
      const archivesOf = async (projectPath: string, agentId: string) =>
        listArchives(projectPath, agentId);

      /** 场号 → transcript 路径。当前场走 `transcript.md`。 */
      const transcriptFor = (
        projectPath: string, agentId: string, scene: number, list: ArchivedScene[],
      ): { path: string; isArchive: boolean } => {
        const hit = list.find((a) => a.no === scene);
        return hit
          ? { path: hit.path, isArchive: true }
          : { path: transcriptPath(projectPath, agentId), isArchive: false };
      };

      return {
        list: async (): Promise<SceneInfo[]> => {
          const { projectPath, order, agents } = get();
          if (!projectPath) return [];
          const out: SceneInfo[] = [];
          for (const id of order) {
            const agent = agents[id];
            if (!agent || agent.kind !== "character") continue;
            const { turns } = await loadTranscript(transcriptPath(projectPath, id));
            const summary = await loadSummary(projectPath, id);
            const memory = await loadMemoryDoc(memoryPath(projectPath, id));
            const last = turns[turns.length - 1];
            const list = await archivesOf(projectPath, id);

            const archives: ArchiveInfo[] = [];
            let detailed = 0;
            for (const a of list) {
              // 标题从 `summary-NN.md` 首行来——文件很小，每一场都读得起，而它
              // 是「转述也能找到」的主力。
              const title = (await readArchivedText(
                `${archiveDir(projectPath, id)}/summary-${String(a.no).padStart(2, "0")}.md`,
              )).split(/\r?\n/)[0]?.trim() ?? "";
              // 轮数和日期要解析整份 transcript，所以只给最近几场算——更早的
              // 旁白按场号点名去读就是了。
              let turnCount = 0;
              let from = 0;
              let to = 0;
              if (!a.discarded && detailed < ARCHIVE_DETAIL_LIMIT) {
                detailed += 1;
                const parsed = await readArchivedTranscript(a.path);
                turnCount = parsed.turns.length;
                from = parsed.turns[0]?.at ?? 0;
                to = parsed.turns[parsed.turns.length - 1]?.at ?? 0;
              }
              archives.push({ no: a.no, discarded: a.discarded, title, turnCount, from, to });
            }

            out.push({
              agentId: id,
              name: agent.name,
              primary: agent.primaryDirPath?.split(/[/\\]/).pop() ?? "",
              turnCount: turns.length,
              openMemory: memory.records.filter((r) => r.status === "open").length,
              lastAt: last?.at ?? 0,
              gist: summary.split(/\r?\n/)[0] ?? (last ? scriptPreview(last.text, ROSTER_PREVIEW_CHARS) : ""),
              sceneNo: currentSceneNo(list.map((a) => a.no)),
              archives,
            });
          }
          return out;
        },

        read: async (agentId, scene): Promise<SceneSlice> => {
          const { projectPath } = get();
          if (!projectPath) return { turns: [], total: 0, renumbered: false };
          const list = await archivesOf(projectPath, agentId);
          const { path, isArchive } = transcriptFor(projectPath, agentId, scene, list);
          const { turns, renumbered } = isArchive
            ? await readArchivedTranscript(path)
            : await loadTranscript(path);
          return { turns, total: turns.length, renumbered };
        },

        summary: async (agentId, scene) => {
          const { projectPath } = get();
          if (!projectPath) return "";
          const list = await archivesOf(projectPath, agentId);
          if (!list.some((a) => a.no === scene)) return loadSummary(projectPath, agentId);
          return readArchivedText(
            `${archiveDir(projectPath, agentId)}/summary-${String(scene).padStart(2, "0")}.md`,
          );
        },

        memory: async (agentId, includeClosed) => {
          const { projectPath } = get();
          if (!projectPath) return [];
          const doc = await loadMemoryDoc(memoryPath(projectPath, agentId));
          return includeClosed ? doc.records : doc.records.filter((r) => r.status === "open");
        },

        /**
         * 记忆区。**读的是区目录，不是 `loreIndex`**——记忆区绝不并进项目索引，
         * 那会把隔离从「它不在那里」降级成一个要在六处同时正确的过滤器（06 §4）。
         * 这里是一条显式的只读路径，六条隔离仍然自动成立。
         */
        area: async (agentId): Promise<AreaNote[]> => {
          const { projectPath, agents } = get();
          const areaId = agents[agentId]?.areaId;
          if (!projectPath || !areaId) return [];
          try {
            const entities = areaEntities(await scanArea(projectPath, areaId));
            const notes: AreaNote[] = [];
            for (const e of entities) {
              // 场号只在 frontmatter 里，索引里没有。按命中之后再读代价太绕
              // （调用方要拿着 dirPath 回头找），而一个区的条目是几十条量级、
              // 文件都很小，一次列全比多绕一层值。
              let scene = 0;
              try {
                const { data } = parseFrontmatter(await readFile(`${e.dirPath}/index.md`));
                if (typeof data.scene === "number") scene = data.scene;
              } catch { /* 读不出就是不详，不猜 */ }
              notes.push({ title: e.name, summary: e.summary, keys: e.aliases, scene });
            }
            // 新的在前：作者问「之前那件事」时，近的比远的更可能是答案。
            return notes.sort((a, b) => b.scene - a.scene);
          } catch (e) {
            console.warn("[roleplay] memory area not read for narrator:", e);
            return [];
          }
        },
      };
    },
  };
});
