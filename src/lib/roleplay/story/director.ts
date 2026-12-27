/**
 * Built-in Director agent for Theater Story Mode:
 * - Assembles strictly causal, spoiler-free scene context (shared knowledge,
 *   upstream scene summaries, current premise/goal, cast public roster, and
 *   public transcript tail — NEVER private actor memories or hidden facets).
 * - Plans editable scene progression beat sheets via `runStructuredTask`.
 * - Streams observable literary stage/bridge/transition narration via `streamCompletion`.
 * - Drafts author-confirmed scene transition suggestions via `runStructuredTask`.
 */

import { runStructuredTask } from "../../agent/structured";
import { streamCompletion } from "../../ai";
import { pickConnOptions, type ConnOptions } from "../../ai/conn";
import type { StreamAccounting } from "../../ai/streamUsage";
import type { ToolDefinition } from "../../ai/types";
import { fileExists, readFile } from "../../fs/fileio";
import {
  clampAutoTurnLimit,
  generatePlanId,
  MAX_DIRECTOR_BEATS,
  type DirectorBeat,
  type DirectorBeatKind,
  type StoryCastMember,
  type StoryDirectorPlan,
  type StoryFile,
  type StoryScene,
  type StoryTurn,
  type TimelineFile,
  type TransitionSuggestion,
} from "./model";
import { sceneSummaryPath } from "./store";
import { causalUpstreamSceneIds, sceneOrderMap } from "./timeline";
import { currentPresentCastIds } from "./transcript";

interface DirectorContextInput {
  projectPath: string;
  story: StoryFile;
  timeline: TimelineFile;
  scene: StoryScene;
  turns: readonly StoryTurn[];
}

interface DirectorContextBundle {
  sceneId: string;
  sceneTitle: string;
  scenePremise: string;
  sceneGoal: string;
  summaryText: string;
  presentCast: StoryCastMember[];
  offstageCast: StoryCastMember[];
  allCast: StoryCastMember[];
}

const UPSTREAM_CAP_CHARS = 4000;
const TRANSCRIPT_CAP_CHARS = 6000;

