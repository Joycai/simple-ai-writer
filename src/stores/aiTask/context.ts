import { semanticPrefs } from "../../lib/context/semanticPrefs";
import { documentWindowLimit, DOCUMENT_RECAP_CHARS } from "../../lib/context/documentRetrievalPolicy";
import type { StoreApi } from "zustand/vanilla";
import i18n from "../../i18n";
import { profileSystemPrompt, resolveAppendAnchor, type TaskExtras } from "../../lib/context/rag";
import { resolveTaskInstruction } from "../../lib/context/taskInstruction";
import { withCurrentTime } from "../../lib/context/clock";
import { docModel, findTask, promptParams } from "../../lib/profile/active";
import { AGENT_ASSIST_PRESET, presetForTools, toolBriefingFor } from "../../lib/agent/presets";
import {
  loadWorkspaceInstructions,
  withWorkspaceInstructions,
  workspaceInstructionsForBudget,
} from "../../lib/context/workspaceInstructions";
import {
  effectiveInputCeiling,
  fixedContextChars,
  measureCharsPerToken,
  planContextBudget,
  reflowMemoryBudget,
} from "../../lib/context/budget";
import { BOOK_PREV_TAIL_CHARS, buildBookContext } from "../../lib/context/bookContext";
import { loadMemory, projectRelativePath } from "../../lib/context/memory";
import { workflowBriefingSection } from "../../lib/workflow";
import { docxBriefingSection } from "../../lib/docx/briefing";
import { currentFormats } from "../docFormatStore";
import { useAiStore } from "../aiStore";
import { canAutoSelectAsChat } from "../../lib/ai/configDb";
import { plannedLimits, resolveConn } from "../../lib/ai/conn";
import { useAppStore } from "../appStore";
import { useLoreStore } from "../loreStore";
import { ownsProject } from "../projectSession";
import { useProjectStore } from "../projectStore";
import { createTaskWorkspace } from "../../lib/agent/taskWorkspace";
import { routeTools } from "../../lib/agent/routing";
import { plannedToolTokens, toolTokensOf } from "../../lib/agent/toolCost";
import { isParallelSafeTool, partitionByGroup } from "../../lib/agent/registry";
import { getWritingFocus, type WritingFocus } from "../openDocument";
import type { TaskKind, AiTaskState } from "../aiTaskStore";

export interface ParallelCandidateRun {
  modelId: string;
  focus: WritingFocus;
  controller: AbortController;
  queryTerms(load: () => Promise<string[]>): Promise<string[]>;
}

