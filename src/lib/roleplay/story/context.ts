/**
 * Actor context assembly & prelude maintenance for Theater Story Mode.
 *
 * Strictly preserves:
 * - Zero wall-clock injection in `role: "system"` (actors live on narrative timeline).
 * - Zero `PlayerStance` injection in `history[0]` (switching stances causes 0 cache invalidations).
 * - Fixed prelude slots: `[0]` system, `[1]` shared+private bound block, `[2]` causal memory block,
 *   all surviving `compactChatHistory`, while `[3]` `meta.seedContext` drops cleanly on compaction.
 */

import i18n from "../../../i18n";
import {
  clearCarrier,
  coreDoneFor,
  createSessionMeta,
  injectedFacetsFor,
  noteTurnStart,
  recordInjection,
  recordInjectionsFromReport,
  type ChatSessionMeta,
} from "../../agent/compact";
import { estimateTextTokens } from "../../ai/tokenEstimate";
import type { StreamMessage } from "../../ai/types";
import { hashText } from "../../context/memory";
import type { LoreActivationReport } from "../../context/loreSelect";
import { selectWithNarrativeState, type TaskExtras } from "../../context/rag";
import type { LoreScope } from "../../lore/collections";
import type { LoreIndex } from "../../lore/model";
import { buildBoundContent, buildSystemPrompt, recordPrimaryCore, type BoundContent } from "../context";
import { isSamePath } from "../../paths";
import { renderMemoryBlock } from "../memory";
import { NO_PERSONA, type MemoryRecord } from "../model";
import { indexByDir, type ResidentPiece } from "../trace";
import { mergeStoryKnowledge, storyContextSignature, type MergedStoryKnowledge } from "./knowledge";
import type {
  StoryCastMember,
  StoryFile,
  StoryScene,
  StorySharedKnowledge,
  TimelineFile,
} from "./model";
import { filterCausalRecords } from "./timeline";

export interface StoryActorSessionMeta extends ChatSessionMeta {
  boundBlock: StreamMessage | null;
  memoryBlock: StreamMessage | null;
  lastSyncedTurnIndex: number;
  sharedKnowledgeHash: string;
  contextHash?: string;
  causalUpstreamIds?: string[];
  upstreamMemoryHash?: string;
}

export function createStorySessionMeta(sharedKnowledgeHash: string): StoryActorSessionMeta {
  return {
    ...createSessionMeta(),
    boundBlock: null,
    memoryBlock: null,
    lastSyncedTurnIndex: 0,
    sharedKnowledgeHash,
    contextHash: "",
  };
}

interface StorySystemPromptInput {
  member: StoryCastMember;
  personaCard: string;
  primaryText: string;
  shared: StorySharedKnowledge;
  scenePremise?: string;
}

/**
 * Build `history[0]` system prompt for a story AI actor.
 * Deliberately excludes real-world wall clock AND `PlayerStance`.
 */
