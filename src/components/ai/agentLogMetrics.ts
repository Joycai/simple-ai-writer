import { errorPreview } from "./ChatError";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { findTask, taskLabel, taskPackLabel } from "../../lib/profile";
import { useTerms } from "../../stores/projectStore";
import type { AgentEvent } from "../../lib/agent/events";
import { type AgentLogModel } from "../../lib/agent/logModel";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import { formatToolArgsDisplay } from "../../lib/agent/logFormat";

function measuredPair(round: {
  estInputTokens: number;
  toolTokens: number;
  actualInputTokens?: number;
}): { est: number; actual: number; pct: number } | null {
  const actual = round.actualInputTokens;
  if (actual === undefined || actual <= 0) return null;
  const est = round.estInputTokens + round.toolTokens;
  if (est <= 0) return null;
  return { est, actual, pct: Math.round(((actual - est) / est) * 100) };
}

export function measuredDelta(round: Parameters<typeof measuredPair>[0]): string | null {
  const pair = measuredPair(round);
  if (!pair) return null;
  return pair.pct >= 0 ? `+${pair.pct}%` : `−${Math.abs(pair.pct)}%`;
}

export function measuredSuffix(
  t: TFunction,
  round: Parameters<typeof measuredPair>[0],
): string {
  const pair = measuredPair(round);
  if (!pair) return "";
  return " · " + t("ai.agent.log.roundMeasured", {
    defaultValue: "端点实计 {{actual}}（估 {{est}}，差 {{delta}}）",
    actual: pair.actual.toLocaleString(),
    est: pair.est.toLocaleString(),
    delta: measuredDelta(round) ?? "",
  });
}

export const ROUND_WINDOW = 5;

export function unrecoveredTruncation(
  event: Extract<AgentEvent, { kind: "output-truncated" }>,
): { key: string; defaultValue: string } {
  if (event.thinkingOnly) {
    if (event.cause === "window") {
      return { key: "ai.agent.log.truncatedThinkingWindow", defaultValue: "思考写满了上下文窗口，没有写出回答" };
    }
    if (event.cause === "output-cap") {
      return { key: "ai.agent.log.truncatedThinkingCap", defaultValue: "思考用完了单次输出上限，没有写出回答" };
    }
    return { key: "ai.agent.log.truncatedThinking", defaultValue: "还在思考就被截断了，没有写出回答" };
  }
  if (event.cause === "window") {
    return { key: "ai.agent.log.truncatedWindowFull", defaultValue: "上下文窗口满了，回答没写完" };
  }
  return { key: "ai.agent.log.outputTruncated", defaultValue: "输出被上限截断，回答未写完" };
}

type TruncationRecovery = NonNullable<Extract<AgentEvent, { kind: "output-truncated" }>["recovery"]>;

export function recoverySentence(t: TFunction, recovery: TruncationRecovery): string {
  switch (recovery.kind) {
    case "text":
      return t("ai.agent.log.truncatedContinued", {
        defaultValue: "输出被上限截断，已让它接着写（第 {{n}} 次）",
        n: recovery.attempt,
      });
    case "tool-args":
      return t("ai.agent.log.truncatedRetried", {
        defaultValue: "工具调用被上限截断并丢弃，已要求分段重写（第 {{n}} 次）",
        n: recovery.attempt,
      });
    case "thinking-off":
      return t("ai.agent.log.thinkingBudgetOff", {
        defaultValue: "思考用掉了窗口剩余空间的一半，还没开始作答 —— 已中止这一轮，关掉思考重答一次",
      });
    case "thinking-low":
      return t("ai.agent.log.thinkingBudgetLow", {
        defaultValue: "思考用掉了窗口剩余空间的一半，还没开始作答 —— 已中止这一轮，这次任务余下的请求都把思考降到最低档（这个模型关不掉思考），并要求不展开思考",
      });
    case "answer-now":
      return t("ai.agent.log.thinkingBudgetAnswerNow", {
        defaultValue: "思考用掉了窗口剩余空间的一半，还没开始作答 —— 已中止这一轮，要求直接作答重试一次",
      });
  }
}