/** Capture focus and project identity before I/O, and plan the exact request. */
export async function prepareTask(
  get: () => AiTaskState, set: StoreApi<AiTaskState>["setState"], parallel: ParallelCandidateRun | undefined,
  kind: TaskKind, customInstruction?: string, continueLength?: number, extras?: TaskExtras,
  opts?: Parameters<AiTaskState["runTask"]>[4],
) {
  parallel?.controller.signal.throwIfAborted();
  const { activeModelId, activePromptId, models, providers, prompts, subAgents, modelGroups } = useAiStore.getState();
  const session = useProjectStore.getState();
  const { projectPath } = session;
  const inProject = () => ownsProject(session, useProjectStore.getState());
  const { index: loreIndex, scope: loreScope } = useLoreStore.getState();

  if (!projectPath) { set({ error: i18n.t("ai.errors.noProject") }); return; }

  // 取材范围折进 extras 一次，而不是在下面三个 assembleContext 调用点各写一遍：
  // 漏掉任何一个，围栏就在那条路径上安静地失效（而失效是看不见的——上下文里只是
  // 多了几条别的设定）。
  extras = { ...extras, loreScope };

  const resolved = resolveConn(models, providers, parallel?.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
  if (!resolved.ok) { set({ error: resolved.error }); return; }
  const { model, provider } = resolved;

  // Everything below reads the task's *definition* rather than testing its id,
  // so a profile can offer any number of tasks. An id the active profile
  // doesn't define is a real case (persisted panel state surviving a profile
  // switch), not a defensive branch.
  const task = findTask(kind);
  if (!task) { set({ error: i18n.t("ai.errors.taskNotFound", { task: kind }) }); return; }

  // Having tools *is* what makes a run agentic — see presetForTools. Resolved
  // here rather than at the branch below because the system prompt depends on
  // it, and the context budget measures that prompt.
  const preset = presetForTools(task.tools);
  const isAgentic = preset !== null;
  // Keep read tools and their delegates, with independent lazy workspaces.
  // Comparison candidates have no approval channel, so omit optional tools
  // whose registry access can write (for example file translation / ASR).
  const comparisonWorkspace = parallel && preset ? createTaskWorkspace(projectPath, model.id) : undefined;
  const comparisonRoute = parallel && preset ? routeTools(preset, subAgents, comparisonWorkspace, models, { providers, modelGroups }) : null;
  if (comparisonRoute) comparisonRoute.tools = comparisonRoute.tools.filter(isParallelSafeTool);
  // What this run's tool schemas will cost. Not part of `fixedChars` below:
  // that is a char count converted with the manuscript's own charsPerToken,
  // and the schemas are English JSON on a different ratio entirely — see
  // ContextBudgetInput.toolSchemaTokens.
  const toolSchemaTokens = comparisonRoute ? (() => {
    const { resident, searchable } = partitionByGroup(comparisonRoute.tools, preset?.residentGroups);
    return toolTokensOf(resident, searchable, comparisonRoute.searchReadsPages);
  })() : plannedToolTokens(
    preset, useAiStore.getState().subAgents, models, { mcp: preset === AGENT_ASSIST_PRESET && opts?.fromBatch !== true, providers, modelGroups },
  );

  // System prompt: user-selected prompt (scene === "system"), else default
  const prompt = prompts.find((p) => p.id === activePromptId);
  const basePrompt = prompt?.content ?? profileSystemPrompt();
  // The tool briefing belongs in the SYSTEM layer for the same reason the
  // chat's does (see agentStore): it is a standing fact about this run, not a
  // step of the task. Empty for every tier that needs none — see
  // toolBriefingFor for which and why.
  const briefing = toolBriefingFor(
    task.tools,
    promptParams(i18n.language === "zh-CN", task.packId),
  );
  // Single-shot run: the clock closes the system layer (lib/context/clock).
  const systemPrompt = withCurrentTime(briefing ? `${basePrompt}\n\n${briefing}` : basePrompt);

  // Snapshot the writing focus and the committed selection together, here —
  // before the keyring read below and every other await further down (memory
  // load, book-context build) gives the author a window to switch files or
  // change the selection mid-setup. Use nothing else for the rest of the
  // run: file identity, text, and selection all come from this one atomic
  // read, never re-fetched via get(). (Lazy import — avoids a store cycle.)
  const focus = parallel?.focus ?? getWritingFocus();
  const documentText = focus.text;
  const activeFilePath = focus.filePath;
  const documentFile = activeFilePath ? projectRelativePath(projectPath, activeFilePath) ?? undefined : undefined;
  const selection = get().selection;
  const selectionRange = get().selectionRange;
  const outputEditTarget = task.target === "replace"
    ? { selection, range: selectionRange ? { ...selectionRange } : null }
    : null;
  if (!focus.settled) { set({ error: i18n.t("ai.errors.focusNotReady") }); return; }

  // Story memory for the focused document (前情提要 layer). Read from disk so
  // manual edits to the memory file are picked up; null when none exists.
  //
  // Skipped entirely when the profile's documents don't use rolling memory —
  // a null here is what makes every downstream layer (the budget's hasMemory,
  // assembleContext's 前情提要) drop out on its own.
  const docs = docModel();
  const memory = docs.memory && activeFilePath
    ? await loadMemory(projectPath, activeFilePath)
    : null;
  parallel?.controller.signal.throwIfAborted();
  if (!inProject()) return;

  const workflow = preset?.tools.includes("read_workflow") ? await workflowBriefingSection(projectPath) : "";
  if (!inProject()) return;
  const formats = preset?.tools.includes("export_docx") ? currentFormats() : undefined;
  const instruction = resolveTaskInstruction({
    task, prompts, ask: customInstruction, length: continueLength, documentText, workflow,
    docx: formats && docxBriefingSection(formats.presets, formats.defaultId),
  });
  // 作者意图进匹配靶，折进 extras 一次，同上面的 loreScope。
  //
  // 在此之前，面板任务的取材靶子只有「选中文本 + 锚点前 500 字」——作者在指令框
  // 打的字、填的大纲、写的附加要求，一个字都不参与知识库匹配（`extraMatchText`
  // 全仓只有 agentStore 传）。于是「写沈舟的潜入场景」这句话既召不来〈沈舟〉，也激活
  // 不了她那条 keys 里写着「潜入」的特征，而作者看到的只是一个空的【知识库】块。
  //
  // **只收作者亲手打的字**，绝不传拼好的 `instruction`。后者里有两样东西必须挡在
  // 靶子外：内置模板（应用自己的字，它命中的条目是每次运行都稳定复现的噪声），以及
  // `tools: "full"` 任务尾部挂的工作流卡清单 + docx 格式清单——那两份清单里全是
  // 名词短语，跟条目名撞车只是时间问题，撞上之后的样子是「某个条目莫名其妙每次都进」。
  //
  // customInstruction 只在 freeform 任务里算数，理由同上面 `instruction` 的分支：
  // 非 freeform 任务根本不会把它发给模型，那它也就不该左右取材。
  // 见 docs/feature/lore/lore-retrieval-plan.md §3
  const authorIntent = [
    task.freeform ? customInstruction : null,
    extras?.outline,
    extras?.requirement,
    extras?.additionalKnowledge,
  ]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join("\n");
  // 空串不覆盖调用方自己传的值——面板不传，但 runTask 是公开入口。
  if (authorIntent) extras = { ...extras, extraMatchText: authorIntent };

  // ── Context budget ──────────────────────────────────────────────────────
  // Divide the model's window between the layers we can size: lore (the
  // author's explicit setting) and the two recap layers (whatever is left).
  // Must be planned *before* the book context is built — that build spends its
  // own budget. See lib/context/budget.ts.
  const { loreBudgetTokens, contextUtilization } = useAppStore.getState();
  const isContinue = !!task.continuation;
  // A continuation only gets the preceding documents when this project's
  // documents actually have a "preceding" — see DocModel.priorContext.
  const useBookContext = isContinue && docs.priorContext;
  // Where this request is anchored in the document — both the book-context
  // build and the recent-window budget measure backwards from here.
  //
  // The range is verified against the live text before it is trusted, the same
  // way assembleContext does: an offset only means something in the document it
  // was recorded in, and an anchor pointing past the end of *this* one makes
  // the book-context bridge decide "we're deep into the chapter" for a file the
  // author just opened. Anything that doesn't check out falls back to the end
  // of the document, which is where a continuation belongs anyway.
  const anchorRange = selectionRange;
  const anchorValid =
    !!anchorRange &&
    anchorRange.to <= documentText.length &&
    documentText.slice(anchorRange.from, anchorRange.to) === selection;
  // Continue resolves through the shared anchor instead, so the budget window
  // and the book-context bridge measure from the very offset assembleContext
  // will slice from — and that the panel has already named for the author.
  const anchorOffset = isContinue
    ? extras?.appendAnchor ?? resolveAppendAnchor(documentText, selection, anchorRange)
    : anchorValid ? anchorRange!.to : documentText.length;
  // Same resolution the request itself will use (lib/ai/conn) — a planner
  // that assumed a different ceiling than the wire sent is how a "context
  // budget" stops describing what actually happened.
  const limits = plannedLimits({ model, provider });
  const messageBudget = Math.max(1, effectiveInputCeiling(limits.contextSize, contextUtilization, toolSchemaTokens) - toolSchemaTokens);
  const workspaceInstructions = workspaceInstructionsForBudget(await loadWorkspaceInstructions(projectPath), messageBudget);
  if (!inProject()) return;
  parallel?.controller.signal.throwIfAborted();
  const retrievalPrefs = semanticPrefs(projectPath);
  const retrievalLimit = documentFile ? documentWindowLimit(retrievalPrefs) : undefined;
  const plan = planContextBudget({
    contextSize: limits.contextSize,
    maxOutputTokens: limits.maxOutput,
    utilization: contextUtilization,
    loreBudgetTokens,
    toolSchemaTokens,
    fixedChars: fixedContextChars({
      systemPromptChars: withWorkspaceInstructions(systemPrompt, workspaceInstructions).length,
      taskInstructionChars: instruction.length,
      // Continue never sends the selection as its own 【选中内容】 block (see
      // assembleContext's append mode) — it is an anchor, and its characters
      // reach the model only as part of 【近期内容】, which is a *plannable*
      // layer with its own budget. Billing them here as a fixed cost too
      // charges the same text twice and shrinks every other layer for it.
      selectionChars: isContinue ? 0 : selection.length,
      outlineChars: extras?.outline?.length,
      knowledgeChars: extras?.additionalKnowledge?.length,
      prevChapterTailChars: useBookContext ? BOOK_PREV_TAIL_CHARS : 0,
    }),
    // Undefined for continue/custom (no picker) → the planner grows the
    // verbatim window with the model. Polish/rewrite/summary pass the author's
    // explicit 「参考上下文范围」 choice, which is honored as-is.
    recentWindowChars: extras?.contextChars,
    recentWindowLimitChars: retrievalLimit,
    recapLimitChars: retrievalLimit !== undefined ? DOCUMENT_RECAP_CHARS : undefined,
    availableRecentChars: Math.max(0, anchorOffset),
    hasMemory: !!memory && memory.segments.length > 0,
    includeBookContext: useBookContext,
    replyChars: isContinue ? continueLength : undefined,
    // Measured from this manuscript, so a Chinese and an English project each
    // get budgets their own tokenizer cost agrees with.
    charsPerToken: measureCharsPerToken(documentText),
  });

  // Book-level continuation memory: recap of prior chapters + the previous
  // chapter's ending, resolved from the outline order (.ai-writer/outline.json).
  // Only for "continue" — this is what lets a freshly-started chapter know what
  // happened in the chapters before it.
  let bookExtras: Partial<TaskExtras> = {};
  let bookUsedChars = 0;
  if (useBookContext && activeFilePath) {
    try {
      const { fileTree } = useProjectStore.getState();
      const bookContext = await buildBookContext(
        projectPath, fileTree, activeFilePath, anchorOffset, plan.bookPriorChars,
        extras?.bridgeChapter,
      );
      if (bookContext) {
        bookExtras = { bookContext };
        bookUsedChars = bookContext.priorSummary.length;
      }
    } catch {
      // best-effort — continuation still works without book context
    }
  }
  parallel?.controller.signal.throwIfAborted();
  if (!inProject()) return;
  // Whatever 【全书前情】 didn't spend goes to 【前情提要】.
  const memoryBudgetChars = reflowMemoryBudget(plan, bookUsedChars);


  return {
    projectPath, inProject, loreIndex, loreScope, models, providers, subAgents, modelGroups, resolved, model, provider,
    task, preset, isAgentic, comparisonWorkspace, comparisonRoute, systemPrompt,
    focus, documentText, activeFilePath, documentFile, selection, selectionRange, outputEditTarget,
    docs, memory, instruction, authorIntent, isContinue, anchorOffset, workspaceInstructions,
    plan, retrievalPrefs, memoryBudgetChars, bookExtras, bookUsedChars, extras,
  };
}