export function buildStorySystemPrompt(opts: StorySystemPromptInput): string {
  const isZh = i18n.language === "zh-CN";
  const parts: string[] = [];

  parts.push(i18n.t("ai.instructions.roleplay", { name: opts.member.name }));

  if (opts.primaryText.trim()) {
    parts.push(`${isZh ? "## 你是谁" : "## Who you are"}\n${opts.primaryText.trim()}`);
  }

  if (opts.personaCard.trim()) {
    parts.push(`${isZh ? "## 作者给你的指令" : "## The author's direction"}\n${opts.personaCard.trim()}`);
  }

  const sharedBlocks: string[] = [];
  if (opts.shared.premise.trim()) {
    sharedBlocks.push(opts.shared.premise.trim());
  }
  if (opts.shared.notes.trim()) {
    sharedBlocks.push(opts.shared.notes.trim());
  }
  if (sharedBlocks.length) {
    parts.push(
      `${isZh ? "## 故事背景与公共信息（全员共知）" : "## Shared Story Premise (Known to All)"}\n${sharedBlocks.join("\n\n")}`,
    );
  }

  if (opts.scenePremise?.trim()) {
    parts.push(
      `${isZh ? "## 本场前提" : "## Current Scene Premise"}\n${opts.scenePremise.trim()}`,
    );
  }

  parts.push(i18n.t("ai.instructions.roleplaySyntax"));

  parts.push(
    isZh
      ? [
          "## 多角色同场规则",
          "- 这是多角色同场舞台，输入里可能包含【导演・场面】【导演・仅你可见】【导演侧提示】【场景动态】以及其他角色的台词。",
          "- **只延续你亲眼所见、亲耳听到的内容**。未入场前或私密发给别人的内容你完全不知道。",
          "- 【导演侧提示】是导演在戏外给你的节拍与焦点引导，**不是场内台词或已发生的事件**；请在严格遵守自身人设与认知边界的前提下顺势配合推进，不要在正文中直接点破、复述或回应导演。",
          "- 如需在当前场景指定下一位对话或回应对象，请在回复**最后单独一行**写 `[@角色名]`（可多位如 `[@林晚, @魏三]`）；若想停顿或交由导演/众人决定，请写 `[@停顿]`。标签只作调度协议，不要把它当成口头台词写进正文里。",
        ].join("\n")
      : [
          "## Multi-Character Scene Protocol",
          "- Inputs may contain `[Director]`, `[Private Cue]`, `[Director Cue]` (`【导演侧提示】`), `[Scene Event]`, or lines from other characters (`[Name]`).",
          "- Respond **only** to what happened while you were present and visible to you.",
          "- `[Director Cue]` / `【导演侧提示】` is an out-of-character pacing or focus cue from the director—**not** in-world speech or an observed event. Steer your response naturally in line with it while staying strictly within your persona and knowledge boundaries, and never acknowledge, quote, or address the director in character.",
          "- To address who should respond next, append a single final line `[@CharacterName]` (or `[@停顿]` / `[@pause]` to yield the floor).",
        ].join("\n"),
  );

  parts.push(i18n.t("ai.instructions.roleplayMemory"));
  return parts.join("\n\n");
}

function recordMergedBoundLayers(
  meta: StoryActorSessionMeta,
  loreIndex: LoreIndex,
  sharedBound: BoundContent,
  privateBound: BoundContent,
  carrier: StreamMessage,
): void {
  const byDir = indexByDir(loreIndex);
  const combined = [...sharedBound.resident.coreDirs, ...privateBound.resident.coreDirs];
  const coreSet = new Set(combined);
  const facetsByDir = new Map<string, string[]>();
  for (const f of [...sharedBound.resident.facets, ...privateBound.resident.facets]) {
    const list = facetsByDir.get(f.dirPath) ?? [];
    list.push(f.file);
    facetsByDir.set(f.dirPath, list);
  }
  for (const dir of new Set([...coreSet, ...facetsByDir.keys()])) {
    const entity = byDir.get(dir);
    if (!entity) continue;
    recordInjection(meta, entity, carrier, {
      core: coreSet.has(dir),
      facets: facetsByDir.get(dir) ?? [],
    });
  }
}

function storyBoundBlockContent(sharedText: string, privateText: string): string {
  const parts: string[] = [];
  if (sharedText.trim()) {
    parts.push(`【${i18n.t("roleplay.story.section.sharedBound", { defaultValue: "故事公共知识" })}】\n${sharedText.trim()}`);
  }
  const boundLabel = i18n.t("roleplay.section.bound", { defaultValue: "绑定条目" });
  const privBody = privateText.trim() || i18n.t("roleplay.section.boundNone", {
    defaultValue: "（暂时没有绑定的条目。需要资料时用 read_lore_entity 去读。）",
  });
  parts.push(`【${boundLabel}】\n${privBody}`);
  return parts.join("\n\n");
}

function storyMemoryBlockContent(body: string): string {
  const label = i18n.t("roleplay.section.memory", { defaultValue: "记忆" });
  const lead = i18n.t("roleplay.section.memoryLead", {
    defaultValue: "以下是你自己记下的、到现在仍然有效的事。它们不随对话变长而遗忘。",
  });
  return `【${label}】\n${lead}\n${body}`;
}

function storyMemoryNoneText(): string {
  return i18n.t("roleplay.section.memoryNone", { defaultValue: "（暂时没有。）" });
}

interface StorySeedResult {
  messages: StreamMessage[];
  meta: StoryActorSessionMeta;
  merged: MergedStoryKnowledge;
  sharedBound: BoundContent;
  privateBound: BoundContent;
  report: LoreActivationReport | null;
  residentPieces: ResidentPiece[];
  stalePaths: string[];
}

