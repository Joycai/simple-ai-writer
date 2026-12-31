import { isGroupSelection, resolveModelSelection } from "../../lib/ai/modelGroups";
import { distributionAllows } from "../../lib/distribution";
import { subAgentsFor } from "../../lib/roleplay/presets";
import { withSessionOverrides } from "../../lib/agent/subagentModel";
import { canAutoSelectAsChat, canSeeImages } from "../../lib/ai/configDb";
import { residentCoreDirs } from "../../lib/roleplay/context";
import { MAX_CONCURRENT_RUNS, type SceneTurn } from "../../lib/roleplay/model";
import {
  hasQueuedJob,
  nextRunnableJobIndex,
  onRoleplaySlotReleased,
  releaseRoleplaySlot,
  tryAcquireRoleplaySlot,
} from "../../lib/roleplay/scheduler";
import { indexByDir } from "../../lib/roleplay/trace";
import { useLoreStore } from "../loreStore";
import { useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";
import { runJob } from "./runJob";
import type { RoleplayRuntime } from "./sessions";
import type { RoleplayState } from "./types";

/** The slot listener belongs to the store, not to individual sessions. */
export function createJobQueue(runtime: RoleplayRuntime) {
  const { get, set, getPendingSends, patchSession, appendTurnChained } = runtime;
  let slotSeq = 0;
  const activeSlotKeys = new Set<string>();
  const releaseAllSoloSlots = () => {
    for (const key of [...activeSlotKeys]) {
      activeSlotKeys.delete(key);
      releaseRoleplaySlot(key);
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
      void runJob(runtime, job, pump, () => {
        if (activeSlotKeys.delete(slotKey)) releaseRoleplaySlot(slotKey);
      });
    }
  };

  onRoleplaySlotReleased(() => {
    if (get().queue.length > 0) void pump();
  });

  const actions: Pick<RoleplayState, "send" | "stop" | "retry" | "dequeue" | "promote"> = {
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
      const chain = getPendingSends().get(agentId) ?? { tail: Promise.resolve() };
      const previous = chain.tail;
      const active = () => getPendingSends().get(agentId) === chain;
      let release!: () => void;
      const done = new Promise<void>((resolve) => { release = resolve; });
      chain.tail = done;
      getPendingSends().set(agentId, chain);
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
        const { buildChatMessage } = await import("../../lib/agent/chatRefs");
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
        const { visionSubAgentModel } = await import("../../lib/agent/subagentModel");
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
        if (active() && chain.tail === done) getPendingSends().delete(agentId);
      }
    },

    stop: (agentId) => {
      getPendingSends().delete(agentId);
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
        hasQueuedJob(queue, agentId) || getPendingSends().has(agentId)
      ) return;
      patchSession(agentId, (s) => ({ ...s, error: null, stopped: false }));
      set((st) => ({ queue: [...st.queue, job] }));
      void pump();
    },

    dequeue: (agentId) => {
      getPendingSends().delete(agentId);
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
  };
  return { actions, pump, releaseAllSoloSlots };
}
