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
 * ## 三条贯穿自由扮演的约定
 *
 * 1. **transcript 先写、后跑模型。** 作者按下发送的那一刻字就落盘了；模型
 *    调用失败、被中止、应用崩溃，都不该让作者写的那句话消失。
 * 2. **绑定块的对象身份由 meta 持有**（见 lib/roleplay/context），所以刷新
 *    绑定是就地改 content，不是换消息。
 * 3. **旁白的 SceneReader 每次都读盘**，因为 ToolContext 是运行快照，而作者
 *    完全可能在旁白思考的这十几秒里去和别的角色聊了三轮。
 */

import { distributionAllows } from "../lib/distribution";
import { create } from "zustand";
import i18n from "../i18n";
import { useComposerStore } from "./composerStore";
import { appendAgentEventTo } from "../lib/agent/events";
import { summarizeForCompaction } from "../lib/agent/compactRun";
import { presetFor, subAgentsFor } from "../lib/roleplay/presets";
import { withSessionOverrides } from "../lib/agent/subagentModel";
import { useAppStore } from "./appStore";
import { connOptions, plannedLimits, resolveConn } from "../lib/ai/conn";
import { canAutoSelectAsChat } from "../lib/ai/configDb";
import { messageCeilingFor } from "../lib/agent/toolCost";
import { hashText } from "../lib/context/memory";
import { loadApiKey } from "../lib/keyStore";
import {
  buildBoundContent,
  contextSignature,
  ensureBlocks,
  recordPrimaryCore,
  refreshBoundBlock,
  refreshMemoryBlock,
  refreshSystemPrompt,
  type BoundContent,
} from "../lib/roleplay/context";
import {
  defaultCharacterKnowledge,
  effectiveKnowledge,
  residentPathsForAgent,
  sanitizeKnowledge,
} from "../lib/roleplay/knowledge";
import { addRecord, loadMemoryDoc, reviseRecord } from "../lib/roleplay/memory";
import { NO_PERSONA, generateAgentId, type RoleplayAgent } from "../lib/roleplay/model";
import { inspectAgent, loadStaticContext, compactSceneNow } from "../lib/roleplay/run";
import type { PreflightEstimate } from "../lib/roleplay/trace";
import {
  areaDir,
  createArea,
  generateAreaId,
  isValidAreaId,
  listAreas,
  loadAreaMeta,
  saveAreaMeta,
  type AreaMeta,
} from "../lib/roleplay/area";
import { hasQueuedJob } from "../lib/roleplay/scheduler";
import {
  agentDir,
  deleteAgentDir,
  loadRoster,
  memoryPath,
  peekNextArchiveNo,
  readPersonaSource,
  personaPath,
  rosterPath,
  saveRoster,
  savePersonaCard,
  saveSummary,
  transcriptPath,
} from "../lib/roleplay/store";
import { fileExists, removeDir, removeFile, renamePath, writeFile } from "../lib/fs/fileio";
import { removeRoleplayStash, sweepRoleplayStash } from "../lib/agent/chatStash";
import { useLoreStore } from "./loreStore";
import { useAiStore } from "./aiStore";
import { createSessions } from "./roleplay/sessions";
import { createJobQueue } from "./roleplay/queue";
import { sceneActions } from "./roleplay/sceneLifecycle";
import { createSceneReader } from "./roleplay/sceneReader";
import type { RoleplayState } from "./roleplay/types";

export type { AgentDraft, LiveSession } from "./roleplay/types";

export const useRoleplayStore = create<RoleplayState>((set, get) => {
  const sessions = createSessions(set, get);
  const { fileChanges, getPendingSends, resetSends, queueFileChange, patchSession, mutateMemory, persistSession } = sessions;
  let bindingCheckSequence = 0;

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
    const lifetime = getPendingSends();
    if (!projectPath) return;
    try {
      await queueFileChange(rosterPath(projectPath), async () => {
        if (lifetime === getPendingSends()) await writeRoster(projectPath, get());
      });
    } catch (e) { console.warn("[roleplay] roster save failed:", e); }
  };

  async function commitRoster(project: string, prepare: (undo: Rollback[]) => Promise<RosterUpdate>) {
    const lifetime = getPendingSends();
    return queueFileChange(rosterPath(project), async () => {
      const current = () => project === get().projectPath && lifetime === getPendingSends();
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

  const runtime = { ...sessions, persistRoster };
  const { actions, pump, releaseAllSoloSlots } = createJobQueue(runtime);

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

    ...sessions.sessionActions,
    ...actions,
    ...sceneActions(runtime, pump),
    sceneReader: () => createSceneReader(get),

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
        resetSends();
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
      resetSends();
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

    removeAgent: async (id) => {
      const { projectPath } = get();
      if (!projectPath || !get().agents[id]) return;
      const lifetime = getPendingSends();
      get().stop(id);
      // A stopped run still writes its retry snapshot before releasing its slot.
      if (get().running.includes(id)) {
        await new Promise<void>(resolve => {
          const off = useRoleplayStore.subscribe(state => {
            if (state.running.includes(id) && lifetime === getPendingSends()) return;
            off();
            resolve();
          });
        });
      }
      if (lifetime !== getPendingSends()) return;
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
      const lifetime = getPendingSends();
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
      if (sequence !== bindingCheckSequence || lifetime !== getPendingSends()) return;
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
  };
});
