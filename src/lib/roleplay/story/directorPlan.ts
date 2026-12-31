import { runStructuredTask } from "../../agent/structured";
import { pickConnOptions, type ConnOptions } from "../../ai/conn";
import type { StreamAccounting } from "../../ai/streamUsage";
import type { ToolDefinition } from "../../ai/types";
import type { DirectorContextBundle } from "./directorContext";
import {
  clampAutoTurnLimit,
  generatePlanId,
  MAX_DIRECTOR_BEATS,
  type DirectorBeat,
  type DirectorBeatKind,
  type StoryDirectorPlan,
} from "./model";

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
                description: "Director/author-facing guidance (not shown directly to characters).",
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
                description: "For interact beats: a short, non-spoilery out-of-character cue injected to participating AI characters (pacing/focus). Must NEVER reveal hidden facets, private memories, or secrets unknown to all present characters. Omit for non-interact beats.",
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

export function filterValidIds(ids: unknown, validSet: ReadonlySet<string>): string[] | undefined {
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
    "你是故事剧场中的内置导演（Director），拥有当前场景的全局视野（掌握在场角色完整档案、设定、截至本场的记忆以及场内全部场记），负责统筹单场戏剧的场面描写、角色调度、对手戏节拍与转场衔接。",
    "硬性准则：",
    "1. 只依据提供的因果前置与当前场景全局档案来规划，尊重各角色自身的信息边界，且不得杜撰未发生的未来剧情或替任何角色代写台词。`detail` 仅供作者与导演的全局视角阅读，不会直接发给角色；凡是 `interact` 步骤，请另外填写简短、无剧透的 `directorCue` 作为发给在场 AI 角色的戏外节拍与焦点引导（严禁在 `directorCue` 中泄露任何隐藏分面、私有记忆或角色本人不知晓的秘密）；非 `interact` 步骤不要填写 `directorCue`。",
    "2. 只能使用花名册里真实存在的 cast id（如 sc-xxx）填写 targetCastIds / enterCastIds / leaveCastIds；如果没有合适对象就省略或留空数组。",
    "3. 每个步骤必须是 4 种类型之一：narration（旁白/场面描写/上下文填补）、cast-change（角色入场或离场）、interact（角色互动回合）、transition（收束本场并衔接下场）。",
    "4. 如果作者写了推进思路，必须严格忠实拆解为可执行步骤，不要擅自推翻或篡改作者给出的走势；如果作者未写思路，则顺应当前张力与人物动机提出自然紧凑的推进方案（2～5 步）。",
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
      .map((b, i) => `${i + 1}. [${b.kind}] ${b.title}：${b.detail}${b.directorCue ? `（角色提示：${b.directorCue}）` : ""}`)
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

  return parseProgressionPlan(raw, opts.context, idea, opts.now);
}

function parseProgressionPlan(
  raw: string,
  context: DirectorContextBundle,
  idea: string,
  now?: number,
): StoryDirectorPlan {
  const parsedRaw = JSON.parse(raw) as unknown;
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error("导演未能生成有效的推进步骤，请补充提示后重试。");
  }
  const parsed = parsedRaw as {
    approach?: unknown;
    beats?: unknown[];
  };
  const validCastSet = new Set(context.allCast.map((c) => c.id));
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
      ...(kind === "interact" && directorCue ? { directorCue } : {}),
    });
  }

  if (!beats.length) {
    throw new Error("导演未能生成有效的推进步骤，请补充提示后重试。");
  }

  const nowMs = now ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const approach = typeof parsed.approach === "string" && parsed.approach.trim()
    ? parsed.approach.trim()
    : idea || beats.map((b) => b.title).join(" → ");

  return {
    id: generatePlanId(nowMs, Math.random()),
    sceneId: context.sceneId,
    authorIdea: idea,
    approach,
    status: "draft",
    beats,
    createdAt: nowSec,
    updatedAt: nowSec,
  };
}
