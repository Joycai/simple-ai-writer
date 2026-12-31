import { distributionAllows } from "../../lib/distribution";
import i18n from "../../i18n";
import { appendAgentEventTo, type AgentEvent } from "../../lib/agent/events";
import { createStreamThrottle } from "../../lib/agent/streamThrottle";
import { presetFor, subAgentsFor } from "../../lib/roleplay/presets";
import { routeTools } from "../../lib/agent/routing";
import { runAgent } from "../../lib/agent/runtime";
import { createTaskWorkspace } from "../../lib/agent/taskWorkspace";
import { resolveSubAgentConn, withSessionOverrides } from "../../lib/agent/subagentModel";
import { toolAppState } from "../toolAppState";
import { useAppStore } from "../appStore";
import { plannedLimits, resolveConn } from "../../lib/ai/conn";
import { canAutoSelectAsChat, canSeeImages, costFor } from "../../lib/ai/configDb";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { projectedFacetImageReport } from "../../lib/context/facetImages";
import { messageCeilingFor } from "../../lib/agent/toolCost";
import { loadApiKey } from "../../lib/keyStore";
import { notify } from "../../lib/notify";
import { addRecord, loadMemoryDoc, reviseRecord } from "../../lib/roleplay/memory";
import type { AgentMemoryStore } from "../../lib/roleplay/memoryTools";
import { conversationReader } from "../../lib/roleplay/run";
import { memoryPath, peekNextArchiveNo } from "../../lib/roleplay/store";
import { useLoreStore } from "../loreStore";
import { useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";
import { prepareJob } from "./prepareJob";
import type { RoleplayRuntime } from "./sessions";
import type { Job } from "./types";

/**
 * 起跑一个作业。
 *
 * 作者轮**已经**在 `send` 里落盘了——这里只负责跑模型和写回复。分开是因为
 * 这两件事的失败后果完全不同：写不进 transcript 是数据丢失，跑不动模型只是
 * 一次重试。
 */
export async function runJob(
  runtime: RoleplayRuntime, job: Job, pump: () => Promise<void>, release: () => void,
) {
  const { set, get, getPendingSends, patchSession, persistSession, appendTurnChained, mutateMemory, persistRoster } = runtime;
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
    const lifetime = getPendingSends();
    patchSession(job.agentId, (s) => ({ ...s, error: resolved.error, stopped: false, lastJob: job }));
    await persistRun();
    if (lifetime !== getPendingSends()) {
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
  const settings = useAppStore.getState();
  const { contextUtilization } = settings;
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
    const prepared = await prepareJob(runtime, {
      job, projectPath, agent, controller, loreIndex, persona, resolved, apiKey, contextWindow, messageCeiling, settings,
    });
    controller.signal.throwIfAborted();
    const { conn, history, resolvedKnowledge, turnContextCarrier, turnContextParts, committed, workspaceInstructions } = prepared;
    let { contextTrace } = prepared;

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
}
