import i18n from "../../i18n";
import { appendAgentEventTo } from "../../lib/agent/events";
import { summarizeForCompaction } from "../../lib/agent/compactRun";
import { compactTriggerFor } from "../../lib/agent/compact";
import { repairToolCallPairing } from "../../lib/agent/runtime";
import type { useAppStore } from "../appStore";
import { connOptions, type ConnResolution } from "../../lib/ai/conn";
import { canSeeImages } from "../../lib/ai/configDb";
import { imagePart, imagesWithinBudget } from "../../lib/ai/imagePart";
import { measureCharsPerToken } from "../../lib/context/budget";
import type { FacetImageCandidate } from "../../lib/context/facetImages";
import { prepareTurnFacetImages } from "../../lib/context/prepareTurnFacetImages";
import { loadWorkspaceInstructions, workspaceInstructionsForBudget } from "../../lib/context/workspaceInstructions";
import { imageForModel } from "../../lib/image/normalize";
import { boundFacetImages } from "../../lib/roleplay/context";
import { roleplayStateContext, roleplayTurnWindow } from "../../lib/roleplay/facetState";
import { resolveCharacterKnowledge } from "../../lib/roleplay/knowledge";
import { AREA_BUDGET_TOKENS, type AuthorPersona, type RoleplayAgent } from "../../lib/roleplay/model";
import { prepareContinuedHistory, prepareSeededHistory, refreshRoleplayFacetImages } from "../../lib/roleplay/run";
import { namedRefs, type TurnContextTrace } from "../../lib/roleplay/trace";
import { saveSummary } from "../../lib/roleplay/store";
import { MAX_IMAGE_BYTES } from "../../lib/fs/images";
import { contributingEntities } from "../../lib/context/loreSelect";
import type { LoreIndex } from "../../lib/lore/model";
import { baseName } from "../../lib/paths";
import { useLoreStore } from "../loreStore";
import { emptySession, type RoleplayRuntime } from "./sessions";
import type { Job } from "./types";

interface Preparation {
  job: Job;
  projectPath: string;
  agent: RoleplayAgent;
  controller: AbortController;
  loreIndex: LoreIndex;
  persona: AuthorPersona;
  resolved: Extract<ConnResolution, { ok: true }>;
  apiKey: string;
  contextWindow: number | undefined;
  messageCeiling: number;
  settings: Pick<ReturnType<typeof useAppStore.getState>,
    "loreBudgetTokens" | "autoCompact" | "compactTriggerTokens" | "compactTriggerRatio">;
}

/** Retry, seed, or continue. Commit the assembled question before preparing
 * images so that retrying an image failure cannot duplicate an author turn. */
export async function prepareJob(runtime: RoleplayRuntime, options: Preparation) {
  const { get, set, patchSession, persistRoster } = runtime;
  const { job, projectPath, agent, controller, loreIndex, persona, resolved, apiKey,
    contextWindow, messageCeiling, settings } = options;
  const { loreBudgetTokens, autoCompact, compactTriggerTokens, compactTriggerRatio } = settings;
  const { model } = resolved;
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
  return {
    conn, history, resolvedKnowledge, turnContextCarrier, turnContextParts,
    contextTrace, committed, workspaceInstructions,
  };
}