function singleLineGist(text: string, maxChars = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`;
}

function formatCastRosterLine(member: StoryCastMember): string {
  const roleTag = member.control === "player" ? "玩家角色" : "AI角色";
  const gist = singleLineGist(member.personaInstruction);
  return gist
    ? `- ${member.id} | ${member.name} (${roleTag}) — ${gist}`
    : `- ${member.id} | ${member.name} (${roleTag})`;
}

/**
 * Build a strictly causal, anti-spoiler context snapshot for the Director.
 * Deliberately excludes private `memory.md`, hidden lore facets, private whispers,
 * parallel branches on the same node, future nodes, and discarded scenes.
 */
export async function buildDirectorContext(
  input: DirectorContextInput,
): Promise<DirectorContextBundle> {
  const { projectPath, story, timeline, scene, turns } = input;
  const sections: string[] = [];

  sections.push(`【故事】${story.meta.title}`);

  const sharedPremise = story.meta.sharedKnowledge.premise.trim();
  const sharedNotes = story.meta.sharedKnowledge.notes.trim();
  if (sharedPremise || sharedNotes) {
    const sharedParts: string[] = [];
    if (sharedPremise) sharedParts.push(`背景前提：${sharedPremise}`);
    if (sharedNotes) sharedParts.push(`公开准则：${sharedNotes}`);
    sections.push(`【公共背景（全员可见）】\n${sharedParts.join("\n")}`);
  }

  // Strictly upstream non-discarded scene summaries, most recent prioritized within cap.
  const upstreamIds = causalUpstreamSceneIds(scene.id, timeline);
  if (upstreamIds.length) {
    const { sceneOrder } = sceneOrderMap(timeline);
    const sceneById = new Map(timeline.scenes.map((s) => [s.id, s] as const));
    const orderedUpstream = [...upstreamIds].sort(
      (a, b) => (sceneOrder.get(a) ?? 0) - (sceneOrder.get(b) ?? 0),
    );
    const upstreamChunks: string[] = [];
    let used = 0;
    for (let i = orderedUpstream.length - 1; i >= 0; i--) {
      const sid = orderedUpstream[i];
      const sObj = sceneById.get(sid);
      const sPath = sceneSummaryPath(projectPath, story.meta.id, sid);
      if (!(await fileExists(sPath))) continue;
      let text = "";
      try {
        text = (await readFile(sPath)).trim();
      } catch {
        continue;
      }
      if (!text) continue;
      const entry = `[${sObj?.title ?? sid}]\n${text}`;
      if (used + entry.length > UPSTREAM_CAP_CHARS && upstreamChunks.length > 0) break;
      const clipped = entry.length > UPSTREAM_CAP_CHARS ? entry.slice(0, UPSTREAM_CAP_CHARS) : entry;
      upstreamChunks.unshift(clipped);
      used += clipped.length;
    }
    if (upstreamChunks.length) {
      sections.push(`【前置已发生场景摘要】\n${upstreamChunks.join("\n\n")}`);
    }
  }

  const node = timeline.nodes.find((n) => n.id === scene.timelineNodeId);
  const currentHeader = [
    node ? `时间节点：${node.label}` : "",
    `当前场景：${scene.title}`,
    scene.premise.trim() ? `本场前提：${scene.premise.trim()}` : "",
    scene.goal.trim() ? `当前目标/推进意图：${scene.goal.trim()}` : "",
  ].filter(Boolean);
  sections.push(`【当前场景状态】\n${currentHeader.join("\n")}`);

  const presentIds = new Set(currentPresentCastIds(scene.castIds, turns));
  const presentCast = story.cast.filter((c) => presentIds.has(c.id));
  const offstageCast = story.cast.filter((c) => !presentIds.has(c.id));

  sections.push(
    `【在场角色】\n${presentCast.length ? presentCast.map(formatCastRosterLine).join("\n") : "（暂无角色在场）"}`,
  );
  if (offstageCast.length) {
    sections.push(`【场外待命角色】\n${offstageCast.map(formatCastRosterLine).join("\n")}`);
  }

  const publicTurns = turns.filter((t) => t.visibility === "public");
  if (publicTurns.length) {
    const formattedTurns: string[] = [];
    let used = 0;
    for (let i = publicTurns.length - 1; i >= 0; i--) {
      const t = publicTurns[i];
      const speaker =
        t.kind === "director"
          ? "导演"
          : t.kind === "system"
            ? "系统"
            : t.actorName || "角色";
      const line = `[#${t.index}] ${speaker}：${t.text}`;
      if (used + line.length > TRANSCRIPT_CAP_CHARS && formattedTurns.length > 0) break;
      formattedTurns.unshift(line);
      used += line.length + 1;
    }
    sections.push(`【当前场景公开场记】\n${formattedTurns.join("\n")}`);
  } else {
    sections.push("【当前场景公开场记】\n（尚未开演，暂无台词）");
  }

  return {
    sceneId: scene.id,
    sceneTitle: scene.title,
    scenePremise: scene.premise,
    sceneGoal: scene.goal,
    summaryText: sections.join("\n\n"),
    presentCast,
    offstageCast,
    allCast: [...story.cast],
  };
}

const PROPOSE_PROGRESSION_PLAN_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "propose_progression_plan",
    description: "Propose a structured step-by-step beat schedule to advance the current story scene.",
    parameters: {
      type: "object",
      properties: {
        approach: {
          type: "string",
          description: "Brief 1-3 sentence progression rationale summarizing how this plan advances the scene.",
        },
        beats: {
          type: "array",
          description: "Ordered list of 2 to 6 executable scene beats.",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["narration", "cast-change", "interact", "transition"],
                description:
                  "narration: stage/environment/bridge prose; cast-change: bring actors in or out; interact: multi-turn character exchange; transition: wrap up and bridge toward next scene.",
              },
              title: { type: "string", description: "Short beat title (4-14 chars)." },
              detail: {
                type: "string",
                description: "Concrete guidance for narration, entrance motivation, interaction focus, or transition.",
              },
              targetCastIds: {
                type: "array",
                items: { type: "string" },
                description: "Optional cast IDs (from the roster) to address/focus on in an interact beat.",
              },
              enterCastIds: {
                type: "array",
                items: { type: "string" },
                description: "Cast IDs to bring into the scene in a cast-change beat.",
              },
              leaveCastIds: {
                type: "array",
                items: { type: "string" },
                description: "Cast IDs to step out of the scene in a cast-change beat.",
              },
              maxTurns: {
                type: "number",
                description: "Max dialogue turns for an interact beat (1..10, typically 2-4).",
              },
              directorCue: {
                type: "string",
                description: "Optional short non-spoilery cue injected when starting an interact beat.",
              },
            },
            required: ["kind", "title", "detail"],
          },
        },
      },
      required: ["approach", "beats"],
    },
  },
};