/** Smooth 1s live clock starting immediately at `0:00` while a run is live. */
export function useRunElapsed(isRunning: boolean, startedAt: number | undefined): string {
  const fallbackStartRef = useRef<number | null>(null);
  if (isRunning && fallbackStartRef.current === null) {
    fallbackStartRef.current = startedAt ?? Date.now();
  } else if (!isRunning) {
    fallbackStartRef.current = null;
  }
  const effectiveStart = startedAt ?? fallbackStartRef.current;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const secs = effectiveStart ? Math.max(0, Math.floor((now - effectiveStart) / 1000)) : 0;
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

/** Compute live streamed output tokens without double-counting prose already included in `round-done`. */
export function useStreamedTokens(
  isRunning: boolean,
  log: readonly AgentEvent[],
  liveOutputText?: string,
): number {
  const prevRoundDoneCountRef = useRef(0);
  const proseBaselineRef = useRef(0);

  if (!isRunning) {
    prevRoundDoneCountRef.current = 0;
    proseBaselineRef.current = 0;
    return 0;
  }

  let maxRoundDoneOut = 0;
  let roundDoneCount = 0;
  let activeReasoningTk = 0;
  let activeArgsTk = 0;

  for (const e of log) {
    if (e.parentStep) continue;
    if (e.kind === "round-done" && e.runUsage) {
      roundDoneCount++;
      maxRoundDoneOut = Math.max(maxRoundDoneOut, e.runUsage.outputTokens);
    } else if (e.kind === "reasoning" && !e.done) {
      activeReasoningTk = Math.max(activeReasoningTk, estimateTextTokens(e.text));
    } else if (e.kind === "tool-args" && !e.done) {
      activeArgsTk = Math.max(activeArgsTk, Math.round(e.chars / 2));
    }
  }

  const proseTk = liveOutputText ? estimateTextTokens(liveOutputText) : 0;
  if (roundDoneCount > prevRoundDoneCountRef.current) {
    prevRoundDoneCountRef.current = roundDoneCount;
    proseBaselineRef.current = proseTk;
  } else if (proseTk < proseBaselineRef.current) {
    // If output text was cleared between rounds, re-anchor the baseline so new tokens still register.
    proseBaselineRef.current = proseTk;
  }

  return maxRoundDoneOut + activeReasoningTk + activeArgsTk + Math.max(0, proseTk - proseBaselineRef.current);
}

/**
 * Sliding-window token rate (tok/s) while actively streaming.
 * Returns `null` when idle or stalled >2s (e.g. blocked in tool execution) so the
 * UI never displays a misleading `0 tok/s`.
 */
export function useLiveTokenRate(isRunning: boolean, streamedTokens: number): number | null {
  const samplesRef = useRef<Array<{ at: number; tokens: number }>>([]);
  const [rate, setRate] = useState<number | null>(null);

  useEffect(() => {
    if (!isRunning) {
      samplesRef.current = [];
      setRate(null);
      return;
    }
    const now = Date.now();
    const samples = samplesRef.current;
    const prev = samples[samples.length - 1];
    if (!prev || streamedTokens > prev.tokens) {
      samples.push({ at: now, tokens: streamedTokens });
    }
    const cutoff = now - 2500;
    while (samples.length > 2 && samples[0].at < cutoff) {
      samples.shift();
    }
    if (samples.length >= 2) {
      const oldest = samples[0];
      const latest = samples[samples.length - 1];
      const dtSec = (latest.at - oldest.at) / 1000;
      const dTok = latest.tokens - oldest.tokens;
      if (now - latest.at > 2000) {
        setRate(null);
      } else if (dtSec >= 0.25 && dTok > 0) {
        setRate(Math.max(1, Math.round(dTok / dtSec)));
      }
    }
  }, [isRunning, streamedTokens]);

  // Clear stale speed if no tokens arrive for >2s (e.g., model blocked inside a tool)
  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => {
      const samples = samplesRef.current;
      const latest = samples[samples.length - 1];
      if (latest && Date.now() - latest.at > 2000) {
        setRate(null);
      }
    }, 600);
    return () => window.clearInterval(id);
  }, [isRunning]);

  return rate;
}

export function formatLogTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ─── ① Header ─────────────────────────────────────────────────────────────────

