/**
 * Built-in Director agent for Theater Story Mode:
 * - Assembles strictly causal timeline context with a full global view of the
 *   current scene: shared lore, upstream scene summaries, current premise/goal,
 *   complete dossiers for every present cast member (full persona card, primary
 *   lore index & all facets, private bound lore, causal memories), compact
 *   offstage roster, and full current-scene transcript including private cues —
 *   NEVER future timeline nodes, parallel branches, or discarded scenes.
 * - Plans editable scene progression beat sheets via `runStructuredTask`.
 * - Streams observable literary stage/bridge/transition narration via `streamCompletion`.
 * - Drafts author-confirmed scene transition suggestions via `runStructuredTask`.
 */

import { runStructuredTask } from "../../agent/structured";
import { streamCompletion } from "../../ai";
import { pickConnOptions, type ConnOptions } from "../../ai/conn";
import type { StreamAccounting } from "../../ai/streamUsage";
import type { ToolDefinition } from "../../ai/types";
import type { DirectorContextBundle } from "./directorContext";
import { filterValidIds } from "./directorPlan";
import type { TransitionSuggestion } from "./model";

export { buildDirectorContext } from "./directorContext";
export { planSceneProgression } from "./directorPlan";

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
    "你是故事剧场里的内置导演，拥有当前场景角色完整设定作为描写参考，负责撰写直接呈现在剧本舞台上的第三人称场面描写与转场过渡。",
    modePrompt,
    "硬性限制：",
    "1. 只写舞台上可被在场人物直接观察到的环境、光影、声响、节奏与客观动向，让外貌、气质与动作细节贴合角色档案。",
    "2. 严禁替任何角色（尤其是玩家角色）说出对白、决定行动走向或揣测私密心理。",
    "3. 公开旁白中不要直接拆穿或泄露角色的私有记忆/私密设定（除非通过可观察到的表面迹象体现）。",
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
