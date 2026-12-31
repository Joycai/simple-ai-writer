import i18n from "../../i18n";
import { backupFile } from "../../lib/agent/backup";
import type { StreamMessage } from "../../lib/ai/types";
import { ensureBlocks, refreshMemoryBlock, type RoleplaySessionMeta } from "../../lib/roleplay/context";
import { loadMemoryDoc, saveMemoryDoc, type MemoryDoc } from "../../lib/roleplay/memory";
import type { MemoryRecord, SceneTurn } from "../../lib/roleplay/model";
import { loadSession, memoryPath, peekNextArchiveNo, saveSession, transcriptPath } from "../../lib/roleplay/store";
import { appendTurn, loadTranscript } from "../../lib/roleplay/transcript";
import type { StoreApi } from "zustand";
import type { Job, LiveSession, RoleplayState } from "./types";

export function emptySession(): LiveSession {
  return {
    turns: [], sceneNo: 1, log: {}, history: null, meta: null, streaming: "", liveLog: [],
    usage: null, stalePaths: [], memory: [], memoryStale: false,
    workspace: null, stopped: false, contextTrace: {}, disabledSubAgents: [], taskId: null,
    contextVersion: 0, error: null, lastJob: null,
  };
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

/** One lock table and one send lifetime per store. Switching projects replaces
 * the send lifetime but keeps prior writes visible to a subsequent reopen. */
export function createSessions(set: StoreApi<RoleplayState>["setState"], get: StoreApi<RoleplayState>["getState"]) {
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

  const sessionActions: Pick<RoleplayState, "ensureSession" | "select"> = {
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
  };

  return {
    set, get, sessionActions, patchSession, fileChanges, acquireFileChange, queueFileChange,
    appendTurnChained, mutateMemory, persistSession,
    getPendingSends: () => pendingSends,
    resetSends: () => { pendingSends = new Map(); },
  };
}

export type RoleplayRuntime = ReturnType<typeof createSessions> & { persistRoster: () => Promise<void> };