const VALID_BEAT_KINDS = new Set<DirectorBeatKind>(["narration", "cast-change", "interact", "transition"]);

function filterValidIds(ids: unknown, validSet: ReadonlySet<string>): string[] | undefined {
  if (!Array.isArray(ids)) return undefined;
  const cleaned = [...new Set(ids.filter((id): id is string => typeof id === "string" && validSet.has(id)))];
  return cleaned.length ? cleaned : undefined;
}

export async function planSceneProgression(opts: {
  conn: ConnOptions;
  accounting?: StreamAccounting;
  context: DirectorContextBundle;
  authorIdea: string;
  directorInstruction?: string;
  revisionFeedback?: string;
  existingPlan?: StoryDirectorPlan | null;
  signal?: AbortSignal;
  now?: number;
}): Promise<StoryDirectorPlan> {
  const idea = opts.authorIdea.trim();
  const feedback = opts.revisionFeedback?.trim() ?? "";
  const extraDirection = opts.directorInstruction?.trim() ?? "";

  const systemParts = [
    "你是故事剧场中的内置导演（Director），负责统筹单场戏剧的场面描写、角色调度、对手戏节拍与转场衔接。",
    "硬性准则：",
    "1. 只依据提供的公共背景、前置场景摘要与当前公开场记来规划，不得杜撰未发生的未来剧情或替任何角色代写台词。",
    "2. 只能使用花名册里真实存在的 cast id（如 sc-xxx）填写 targetCastIds / enterCastIds / leaveCastIds；如果没有合适对象就省略或留空数组。",
    "3. 每个步骤必须是 4 种类型之一：narration（旁白/场面描写/上下文填补）、cast-change（角色入场或离场）、interact（角色互动回合）、transition（收束本场并衔接下场）。",
    "4. 如果作者写了推进思路，必须严格忠实拆解为可执行步骤，不要擅自推翻或篡改作者给出的走势；如果作者未写思路，则顺应当前张力提出自然紧凑的推进方案（2～5 步）。",
  ];
  if (extraDirection) {
    systemParts.push(`导演附加风格与调度偏好：\n${extraDirection}`);
  }

  const userParts = [opts.context.summaryText];
  if (idea) {
    userParts.push(`【作者推进思路（请严格按此拆解规划）】\n${idea}`);
  } else {
    userParts.push("【作者推进思路】\n（作者未指定具体方向，请根据当前场记与张力自主规划 2～5 步推进方案）");
  }
  if (opts.existingPlan && feedback) {
    const prevSteps = opts.existingPlan.beats
      .map((b, i) => `${i + 1}. [${b.kind}] ${b.title}：${b.detail}`)
      .join("\n");
    userParts.push(`【上一版草案】\n思路：${opts.existingPlan.approach}\n步骤：\n${prevSteps}`);
    userParts.push(`【作者修改意见（请据此修订）】\n${feedback}`);
  }

  const raw = await runStructuredTask({
    ...pickConnOptions(opts.conn),
    systemPrompt: systemParts.join("\n\n"),
    toolInstruction: "Call propose_progression_plan once with approach and 2-6 concrete beats.",
    jsonInstruction:
      'Respond with ONLY JSON matching {"approach": string, "beats": [{"kind": "narration"|"cast-change"|"interact"|"transition", "title": string, "detail": string, "targetCastIds"?: string[], "enterCastIds"?: string[], "leaveCastIds"?: string[], "maxTurns"?: number, "directorCue"?: string}]}.',
    outputTool: PROPOSE_PROGRESSION_PLAN_TOOL,
    userContent: userParts.join("\n\n"),
    ...(opts.accounting ? { accounting: opts.accounting } : {}),
    signal: opts.signal,
  });

  const parsedRaw = JSON.parse(raw) as unknown;
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error("导演未能生成有效的推进步骤，请补充提示后重试。");
  }
  const parsed = parsedRaw as {
    approach?: unknown;
    beats?: unknown[];
  };
  const validCastSet = new Set(opts.context.allCast.map((c) => c.id));
  const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
  const beats: DirectorBeat[] = [];

  for (let i = 0; i < rawBeats.length && beats.length < MAX_DIRECTOR_BEATS; i++) {
    const item = rawBeats[i];
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const kind = VALID_BEAT_KINDS.has(r.kind as DirectorBeatKind)
      ? (r.kind as DirectorBeatKind)
      : "narration";
    const title = typeof r.title === "string" ? r.title.trim() : "";
    const detail = typeof r.detail === "string" ? r.detail.trim() : "";
    if (!title && !detail) continue;

    const targetCastIds = filterValidIds(r.targetCastIds, validCastSet);
    const enterCastIds = filterValidIds(r.enterCastIds, validCastSet);
    const leaveCastIds = filterValidIds(r.leaveCastIds, validCastSet);
    const maxTurns = kind === "interact"
      ? clampAutoTurnLimit(typeof r.maxTurns === "number" ? r.maxTurns : 2)
      : undefined;
    const directorCue = typeof r.directorCue === "string" && r.directorCue.trim()
      ? r.directorCue.trim()
      : undefined;

    beats.push({
      id: `b${beats.length + 1}`,
      kind,
      title: title || detail.slice(0, 18),
      detail,
      status: "pending",
      ...(kind === "interact" && targetCastIds ? { targetCastIds } : {}),
      ...(kind === "cast-change" && enterCastIds ? { enterCastIds } : {}),
      ...(kind === "cast-change" && leaveCastIds ? { leaveCastIds } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(directorCue ? { directorCue } : {}),
    });
  }

  if (!beats.length) {
    throw new Error("导演未能生成有效的推进步骤，请补充提示后重试。");
  }

  const nowMs = opts.now ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const approach = typeof parsed.approach === "string" && parsed.approach.trim()
    ? parsed.approach.trim()
    : idea || beats.map((b) => b.title).join(" → ");

  return {
    id: generatePlanId(nowMs, Math.random()),
    sceneId: opts.context.sceneId,
    authorIdea: idea,
    approach,
    status: "draft",
    beats,
    createdAt: nowSec,
    updatedAt: nowSec,
  };
}