export async function seedStoryActorHistory(opts: {
  member: StoryCastMember;
  personaCard: string;
  primaryText: string;
  shared: StorySharedKnowledge;
  scene: StoryScene;
  timeline: TimelineFile;
  presentNames: readonly string[];
  loreIndex: LoreIndex;
  loreScope?: LoreScope;
  memory: readonly MemoryRecord[];
  replayMessages: readonly StreamMessage[];
  deltaMessages: readonly StreamMessage[];
  matchText: string;
  priorSummary?: string;
  stateGroups?: TaskExtras["stateGroups"];
  hiddenFacets?: ReadonlySet<string>;
  loreBudgetChars: number;
}): Promise<StorySeedResult> {
  const merged = mergeStoryKnowledge(opts.member, opts.shared, opts.loreIndex, opts.loreScope);
  const [sharedBound, privateBound] = await Promise.all([
    buildBoundContent(opts.loreIndex, merged.sharedResidentPaths),
    buildBoundContent(opts.loreIndex, merged.privateResidentPaths),
  ]);

  const system: StreamMessage = {
    role: "system",
    content: buildStorySystemPrompt({
      member: opts.member,
      personaCard: opts.personaCard,
      primaryText: opts.primaryText,
      shared: opts.shared,
      scenePremise: opts.scene.premise,
    }),
  };

  const messages: StreamMessage[] = [system];
  const meta = createStorySessionMeta(merged.sharedHash);

  const boundBlock: StreamMessage = {
    role: "user",
    content: storyBoundBlockContent(sharedBound.text, privateBound.text),
  };
  messages.push(boundBlock);
  meta.boundBlock = boundBlock;
  recordMergedBoundLayers(meta, opts.loreIndex, sharedBound, privateBound, boundBlock);
  const primaryEntity = opts.member.primaryDirPath
    ? [...indexByDir(opts.loreIndex).values()].find((e) => isSamePath(e.dirPath, opts.member.primaryDirPath!))
    : undefined;
  recordPrimaryCore(meta, opts.loreIndex, primaryEntity?.dirPath ?? opts.member.primaryDirPath, opts.primaryText, system);

  const causalMemory = filterCausalRecords(opts.memory, opts.scene.id, opts.timeline);
  const memoryBlock: StreamMessage = {
    role: "user",
    content: storyMemoryBlockContent(renderMemoryBlock(causalMemory) || storyMemoryNoneText()),
  };
  messages.push(memoryBlock);
  meta.memoryBlock = memoryBlock;

  // [3] Scene seed context (marked `meta.seedContext`, safely dropped by compaction).
  const coreDone = coreDoneFor(meta, opts.loreIndex);
  const { text: snippets, report } = await selectWithNarrativeState(
    opts.matchText,
    merged.resolved.effectiveIndex,
    opts.member.primaryDirPath ? [opts.member.primaryDirPath] : [],
    opts.loreBudgetChars,
    {
      coreDone,
      excludeFacets: injectedFacetsFor(meta, opts.loreIndex),
      skipFacets: opts.hiddenFacets,
      hiddenAccess: merged.resolved.hiddenAccess,
      scope: merged.resolved.effectiveScope,
    },
    opts.stateGroups,
  );

  const sceneIntro: string[] = [];
  const nodeLabel = opts.timeline.nodes.find((n) => n.id === opts.scene.timelineNodeId)?.label;
  if (nodeLabel || opts.scene.title) {
    sceneIntro.push(`当前时间线：${[nodeLabel, opts.scene.title].filter(Boolean).join(" · ")}`);
  }
  if (opts.presentNames.length) sceneIntro.push(`当前在场角色：${opts.presentNames.join("、")}`);
  if (snippets) sceneIntro.push(snippets);

  if (sceneIntro.length) {
    const seed: StreamMessage = {
      role: "user",
      content: `【${i18n.t("roleplay.section.scene", { defaultValue: "场景" })}】\n${sceneIntro.join("\n")}`,
    };
    messages.push(seed);
    meta.seedContext = seed;
    if (report) recordInjectionsFromReport(meta, report, opts.loreIndex, seed);
  }

  const summaryText = opts.priorSummary?.trim() ?? "";
  if (summaryText) {
    const summaryBlock: StreamMessage = {
      role: "user",
      content: i18n.t("ai.instructions.chatCompactBlock", { summary: summaryText }),
    };
    messages.push(summaryBlock);
    meta.summary = summaryBlock;
    meta.summaryText = summaryText;
  }

  const pushMessage = (msg: StreamMessage) => {
    let copy: StreamMessage = { ...msg };
    const prev = messages[messages.length - 1];
    if (copy.role === "assistant") {
      // Never wedge a leading `assistant` into prelude (before any turnStart) or
      // emit two adjacent `assistant` messages.
      if (!prev || prev.role === "assistant" || !meta.turnStarts.length) {
        const text = typeof copy.content === "string" ? copy.content.trim() : "";
        if (!text) return;
        copy = { role: "user", content: `【你刚才的言行】\n${text}` };
      } else {
        messages.push(copy);
        return;
      }
    }
    if (copy.role === "user") {
      if (prev && prev.role === "user" && meta.turnStarts.includes(prev)) {
        const prevText = typeof prev.content === "string" ? prev.content : "";
        const nextText = typeof copy.content === "string" ? copy.content : "";
        prev.content = prevText && nextText ? `${prevText}\n\n${nextText}` : (prevText || nextText);
        return;
      }
      noteTurnStart(meta, copy);
    }
    messages.push(copy);
  };

  for (const m of opts.replayMessages) pushMessage(m);
  for (const m of opts.deltaMessages) pushMessage(m);

  // Guarantee non-empty trailing `user` message for model invocation.
  if (messages[messages.length - 1]?.role !== "user") {
    const fallback: StreamMessage = { role: "user", content: "（轮到你作出反应。）" };
    noteTurnStart(meta, fallback);
    messages.push(fallback);
  }

  const sharedPieces = sharedBound.pieces.map((p) => ({ ...p }));
  const privatePieces = privateBound.pieces.map((p) => ({ ...p }));
  const primaryRes: ResidentPiece[] = primaryEntity && opts.primaryText.trim()
    ? [{
        kind: "primary",
        name: primaryEntity.name,
        dirPath: primaryEntity.dirPath,
        facetTitle: null,
        chars: opts.primaryText.trim().length,
        unexpanded: false,
      }]
    : [];

  return {
    messages,
    meta,
    merged,
    sharedBound,
    privateBound,
    report,
    residentPieces: [...primaryRes, ...sharedPieces, ...privatePieces],
    stalePaths: [...sharedBound.stalePaths, ...privateBound.stalePaths],
  };
}