export function useHeadline(model: AgentLogModel): string {
  const { t, i18n } = useTranslation();
  const terms = useTerms();
  const isZh = i18n.language.startsWith("zh");
  const { current, summary, start } = model;

  if (summary.state === "error") {
    const preview = summary.errorMessage ? errorPreview(summary.errorMessage) : "";
    return preview || t("ai.agent.log.headError", { defaultValue: "运行出错" });
  }
  if (summary.truncated) {
    return t("ai.agent.log.headTruncated", { defaultValue: "输出被上限截断" });
  }
  if (summary.state === "idle") {
    return start
      ? t("ai.agent.log.start", {
          task: (() => {
            const def = findTask(start.task);
            if (!def) return start.task;
            const pack = taskPackLabel(def, isZh);
            return pack ? `${taskLabel(def, isZh, t)} · ${pack}` : taskLabel(def, isZh, t);
          })(),
          model: start.modelName,
        })
      : t("ai.agent.log.title");
  }
  if (summary.state === "done") {
    if (summary.toolCount === 0) {
      return t("ai.agent.log.headDoneSimple", { defaultValue: "完成" });
    }
    return summary.rounds === 0
      ? t("ai.agent.log.headDoneSimple", { defaultValue: "完成" })
      : t("ai.agent.log.headDone", {
          defaultValue: "完成 · {{rounds}} 轮 · {{tools}} 次工具",
          rounds: summary.rounds,
          tools: summary.toolCount,
        });
  }

  if (!current) return t("ai.agent.log.thinking", { defaultValue: "思考中…" });
  switch (current.kind) {
    case "tool-step": {
      const name = t(`ai.agent.tool.${current.step.name}`, {
        defaultValue: current.step.name,
        doc: terms.doc,
        entry: terms.entry,
      });
      const args = formatToolArgsDisplay(current.step.argumentSummary, isZh);
      const progress = current.step.status === "running" ? current.step.progress?.label : undefined;
      if (progress) return `${name} · ${progress}`;
      return args ? `${name} · ${args}` : name;
    }
    case "reasoning":
      return current.done
        ? t("ai.agent.log.reasoning", { defaultValue: "思考过程" })
        : t("ai.agent.log.reasoningLive", { defaultValue: "思考中…" });
    case "tool-args":
      return t(current.done ? "ai.agent.log.toolArgsDone" : "ai.agent.log.toolArgs", {
        defaultValue: current.done ? "调用参数 {{tool}} · {{chars}} 字" : "正在写 {{tool}} · {{chars}} 字",
        tool: t(`ai.agent.tool.${current.name}`, {
          defaultValue: current.name,
          doc: terms.doc,
          entry: terms.entry,
        }),
        chars: current.chars.toLocaleString(),
      });
    case "context-seeded":
      return t("ai.agent.log.seededContext", { defaultValue: "读取上下文" });
    case "tools-loaded":
      return t("ai.agent.log.toolsLoaded", {
        defaultValue: "已装载 {{count}} 个{{group}}工具",
        count: current.names.length,
        group: t(`ai.agent.log.toolGroup.${current.group}`, { defaultValue: "" }),
      });
    case "context-trimmed":
      return t("ai.agent.log.trimmed", { count: current.count });
    case "context-compacted":
      return current.mode === "state"
        ? t("ai.agent.log.stateUpdated", { defaultValue: "已把前 {{n}} 轮对话折进执行状态", n: current.foldedTurns })
        : t("ai.agent.log.compacted", { defaultValue: "已归纳前 {{n}} 轮对话", n: current.foldedTurns });
    case "turn-resumed":
      return t(current.final ? "ai.agent.log.turnResumedFinal" : "ai.agent.log.turnResumed", {
        leg: current.leg,
      });
    case "output-truncated": {
      if (current.recovery) return recoverySentence(t, current.recovery);
      const sentence = unrecoveredTruncation(current);
      return t(sentence.key, { defaultValue: sentence.defaultValue });
    }
    case "handoff":
      return t("ai.agent.log.handoffRunning", { defaultValue: "写手正在成文" });
    case "handoff-done":
      return t("ai.agent.log.handoffDone", { defaultValue: "写手已成文" });
    default:
      return t("ai.agent.log.thinking", { defaultValue: "思考中…" });
  }
}