export async function streamDirectorNarration(opts: {
  conn: ConnOptions;
  accounting?: StreamAccounting;
  context: DirectorContextBundle;
  mode: "narration" | "entrance" | "transition";
  beatTitle?: string;
  beatDetail?: string;
  hint?: string;
  directorInstruction?: string;
  signal?: AbortSignal;
  onText?: (accumulated: string) => void;
}): Promise<string> {
  const modePrompt =
    opts.mode === "transition"
      ? "当前任务是撰写【转场衔接 / 收束描写】：自然收拢本场氛围或时间推移，为下一场做好时空与情绪桥梁。"
      : opts.mode === "entrance"
        ? "当前任务是撰写【角色动向与场内衔接描写】：用简练的画面感交代角色进退场后的场内变化。"
        : "当前任务是撰写【场面描写 / 上下文填补】：补充环境细节、时间流逝、气氛变化或客观事件，自然衔接当前戏份。";

  const systemParts = [
    "你是故事剧场里的内置导演，负责撰写直接呈现在剧本舞台上的第三人称场面描写与转场过渡。",
    modePrompt,
    "硬性限制：",
    "1. 只写舞台上可被在场人物直接观察到的环境、光影、声响、节奏与客观动向。",
    "2. 严禁替任何角色（尤其是玩家角色）说出对白、决定行动走向或揣测私密心理。",
    "3. 不要泄露未公开的角色秘密或下游剧情。",
    "4. 直接输出紧凑克制的文学性正文（通常 1～3 段），不要加标题、编号、括号注脚或任何解释。",
  ];
  if (opts.directorInstruction?.trim()) {
    systemParts.push(`导演叙事偏好：\n${opts.directorInstruction.trim()}`);
  }

  const userParts = [opts.context.summaryText];
  if (opts.beatTitle || opts.beatDetail) {
    userParts.push(`【本步执行要求】\n${[opts.beatTitle, opts.beatDetail].filter(Boolean).join("：")}`);
  }
  if (opts.hint?.trim()) {
    userParts.push(`【补充指示】\n${opts.hint.trim()}`);
  }

  let accumulated = "";
  await streamCompletion({
    ...pickConnOptions(opts.conn),
    serverTools: undefined,
    messages: [
      { role: "system", content: systemParts.join("\n\n") },
      { role: "user", content: userParts.join("\n\n") },
    ],
    ...(opts.accounting ? { accounting: opts.accounting } : {}),
    signal: opts.signal,
    onChunk: (chunk) => {
      if ("text" in chunk) {
        accumulated += chunk.text;
        opts.onText?.(accumulated);
      }
    },
  });

  return accumulated.trim();
}