export function refreshStoryMemoryBlock(
  meta: StoryActorSessionMeta,
  records: readonly MemoryRecord[],
  currentSceneId: string,
  timeline: TimelineFile,
): void {
  if (!meta.memoryBlock) return;
  const causal = filterCausalRecords(records, currentSceneId, timeline);
  meta.memoryBlock.content = storyMemoryBlockContent(
    renderMemoryBlock(causal) || storyMemoryNoneText(),
  );
}

export async function refreshStoryStaticContext(opts: {
  history: StreamMessage[];
  meta: StoryActorSessionMeta;
  member: StoryCastMember;
  personaCard: string;
  primaryText: string;
  shared: StorySharedKnowledge;
  scenePremise?: string;
  loreIndex: LoreIndex;
}): Promise<string[]> {
  if (opts.history[0]?.role === "system") {
    opts.history[0].content = buildStorySystemPrompt({
      member: opts.member,
      personaCard: opts.personaCard,
      primaryText: opts.primaryText,
      shared: opts.shared,
      scenePremise: opts.scenePremise,
    });
    clearCarrier(opts.meta, opts.history[0]);
    const primaryEntity = opts.member.primaryDirPath
      ? [...indexByDir(opts.loreIndex).values()].find((e) => isSamePath(e.dirPath, opts.member.primaryDirPath!))
      : undefined;
    recordPrimaryCore(opts.meta, opts.loreIndex, primaryEntity?.dirPath ?? opts.member.primaryDirPath, opts.primaryText, opts.history[0]);
  }
  const merged = mergeStoryKnowledge(opts.member, opts.shared, opts.loreIndex);
  const [sharedBound, privateBound] = await Promise.all([
    buildBoundContent(opts.loreIndex, merged.sharedResidentPaths),
    buildBoundContent(opts.loreIndex, merged.privateResidentPaths),
  ]);
  if (opts.meta.boundBlock) {
    opts.meta.boundBlock.content = storyBoundBlockContent(sharedBound.text, privateBound.text);
    clearCarrier(opts.meta, opts.meta.boundBlock);
    recordMergedBoundLayers(opts.meta, opts.loreIndex, sharedBound, privateBound, opts.meta.boundBlock);
  }
  opts.meta.sharedKnowledgeHash = merged.sharedHash;
  opts.meta.contextHash = hashText(storyContextSignature({
    member: opts.member,
    personaCard: opts.personaCard,
    primaryText: opts.primaryText,
    shared: opts.shared,
    scenePremise: opts.scenePremise,
    boundText: `${sharedBound.text}\n${privateBound.text}`,
  }));
  return [...sharedBound.stalePaths, ...privateBound.stalePaths];
}