const DRAFT_TRANSITION_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "draft_transition_suggestion",
    description: "Draft metadata for transitioning into the next story scene after a transition beat.",
    parameters: {
      type: "object",
      properties: {
        nextSceneTitle: { type: "string", description: "Concise title for the next scene." },
        nextScenePremise: {
          type: "string",
          description: "Opening premise (time, place, immediate situation) carrying over from this scene.",
        },
        suggestedCastIds: {
          type: "array",
          items: { type: "string" },
          description: "Cast IDs expected to start in the next scene.",
        },
        suggestSettleCurrent: {
          type: "boolean",
          description: "True if current scene had meaningful events that should be settled into cast memory first.",
        },
      },
      required: ["nextSceneTitle", "nextScenePremise"],
    },
  },
};

export async function draftTransitionSuggestion(opts: {
  conn: ConnOptions;
  accounting?: StreamAccounting;
  context: DirectorContextBundle;
  nextNodeLabel?: string | null;
  hint?: string;
  directorInstruction?: string;
  signal?: AbortSignal;
}): Promise<TransitionSuggestion> {
  const systemParts = [
    "你是故事剧场里的内置导演。当前场景即将转入下一场，请起草下一场的基础开场信息，供作者确认后再创建/切换场景。",
    "仅使用花名册中真实存在的 cast id。",
  ];
  if (opts.directorInstruction?.trim()) {
    systemParts.push(`导演风格偏好：\n${opts.directorInstruction.trim()}`);
  }

  const userParts = [opts.context.summaryText];
  if (opts.nextNodeLabel?.trim()) {
    userParts.push(`【目标时间线节点】\n${opts.nextNodeLabel.trim()}`);
  }
  if (opts.hint?.trim()) {
    userParts.push(`【转场提示】\n${opts.hint.trim()}`);
  }

  const raw = await runStructuredTask({
    ...pickConnOptions(opts.conn),
    systemPrompt: systemParts.join("\n\n"),
    toolInstruction: "Call draft_transition_suggestion once with next scene title, premise, and suggested cast ids.",
    jsonInstruction:
      'Respond with ONLY JSON: {"nextSceneTitle": string, "nextScenePremise": string, "suggestedCastIds": string[], "suggestSettleCurrent": boolean}.',
    outputTool: DRAFT_TRANSITION_TOOL,
    userContent: userParts.join("\n\n"),
    ...(opts.accounting ? { accounting: opts.accounting } : {}),
    signal: opts.signal,
  });

  const parsedRaw = JSON.parse(raw) as unknown;
  const parsed =
    parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
      ? (parsedRaw as Record<string, unknown>)
      : {};
  const validCast = new Set(opts.context.allCast.map((c) => c.id));
  const pickedIds = filterValidIds(parsed.suggestedCastIds, validCast)
    ?? opts.context.presentCast.map((c) => c.id);

  const nextSceneTitle = typeof parsed.nextSceneTitle === "string" && parsed.nextSceneTitle.trim()
    ? parsed.nextSceneTitle.trim()
    : (opts.nextNodeLabel?.trim() || "下一场");
  const nextScenePremise = typeof parsed.nextScenePremise === "string"
    ? parsed.nextScenePremise.trim()
    : "";
  const suggestSettleCurrent = typeof parsed.suggestSettleCurrent === "boolean"
    ? parsed.suggestSettleCurrent
    : opts.context.summaryText.includes("[#");

  return {
    nextSceneTitle,
    nextScenePremise,
    suggestedCastIds: pickedIds,
    suggestSettleCurrent,
  };
}