export function storyBlockSizes(opts: {
  system: StorySystemPromptInput;
  sharedBoundText: string;
  privateBoundText: string;
  memory: readonly MemoryRecord[];
  sceneId: string;
  timeline: TimelineFile;
}): {
  systemChars: number;
  boundChars: number;
  memoryChars: number;
  systemTokens: number;
  boundTokens: number;
  memoryTokens: number;
} {
  const system = buildStorySystemPrompt(opts.system);
  const bound = storyBoundBlockContent(opts.sharedBoundText, opts.privateBoundText);
  const causal = filterCausalRecords(opts.memory, opts.sceneId, opts.timeline);
  const memory = storyMemoryBlockContent(renderMemoryBlock(causal) || storyMemoryNoneText());
  return {
    systemChars: system.length,
    boundChars: bound.length,
    memoryChars: memory.length,
    systemTokens: estimateTextTokens(system),
    boundTokens: estimateTextTokens(bound),
    memoryTokens: estimateTextTokens(memory),
  };
}

/**
 * Seed initial message history (`[0] system` + story overview) for Story Mode Narrator.
 * Lives in `story/context.ts` (covered by `currentTime.test.ts` EXEMPT list) and reuses
 * `buildSystemPrompt` with `kind: "narrator"`.
 */
export function seedStoryNarratorHistory(
  story: StoryFile,
  timeline: TimelineFile,
): StreamMessage[] {
  const isZh = i18n.language === "zh-CN";
  const nodeOrder = new Map(timeline.nodes.map((n, idx) => [n.id, idx] as const));
  const nodeMap = new Map(timeline.nodes.map((n, idx) => [n.id, `T${idx + 1} ${n.label}`] as const));
  const sceneLines = timeline.scenes
    .filter((s) => s.status !== "discarded")
    .slice()
    .sort((a, b) => (nodeOrder.get(a.timelineNodeId) ?? 0) - (nodeOrder.get(b.timelineNodeId) ?? 0))
    .map((s) => `- ${s.id}: [${nodeMap.get(s.timelineNodeId) ?? ""}] ${s.title} (${s.status})`)
    .join("\n");
  const castLines = story.cast
    .filter((c) => c.control === "agent")
    .map((c) => `- ${c.id}: ${c.name}`)
    .join("\n");

  const storyOverview = [
    isZh
      ? `## 故事工作区：${story.meta.title}`
      : `## Story Workspace: ${story.meta.title}`,
    story.meta.sharedKnowledge.premise.trim()
      ? (isZh ? `公共背景：\n${story.meta.sharedKnowledge.premise.trim()}` : `Shared Premise:\n${story.meta.sharedKnowledge.premise.trim()}`)
      : "",
    castLines
      ? (isZh
        ? `角色记忆通道（调 read_scene_memory / search_scenes 查阅主观记忆与以为之事）：\n${castLines}`
        : `Character memory channels (subjectively held beliefs via read_scene_memory):\n${castLines}`)
      : "",
    sceneLines
      ? (isZh
        ? `场景时间线通道（调 read_scene / read_scene_summary 查阅客观多角场记）：\n${sceneLines}`
        : `Timeline scenes (objective multi-actor transcripts via read_scene):\n${sceneLines}`)
      : "",
  ].filter(Boolean).join("\n\n");

  const sys = buildSystemPrompt({
    agent: {
      id: `narrator-${story.meta.id}`,
      kind: "narrator",
      name: isZh ? "故事旁白" : "Story Narrator",
      primaryDirPath: null,
      boundPaths: [],
      knowledge: { mode: "all", pool: [] },
      areaId: null,
      modelId: null,
      authorPersona: null,
      createdAt: story.meta.createdAt,
      updatedAt: story.meta.updatedAt,
      turnCount: 0,
      contextHash: null,
    },
    persona: NO_PERSONA,
    personaCard: storyOverview,
    primaryText: "",
    loreIndex: {},
  });

  return [{ role: "system", content: sys }];
}
