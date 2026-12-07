import { SemanticReport } from "./SemanticReport";
import { FacetImageTrace } from "./FacetImageTrace";
import { errorPreview } from "./ChatError";
/**
 * Unified execution trace card — shared by AgentChat, AiPanel, ConsistencyCheck,
 * RoleplayChat, and the lore AI modals.
 *
 * Design principles:
 *   - Settled collapsed state: a calm, borderless 1-line ledger row with status,
 *     concise run counts, model, elapsed time, and token total.
 *   - Live running state: framed stream card with GPU shimmer hairline, live
 *     tok/s readout (or waiting / tool-progress state), active round + clock,
 *     masked 4-line streaming reasoning (no top slicing), and in-place tool-args
 *     -> tool-step upgrade.
 *   - Expanded state: single-layer animated collapse (grid-template-rows 0fr->1fr),
 *     bill header, flattened single-round steps (accordion for multi-round),
 *     subagents/segments, and inline error retry actions.
 *   - File-change receipts: live plan ledger while running, collapsed to a 1-line
 *     receipt bar under the finished card with inline diff + undo.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { findTask, taskLabel, taskPackLabel } from "../../lib/profile";
import { useTerms } from "../../stores/projectStore";
import { ChevronRight, Bot, Eye, FileText, Globe, RotateCw, ScrollText } from "lucide-react";
import type { AgentEvent, ToolStep } from "../../lib/agent/events";
import { buildPlanLedgers, summarizeTurnWrites } from "../../lib/agent/planLedger";
import { PlanLedgerBand, type UndoHandler } from "./PlanLedger";
import { TurnWritesBand } from "./TurnWrites";
import {
  buildLogModel,
  roundRows,
  type AgentLogModel,
  type RoundGroup,
  type SubAgentRun,
} from "../../lib/agent/logModel";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import { baseName } from "../../lib/paths";
import {
  TOOL_ARGS_DETAIL_CHARS,
  TOOL_RESULT_DETAIL_CHARS,
  detailTruncated,
  formatDurationShort,
  formatStepSummary,
  formatTokenCount,
  formatToolArgsDetail,
  formatToolArgsDisplay,
} from "../../lib/agent/logFormat";
import styles from "./AgentLog.module.css";

type MarkerState = "pending" | "running" | "done" | "error" | "warning";

const MARKER_CLASS: Record<MarkerState, string> = {
  pending: styles.markerPending,
  running: styles.markerSpinner,
  done: styles.markerDone,
  error: styles.markerError,
  warning: styles.markerWarning,
};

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

function measuredDelta(round: Parameters<typeof measuredPair>[0]): string | null {
  const pair = measuredPair(round);
  if (!pair) return null;
  return pair.pct >= 0 ? `+${pair.pct}%` : `−${Math.abs(pair.pct)}%`;
}

function measuredSuffix(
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

const ROUND_WINDOW = 5;

function unrecoveredTruncation(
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

function recoverySentence(t: TFunction, recovery: TruncationRecovery): string {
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
function useRunElapsed(isRunning: boolean, startedAt: number | undefined): string {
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
function useStreamedTokens(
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
function useLiveTokenRate(isRunning: boolean, streamedTokens: number): number | null {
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

function formatLogTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function Marker({ state }: { state: MarkerState }) {
  if (state === "running") return <span className={styles.markerSpinner} aria-hidden="true" />;
  return <span className={`${styles.marker} ${MARKER_CLASS[state]}`} aria-hidden="true" />;
}

interface Row {
  event: AgentEvent;
  round?: {
    round: number;
    maxRounds: number;
    estInputTokens: number;
    toolTokens: number;
    actualInputTokens?: number;
    at: number;
  };
}

function baseRowKey(event: AgentEvent): string {
  switch (event.kind) {
    case "tool-step":
      return `step:${event.step.toolCallId}:${event.step.name}`;
    case "tool-args":
      return `args:${event.round}`;
    case "reasoning":
      return `reasoning:${event.round}`;
    case "round-start":
      return `round-start:${event.round}`;
    case "round-done":
      return `round-done:${event.round}`;
    case "model-group-attempt":
      return `attempt:${event.round ?? 0}:${event.attempt.position}:${event.attempt.modelId}:${event.attempt.state}`;
    default:
      return `${event.kind}:${"at" in event ? event.at : 0}`;
  }
}

function assignRowKeys(rows: readonly Row[]): Array<{ row: Row; key: string }> {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const base = baseRowKey(row.event);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { row, key: count === 0 ? base : `${base}#${count}` };
  });
}

function toRows(log: AgentEvent[], filterTopLevel = true, isRunning = false): Row[] {
  const targetLog = filterTopLevel ? log.filter((e) => !e.parentStep) : log;
  const measured = new Map<number, number>();
  for (const event of targetLog) {
    if (event.kind === "round-done" && !event.incomparable) {
      measured.set(event.round, event.actualInputTokens);
    }
  }
  const rows: Row[] = [];
  let pending: Row["round"];
  for (const event of targetLog) {
    if (event.kind === "round-start") {
      pending = {
        round: event.round,
        maxRounds: event.maxRounds,
        estInputTokens: event.estInputTokens,
        toolTokens: event.toolTokens ?? 0,
        actualInputTokens: measured.get(event.round),
        at: event.at,
      };
      continue;
    }
    if (event.kind === "round-done") {
      if (event.wireRewrites?.length) rows.push({ event });
      continue;
    }
    // Suppress finished `tool-args` drafting rows once the actual tool call takes over.
    if (event.kind === "tool-args" && (event.done || !isRunning)) {
      continue;
    }
    rows.push({ event, round: pending });
    pending = undefined;
  }
  if (pending && isRunning) {
    rows.push({ event: { kind: "round-start", ...pending }, round: pending });
  }
  return rows;
}

function DetailBlock({ label, body, cap, truncated }: {
  label: string;
  body: string;
  cap?: number;
  truncated?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div>
      <div className={styles.detailLabel}>
        {label}
        {detailTruncated(truncated, body, cap) && (
          <span className={styles.detailClipped}>
            {t("ai.agent.log.detailClipped", { defaultValue: "已截断" })}
          </span>
        )}
      </div>
      <pre className={styles.detailBody}>{body}</pre>
    </div>
  );
}

function ExpandableRow({ className = "", header, detail }: {
  className?: string;
  header: ReactNode;
  detail: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li className={styles.rowGroup}>
      <button
        type="button"
        className={`${styles.row} ${styles.rowExpandable} ${className}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {header}
        <span className={`${styles.rowChevron} ${open ? styles.rowChevronOpen : ""}`} aria-hidden="true">
          <ChevronRight size={11} />
        </span>
      </button>
      {open && <div className={styles.detail}>{detail}</div>}
    </li>
  );
}

function ReasoningRow({
  event,
  isRunning,
}: {
  event: Extract<AgentEvent, { kind: "reasoning" }>;
  isRunning: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const live = isRunning && !event.done;
  const trimmed = event.text.trim();
  const tokens = estimateTextTokens(event.text);

  // Silence micro placeholder reasoning like `...` (1 tk) on finished turns.
  if (!live && (trimmed.length <= 3 || tokens <= 2)) {
    return null;
  }

  return (
    <li className={styles.rowGroup}>
      <button
        type="button"
        className={`${styles.row} ${styles.rowExpandable}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={live || open}
      >
        <Marker state={live ? "running" : "done"} />
        <span className={styles.rowName}>
          {live
            ? t("ai.agent.log.reasoningLive", { defaultValue: "思考中…" })
            : t("ai.agent.log.reasoning", { defaultValue: "思考过程" })}
        </span>
        <span className={styles.rowMetaRight}>
          {event.elapsedMs !== undefined && `${(event.elapsedMs / 1000).toFixed(1)}s · `}
          {formatTokenCount(tokens)} tk
        </span>
        <span className={`${styles.rowChevron} ${live || open ? styles.rowChevronOpen : ""}`} aria-hidden="true">
          <ChevronRight size={11} />
        </span>
      </button>
      {live ? (
        <div className={styles.reasoningWrap}>
          <div className={styles.reasoningLive}>
            {event.text}
            <span className={styles.reasoningCaret} aria-hidden="true" />
          </div>
        </div>
      ) : open ? (
        <div className={styles.reasoningWrap}>
          <div className={styles.reasoningFull}>{event.text}</div>
        </div>
      ) : (
        <div className={styles.reasoningPeek}>{trimmed}</div>
      )}
    </li>
  );
}

function ToolStepDetail({ step }: { step: ToolStep }) {
  const { t } = useTranslation();
  const args = formatToolArgsDetail(step.argumentSummary);
  return (
    <>
      <DetailBlock
        label={t("ai.agent.log.detailArgs", { defaultValue: "调用参数" })}
        body={args || t("ai.agent.log.detailNoArgs", { defaultValue: "（无参数）" })}
        cap={args ? TOOL_ARGS_DETAIL_CHARS : undefined}
        truncated={args ? step.argsTruncated : false}
      />
      {step.status !== "running" && (
        <DetailBlock
          label={
            step.status === "error"
              ? t("ai.agent.log.detailError", { defaultValue: "错误" })
              : t("ai.agent.log.detailResult", { defaultValue: "返回结果" })
          }
          body={step.resultSummary || t("ai.agent.log.detailNoResult", { defaultValue: "（无返回内容）" })}
          cap={step.resultSummary ? TOOL_RESULT_DETAIL_CHARS : undefined}
          truncated={step.resultSummary ? step.resultTruncated : false}
        />
      )}
    </>
  );
}

function ToolStepRow({ step, isRunning }: { step: ToolStep; isRunning: boolean }) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = useTerms();
  const args = formatToolArgsDisplay(step.argumentSummary, isZh);
  const running = isRunning && step.status === "running";
  const progress = running ? step.progress : undefined;
  const result = running ? "" : formatStepSummary(step, isZh);
  return (
    <>
      <Marker state={running ? "running" : step.status === "error" ? "error" : "done"} />
      <span className={styles.rowName}>
        {t(`ai.agent.tool.${step.name}`, { defaultValue: step.name, doc: terms.doc, entry: terms.entry })}
        {args && <span className={styles.rowArgs} title={step.argumentSummary}> · {args}</span>}
      </span>
      {progress ? (
        <span
          className={`${styles.rowMetaRight} ${styles.rowMetaProgress}`}
          title={progress.label}
        >
          {progress.label}
        </span>
      ) : (
        result && <span className={styles.rowMetaRight} title={step.resultSummary}>{result}</span>
      )}
      {progress?.ratio !== undefined && (
        <span className={styles.rowProgress} aria-hidden="true">
          <span
            className={styles.rowProgressFill}
            style={{ transform: `scaleX(${Math.min(1, Math.max(0.05, progress.ratio))})` }}
          />
        </span>
      )}
    </>
  );
}

function RoundLimitLine({ event, showTime }: {
  event: Extract<AgentEvent, { kind: "round-limit" }>;
  showTime: boolean;
}) {
  const { t } = useTranslation();
  const decision = event.decision ?? { action: "finish" as const };
  return (
    <li className={`${styles.row} ${styles.rowMeta}`}>
      <span className={styles.rowIndent} />
      <span className={styles.rowMetaText}>
        {decision.action === "extend"
          ? t("ai.agent.log.roundLimitGranted", {
              defaultValue: "已达 {{n}} 轮上限 — 批准继续 {{extra}} 轮",
              n: event.roundsUsed,
              extra: decision.rounds,
            })
          : decision.action === "pause"
            ? t("ai.agent.log.roundLimitPaused", {
                defaultValue: "已达 {{n}} 轮上限 — 存盘并暂停",
                n: event.roundsUsed,
              })
            : t("ai.agent.log.roundLimitStopped", {
                defaultValue: "已达 {{n}} 轮上限 — 就此收尾",
                n: event.roundsUsed,
              })}
      </span>
      {showTime && <span className={styles.rowTime}>{formatLogTime(event.at)}</span>}
    </li>
  );
}

function AgentLogRow({ row, showTime, isRunning, runStatus }: {
  row: Row;
  showTime: boolean;
  isRunning: boolean;
  runStatus?: ToolStep["status"];
}) {
  const { t, i18n } = useTranslation();
  const terms = useTerms();
  const isZh = i18n.language.startsWith("zh");
  const { event, round } = row;

  const roundChip = round ? (
    <span
      className={styles.rowRound}
      title={
        t("ai.agent.log.round", {
          round: round.round,
          max: round.maxRounds,
          tokens: (round.estInputTokens + round.toolTokens).toLocaleString(),
          toolTokens: round.toolTokens.toLocaleString(),
        }) + measuredSuffix(t, round)
      }
    >
      {t("ai.agent.log.roundShort", {
        defaultValue: "{{round}}/{{max}} 轮",
        round: round.round,
        max: round.maxRounds,
      })}
    </span>
  ) : null;

  const time = showTime && "at" in event
    ? <span className={styles.rowTime}>{formatLogTime(event.at)}</span>
    : null;

  switch (event.kind) {
    case "run-start":
      return (
        <li className={styles.rowGroup}>
          <div className={styles.row}>
            <Marker state={runStatus === undefined || runStatus === "running" ? "pending" : "done"} />
            <span className={styles.rowName}>
              {t("ai.agent.log.start", {
                task: (() => {
                  const def = findTask(event.task);
                  if (!def) return event.task;
                  const pack = taskPackLabel(def, isZh);
                  return pack ? `${taskLabel(def, isZh, t)} · ${pack}` : taskLabel(def, isZh, t);
                })(),
                model: event.modelName,
              })}
            </span>
            {roundChip}
            {time}
          </div>
        </li>
      );
    case "round-done":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <span className={styles.rowIndent} />
            <span className={styles.rowMetaText}>
              {(event.wireRewrites ?? []).map((r) => t("ai.agent.log.wireRewrite", {
                defaultValue: "端点把 {{field}} 从 {{sent}} 改成了 {{echoed}}",
                field: r.field, sent: r.sent, echoed: r.echoed,
              })).join(" · ")}
            </span>
          </div>
        </li>
      );
    case "model-group-attempt": {
      const { groupName, modelName, position, state, reason } = event.attempt;
      const label = t(`ai.modelGroupAttempt.${state}`);
      const content = (
        <>
          <Marker state={isRunning && state === "trying" ? "running" : state === "failed" ? "error" : state === "skipped" ? "pending" : "done"} />
          <span className={styles.rowName}>{groupName}<span className={styles.rowArgs}> · {position}. {modelName} · {label}</span></span>
          {roundChip}
          {time}
        </>
      );
      return reason
        ? <ExpandableRow header={content} detail={<div className={styles.rowMetaText}>{reason}</div>} />
        : <li className={styles.rowGroup}><div className={styles.row}>{content}</div></li>;
    }
    case "round-start":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <Marker state={isRunning ? "running" : "done"} />
            <span className={styles.rowMetaText}>{t("ai.agent.log.thinking", { defaultValue: "思考中…" })}</span>
            {roundChip}
          </div>
        </li>
      );
    case "tool-step":
      return (
        <ExpandableRow
          header={
            <>
              <ToolStepRow step={event.step} isRunning={isRunning} />
              {roundChip}
              {time}
            </>
          }
          detail={<ToolStepDetail step={event.step} />}
        />
      );
    case "context-seeded":
      return (
        <>
          {event.semanticReport && (
            <li className={styles.rowGroup}>
              <div className={`${styles.row} ${styles.semanticRow}`}>
                <Marker state={event.semanticReport.semantic?.status === "complete" ? "done" : "error"} />
                <SemanticReport report={event.semanticReport} />
              </div>
            </li>
          )}
          {!!event.facetImages?.length && (
            <li className={styles.rowGroup}>
              <div className={`${styles.row} ${styles.semanticRow}`}>
                <Marker state="done" />
                <FacetImageTrace images={event.facetImages} />
              </div>
            </li>
          )}
          {event.recentChars === 0 && event.documentName && (
            <li className={styles.rowGroup}>
              <div className={`${styles.row} ${styles.rowMuted}`}>
                <Marker state="done" />
                <span className={styles.rowName}>
                  {t("ai.agent.log.docNamed", { defaultValue: "当前文档" })}
                  <span className={styles.rowArgs}> · {event.documentName}</span>
                  <span className={styles.rowArgs}>
                    {" · "}
                    {t("ai.agent.log.docNotInjected", { defaultValue: "未注入正文" })}
                  </span>
                </span>
                {time}
              </div>
            </li>
          )}
          {event.recentChars > 0 && (
            <li className={styles.rowGroup}>
              <div className={styles.row}>
                <Marker state="done" />
                <span className={styles.rowName}>
                  {t("ai.agent.log.seededContext", { defaultValue: "读取上下文" })}
                  {event.documentName && <span className={styles.rowArgs}> · {event.documentName}</span>}
                  <span className={styles.rowArgs}>
                    {" · "}
                    {t("ai.agent.log.seededChars", {
                      defaultValue: "{{chars}} 字",
                      chars: event.recentChars.toLocaleString(),
                    })}
                  </span>
                </span>
                {event.memoryChars > 0 && (
                  <span className={styles.rowMetaRight}>
                    {t("ai.agent.log.seededMemory", {
                      defaultValue: "前情 {{chars}} 字",
                      chars: event.memoryChars.toLocaleString(),
                    })}
                  </span>
                )}
                {time}
              </div>
            </li>
          )}
          <li className={styles.rowGroup}>
            <div className={`${styles.row} ${event.loreEntities === 0 ? styles.rowMuted : ""}`}>
              <Marker state="done" />
              <span className={styles.rowName}>
                {t("ai.agent.log.seededLore", { defaultValue: "检索{{entry}}", entry: terms.entry })}
                <span className={styles.rowArgs}>
                  {" · "}
                  {event.loreEntities > 0
                    ? t("ai.agent.log.seededLoreHits", {
                        defaultValue: "命中 {{n}} 条",
                        n: event.loreEntities,
                      })
                    : t("ai.agent.log.seededLoreNone", { defaultValue: "未命中" })}
                </span>
              </span>
              {event.loreChars > 0 && (
                <span className={styles.rowMetaRight}>
                  {t("ai.agent.log.seededChars", {
                    defaultValue: "{{chars}} 字",
                    chars: event.loreChars.toLocaleString(),
                  })}
                </span>
              )}
              {roundChip}
            </div>
          </li>
        </>
      );
    case "round-limit":
      return <RoundLimitLine event={event} showTime={showTime} />;
    case "tool-args":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            {event.done || !isRunning ? <span className={styles.rowIndent} /> : <span className={styles.markerSpinner} aria-hidden="true" />}
            <span className={styles.rowMetaText}>
              {t(event.done ? "ai.agent.log.toolArgsDone" : "ai.agent.log.toolArgs", {
                defaultValue: event.done ? "调用参数 {{tool}} · {{chars}} 字" : "正在写 {{tool}} · {{chars}} 字",
                tool: t(`ai.agent.tool.${event.name}`, {
                  defaultValue: event.name,
                  doc: terms.doc,
                  entry: terms.entry,
                }),
                chars: event.chars.toLocaleString(),
              })}
            </span>
            {roundChip}
            {time}
          </div>
        </li>
      );
    case "turn-resumed":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <span className={styles.rowIndent} />
            <span className={styles.rowMetaText}>
              {t(event.final ? "ai.agent.log.turnResumedFinal" : "ai.agent.log.turnResumed", {
                leg: event.leg,
              })}
            </span>
          </div>
        </li>
      );
    case "output-truncated":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <Marker state="warning" />
            <span className={styles.rowMetaText}>
              {event.recovery
                ? recoverySentence(t, event.recovery)
                : (() => {
                    const sentence = unrecoveredTruncation(event);
                    return t(sentence.key, { defaultValue: sentence.defaultValue });
                  })()}
              {event.stopReason && ` · ${event.stopReason}`}
            </span>
          </div>
        </li>
      );
    case "truncation-limit":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <span className={styles.rowIndent} />
            <span className={styles.rowMetaText}>
              {t(
                event.decision.action === "continue"
                  ? "ai.agent.log.truncationContinue"
                  : "ai.agent.log.truncationStop",
                {
                  defaultValue:
                    event.decision.action === "continue"
                      ? "连续 {{n}} 次被截断 — 作者选择继续重试"
                      : "连续 {{n}} 次被截断 — 作者选择到此为止",
                  n: event.recoveries,
                },
              )}
            </span>
          </div>
        </li>
      );
    case "tools-loaded":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <span className={styles.rowIndent} />
            <span className={styles.rowMetaText}>
              {t("ai.agent.log.toolsLoaded", {
                defaultValue: "已装载 {{count}} 个{{group}}工具",
                count: event.names.length,
                group: t(`ai.agent.log.toolGroup.${event.group}`, { defaultValue: "" }),
              })}
            </span>
          </div>
        </li>
      );
    case "context-trimmed":
      return (
        <li className={styles.rowGroup}>
          <div className={`${styles.row} ${styles.rowMeta}`}>
            <span className={styles.rowIndent} />
            <span className={styles.rowMetaText}>
              {t("ai.agent.log.trimmed", { count: event.count })}
            </span>
          </div>
        </li>
      );
    case "context-compacted":
      return (
        <ExpandableRow
          header={
            <>
              <Marker state="done" />
              <span className={styles.rowName}>
                {event.mode === "state"
                  ? t("ai.agent.log.stateUpdated", {
                      defaultValue: "已把前 {{n}} 轮对话折进执行状态",
                      n: event.foldedTurns,
                    })
                  : t("ai.agent.log.compacted", {
                      defaultValue: "已归纳前 {{n}} 轮对话",
                      n: event.foldedTurns,
                    })}
              </span>
              <span className={styles.rowMetaRight}>
                {formatTokenCount(event.fromTokens)} → {formatTokenCount(event.toTokens)} tk
              </span>
              {time}
            </>
          }
          detail={
            <DetailBlock
              label={event.mode === "state"
                ? t("ai.agent.log.detailState", { defaultValue: "执行状态" })
                : t("ai.agent.log.detailSummary", { defaultValue: "历史摘要" })}
              body={event.summary}
            />
          }
        />
      );
    case "reasoning":
      return <ReasoningRow event={event} isRunning={isRunning} />;
    case "run-done":
      return (
        <li className={styles.rowGroup}>
          <div className={styles.row}>
            <Marker state="done" />
            <span className={styles.rowName}>
              {t("ai.agent.log.done", {
                input: event.inputTokens.toLocaleString(),
                output: event.outputTokens.toLocaleString(),
              })}
            </span>
            {time}
          </div>
        </li>
      );
    case "handoff":
    case "handoff-done":
      return null;
    case "run-error":
      return (
        <ExpandableRow
          className={styles.rowError}
          header={
            <>
              <Marker state="error" />
              <span className={styles.rowName}>
                {errorPreview(event.message) || t("ai.agent.log.headError", { defaultValue: "运行出错" })}
              </span>
              {time}
            </>
          }
          detail={
            <DetailBlock
              label={t("ai.agent.log.detailError", { defaultValue: "错误" })}
              body={event.message}
            />
          }
        />
      );
  }
}

// ─── ① Header ─────────────────────────────────────────────────────────────────

function useHeadline(model: AgentLogModel): string {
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

// ─── ② Rounds ─────────────────────────────────────────────────────────────────

function RoundBlock({
  group, rows, open, onToggle, showTime, isRunning,
}: {
  group: RoundGroup;
  rows: AgentEvent[];
  open: boolean;
  onToggle: () => void;
  showTime: boolean;
  isRunning: boolean;
}) {
  const { t } = useTranslation();
  const terms = useTerms();

  const tools = rows
    .filter((e): e is Extract<AgentEvent, { kind: "tool-step" }> => e.kind === "tool-step")
    .map((e) =>
      t(`ai.agent.tool.${e.step.name}`, {
        defaultValue: e.step.name,
        doc: terms.doc,
        entry: terms.entry,
      }),
    );
  const failed = rows.some((e) => e.kind === "tool-step" && e.step.status === "error");
  const gist = tools.length > 0
    ? [...new Set(tools)].join("、")
    : t("ai.agent.log.roundNoTools", { defaultValue: "仅思考" });

  return (
    <li className={styles.rowGroup}>
      <button
        type="button"
        className={`${styles.row} ${styles.rowExpandable} ${styles.roundHead}`}
        onClick={onToggle}
        aria-expanded={open}
      >
        <Marker state={failed ? "error" : "done"} />
        <span className={styles.roundNum}>
          {t("ai.agent.log.roundShort", {
            defaultValue: "{{round}}/{{max}} 轮",
            round: group.round,
            max: group.maxRounds,
          })}
        </span>
        <span className={styles.rowName}>{gist}</span>
        <span
          className={styles.rowMetaRight}
          title={
            t("ai.agent.log.round", {
              round: group.round,
              max: group.maxRounds,
              tokens: (group.estInputTokens + group.toolTokens).toLocaleString(),
              toolTokens: group.toolTokens.toLocaleString(),
            }) + measuredSuffix(t, group)
          }
        >
          {formatTokenCount(group.estInputTokens + group.toolTokens)} tk
          {measuredDelta(group) !== null && (
            <span className={styles.roundDrift}>{measuredDelta(group)}</span>
          )}
        </span>
        <span className={`${styles.rowChevron} ${open ? styles.rowChevronOpen : ""}`} aria-hidden="true">
          <ChevronRight size={11} />
        </span>
      </button>
      {open && (
        <ul className={styles.roundBody}>
          {assignRowKeys(toRows(rows, false, isRunning)).map(({ row, key }) => (
            <AgentLogRow
              key={key}
              row={row}
              showTime={showTime}
              isRunning={isRunning}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

// ─── ③ Subagents / Segments ───────────────────────────────────────────────────

const SUB_ICONS: Record<string, typeof Bot> = {
  search: Globe,
  vision: Eye,
  longread: ScrollText,
  pdf: FileText,
};

function SubAgentCard({
  run, open, onToggle, showTime, isParentRunning,
}: {
  run: SubAgentRun;
  open: boolean;
  onToggle: () => void;
  showTime: boolean;
  isParentRunning: boolean;
}) {
  const { t } = useTranslation();
  const terms = useTerms();
  const subRunning = isParentRunning && run.status === "running";
  const Icon = (run.via === "delegate" && run.kind && SUB_ICONS[run.kind]) || Bot;
  const kindLabel =
    run.via === "delegate"
      ? run.kind
        ? t(`systemSettings.subagents.${run.kind}`, { defaultValue: run.kind })
        : t("ai.agent.log.subAgent", { defaultValue: "子代理" })
      : run.via === "pack"
        ? run.kind
          ? t(`ai.agent.log.pack.${run.kind}`, {
              defaultValue: run.kind,
              doc: terms.doc,
              kb: terms.kb,
            })
          : t("ai.agent.log.packRun", { defaultValue: "能力包子代理" })
        : t(`ai.agent.tool.${run.step.name}`, {
            defaultValue: run.step.name,
            doc: terms.doc,
            entry: terms.entry,
          });

  return (
    <li className={styles.rowGroup}>
      <button
        type="button"
        className={`${styles.row} ${styles.rowExpandable} ${styles.subHead}`}
        onClick={onToggle}
        aria-expanded={open}
      >
        <Marker state={subRunning ? "running" : run.status === "error" ? "error" : "done"} />
        <span className={styles.subIcon}><Icon size={11} /></span>
        <span className={styles.rowName}>
          {kindLabel}
          {run.task && <span className={styles.rowArgs} title={run.task}> · {run.task}</span>}
        </span>
        <span className={styles.rowMetaRight}>
          {subRunning
            ? t("ai.agent.log.subRunning", { defaultValue: "进行中" })
            : run.status === "error"
              ? t("ai.agent.log.subFailed", { defaultValue: "失败" })
              : t("ai.agent.log.subDone", { defaultValue: "已完成" })}
        </span>
        <span className={`${styles.rowChevron} ${open ? styles.rowChevronOpen : ""}`} aria-hidden="true">
          <ChevronRight size={11} />
        </span>
      </button>
      {open && (
        <div className={styles.subBody}>
          <ul className={styles.list}>
            {assignRowKeys(toRows(run.events, false, subRunning)).map(({ row, key }) => (
              <AgentLogRow
                key={key}
                row={row}
                showTime={showTime}
                isRunning={subRunning}
                runStatus={run.status}
              />
            ))}
          </ul>
          {!subRunning && (
            <div className={styles.subResult}>
              <DetailBlock
                label={
                  run.status === "error"
                    ? t("ai.agent.log.detailError", { defaultValue: "错误" })
                    : t("ai.agent.log.detailResult", { defaultValue: "返回结果" })
                }
                body={run.step.resultSummary || t("ai.agent.log.detailNoResult", { defaultValue: "（无返回内容）" })}
                cap={run.step.resultSummary ? TOOL_RESULT_DETAIL_CHARS : undefined}
                truncated={run.step.resultSummary ? run.step.resultTruncated : false}
              />
            </div>
          )}
        </div>
      )}
    </li>
  );
}

// ─── The card ─────────────────────────────────────────────────────────────────

export function AgentLog({
  log,
  isRunning,
  compact = false,
  defaultOpen = false,
  headline: headlineOverride,
  subRunsLabel,
  onUndo,
  liveOutputText,
  onRetry,
  onSwitchModelRetry,
  retryLabel,
  errorExtra,
}: {
  log: AgentEvent[];
  isRunning: boolean;
  compact?: boolean;
  defaultOpen?: boolean;
  headline?: string;
  subRunsLabel?: string;
  onUndo?: UndoHandler;
  /** Live streamed response text (used solely for live tok/s rate calculation). */
  liveOutputText?: string;
  /** Retry handler shown directly on failed/truncated headers and error boxes. */
  onRetry?: () => void;
  /** Optional alternate-model retry action inside expanded error detail. */
  onSwitchModelRetry?: () => void;
  /** Override label for the retry button (defaults to 重试 / 继续重试). */
  retryLabel?: string;
  /** Extra diagnostic actions rendered inside expanded `.errorBox`. */
  errorExtra?: ReactNode;
}) {
  const { t } = useTranslation();
  const model = useMemo(() => buildLogModel(log, isRunning), [log, isRunning]);
  const ledgers = useMemo(() => buildPlanLedgers(log), [log]);
  const writes = useMemo(() => summarizeTurnWrites(log), [log]);
  const ownHeadline = useHeadline(model);
  const headline = headlineOverride && model.summary.state === "running" ? headlineOverride : ownHeadline;

  const elapsed = useRunElapsed(isRunning, model.summary.startedAt);
  const streamedTokens = useStreamedTokens(isRunning, log, liveOutputText);
  const liveTokPerSec = useLiveTokenRate(isRunning, streamedTokens);
  const showTime = !compact;

  // Open automatically while live; settle to collapsed unless the run just failed.
  const [open, setOpen] = useState(isRunning || defaultOpen);
  const wasRunning = useRef(isRunning);
  useEffect(() => {
    if (wasRunning.current !== isRunning) {
      wasRunning.current = isRunning;
      if (isRunning) {
        setOpen(true);
      } else if (model.summary.state !== "error") {
        setOpen(false);
      }
    }
  }, [isRunning, model.summary.state]);

  const [openRound, setOpenRound] = useState<number | null>(null);
  const [openSub, setOpenSub] = useState<string | null>(null);
  const [showAllRounds, setShowAllRounds] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);

  const stepsScrollRef = useRef<HTMLDivElement>(null);

  const groups = useMemo(
    () =>
      model.rounds.map((group, i) => ({
        group,
        rows:
          i === 0
            ? [...model.preamble, ...roundRows(group, model.cardedSteps)]
            : roundRows(group, model.cardedSteps),
      })),
    [model],
  );

  // Auto-open the failed last round at most once per failure so user toggles persist.
  const autoOpenedErrorRef = useRef<number | null>(null);
  useEffect(() => {
    if (isRunning || model.summary.state !== "error" || groups.length <= 1) {
      autoOpenedErrorRef.current = null;
      return;
    }
    const lastRound = groups[groups.length - 1].group.round;
    if (autoOpenedErrorRef.current !== lastRound) {
      autoOpenedErrorRef.current = lastRound;
      setOpenRound(lastRound);
    }
  }, [isRunning, model.summary.state, groups]);

  const liveRows = useMemo(() => {
    if (!isRunning) return [];
    if (groups.length === 0) return toRows(model.preamble, false, true);
    if (groups.length === 1) return toRows(groups[0].rows, false, true);
    const prevDone = groups.slice(0, -1).flatMap((g) => g.rows);
    const active = groups[groups.length - 1].rows;
    return toRows([...prevDone, ...active], false, true);
  }, [isRunning, groups, model.preamble]);

  const singleRoundFlatRows = useMemo(() => {
    if (isRunning || groups.length > 1) return [];
    const source = groups.length === 1 ? groups[0].rows : model.preamble;
    return toRows(source, false, false);
  }, [isRunning, groups, model.preamble]);

  // Auto-scroll single container during live run
  useEffect(() => {
    if (isRunning && open && stepsScrollRef.current) {
      stepsScrollRef.current.scrollTop = stepsScrollRef.current.scrollHeight;
    }
  }, [log, liveOutputText, isRunning, open]);

  const hasExpandableBody =
    model.preamble.length > 0 ||
    groups.length > 0 ||
    model.subagents.length > 0 ||
    model.roundLimits.length > 0 ||
    model.summary.state === "error";

  const { summary } = model;
  const activeToolProgress =
    isRunning &&
    model.current?.kind === "tool-step" &&
    model.current.step.status === "running"
      ? model.current.step.progress?.label
      : undefined;

  const avgTokPerSec =
    !isRunning && summary.durationMs && summary.durationMs > 200 && summary.outputTokens > 0
      ? Math.round(summary.outputTokens / (summary.durationMs / 1000))
      : 0;

  const showRetryAction = !isRunning && Boolean(onRetry) && (summary.state === "error" || Boolean(summary.truncated));
  const resolvedRetryLabel =
    retryLabel ??
    (summary.truncated
      ? t("ai.agent.log.retryTruncated", { defaultValue: "继续重试" })
      : t("ai.agent.log.retry", { defaultValue: "重试" }));

  const markerState: MarkerState =
    summary.state === "running"
      ? "running"
      : summary.state === "error"
        ? "error"
        : summary.truncated
          ? "warning"
          : summary.state === "idle"
            ? "pending"
            : "done";

  const hiddenRounds = showAllRounds ? 0 : Math.max(0, groups.length - ROUND_WINDOW);
  const visibleGroups = groups.slice(hiddenRounds);

  // Compact receipt bar metadata for finished runs with file/lore mutations
  const hasMutations = !isRunning && (writes.rows.length > 0 || ledgers.length > 0);
  const standingRows = writes.rows.filter((r) => r.undo?.outcome !== "undone");
  const standingIds = standingRows.map((r) => r.toolCallId);
  const firstStanding = standingRows[0] ?? writes.rows[0];
  const firstWriteFile = firstStanding
    ? baseName(firstStanding.change.path) || firstStanding.change.path
    : ledgers[0]?.steps[0]?.step.file || ledgers[0]?.steps[0]?.step.entity || "";
  const totalAdded = standingRows.reduce((n, r) => n + r.added, 0);
  const totalRemoved = standingRows.reduce((n, r) => n + r.removed, 0);
  const mutationCount = writes.rows.length;
  const allUndone = mutationCount > 0 && standingIds.length === 0;
  const [undoBusy, setUndoBusy] = useState(false);

  const cardClass = [
    styles.card,
    isRunning ? styles.cardLive : "",
    open ? styles.cardExpanded : "",
    summary.state === "error" ? styles.headError : "",
  ]
    .filter(Boolean)
    .join(" ");

  const billItems: ReactNode[] = [];
  if (!isRunning) {
    if (summary.modelName) {
      billItems.push(
        <span key="model">
          {t("ai.agent.log.billModel", { defaultValue: "模型" })}{" "}
          <strong>{summary.modelName}</strong>
          {summary.modelGroupName ? `（${summary.modelGroupName}）` : ""}
        </span>,
      );
    }
    if (summary.durationMs !== undefined) {
      billItems.push(
        <span key="elapsed">
          {t("ai.agent.log.billElapsed", {
            defaultValue: "耗时 {{duration}}",
            duration: formatDurationShort(summary.durationMs),
          })}
        </span>,
      );
    }
    if (avgTokPerSec > 0) {
      billItems.push(
        <span key="rate">
          {t("ai.agent.log.avgSpeed", {
            defaultValue: "均值 {{rate}} tok/s",
            rate: avgTokPerSec,
          })}
        </span>,
      );
    }
    if (summary.inputTokens > 0 || summary.outputTokens > 0) {
      billItems.push(
        <span key="tokens">
          {t("ai.agent.log.billTokens", {
            defaultValue: "{{input}} 入 / {{output}} 出 tk",
            input: formatTokenCount(summary.inputTokens),
            output: formatTokenCount(summary.outputTokens),
          })}
        </span>,
      );
    }
  }

  const headContent = (
    <>
      <span className={styles.headLeft}>
        <Marker state={markerState} />
        <span className={styles.headName}>{headline}</span>
      </span>
      <span className={styles.headMeta}>
        {isRunning ? (
          <>
            {activeToolProgress ? (
              <span className={styles.waitLabel}>{activeToolProgress}</span>
            ) : liveTokPerSec !== null ? (
              <span className={styles.tokSpeed}>
                <span className={styles.tokDot} aria-hidden="true" />
                {liveTokPerSec} tok/s
              </span>
            ) : (
              <span className={styles.waitLabel}>
                {t("ai.agent.log.waitingFirstToken", { defaultValue: "等待首字" })}
              </span>
            )}
            {model.currentRound && (
              <>
                <span className={`${styles.metaSep} ${styles.metaRounds}`}>·</span>
                <span className={styles.metaRounds}>
                  {t("ai.agent.log.roundShort", {
                    defaultValue: "{{round}}/{{max}} 轮",
                    round: model.currentRound.round,
                    max: model.currentRound.maxRounds,
                  })}
                </span>
              </>
            )}
            <span className={styles.metaSep}>·</span>
            <span>{elapsed}</span>
          </>
        ) : (
          <>
            {summary.modelName && (
              <span
                className={styles.metaModel}
                title={summary.modelGroupName ? `${summary.modelName}（${summary.modelGroupName}）` : summary.modelName}
              >
                {summary.modelName}
              </span>
            )}
            {summary.durationMs !== undefined && (
              <>
                {summary.modelName && <span className={styles.metaSep}>·</span>}
                <span>{formatDurationShort(summary.durationMs)}</span>
              </>
            )}
            {(summary.inputTokens > 0 || summary.outputTokens > 0) && (
              <>
                {(summary.modelName || summary.durationMs !== undefined) && (
                  <span className={styles.metaSep}>·</span>
                )}
                <span>
                  {summary.inputTokens > 0 && (
                    <span className={styles.metaTokIn}>
                      {formatTokenCount(summary.inputTokens)} /{" "}
                    </span>
                  )}
                  {formatTokenCount(summary.outputTokens)} tk
                </span>
              </>
            )}
          </>
        )}
        {hasExpandableBody && (
          <span className={`${styles.rowChevron} ${open ? styles.rowChevronOpen : ""}`} aria-hidden="true">
            <ChevronRight size={11} />
          </span>
        )}
      </span>
    </>
  );

  return (
    <div className={styles.cardWrap}>
      <div className={cardClass}>
        {isRunning && <div className={styles.liveSheen} aria-hidden="true" />}

        <div className={styles.headRow}>
          {hasExpandableBody ? (
            <button
              type="button"
              className={styles.head}
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
            >
              {headContent}
            </button>
          ) : (
            <div className={`${styles.head} ${styles.headStatic}`}>{headContent}</div>
          )}

          {showRetryAction && (
            <button type="button" className={styles.retryBtn} onClick={onRetry}>
              <RotateCw size={11} aria-hidden="true" />
              {resolvedRetryLabel}
            </button>
          )}
        </div>

        <div className={`${styles.collapse} ${open && hasExpandableBody ? styles.collapseOpen : ""}`}>
          <div className={styles.collapseInner} inert={!(open && hasExpandableBody)}>
            <div className={styles.body}>
              {billItems.length > 0 && (
                <div className={styles.billBar}>
                  {billItems.flatMap((item, idx) =>
                    idx === 0 ? [item] : [<span key={`sep-${idx}`}>·</span>, item],
                  )}
                </div>
              )}

              <div ref={stepsScrollRef} className={`${styles.stepsScroll} with-scrollbar`}>
                {isRunning && <PlanLedgerBand ledgers={ledgers} onUndo={undefined} />}

                {isRunning ? (
                  liveRows.length > 0 && (
                    <ul className={styles.list}>
                      {assignRowKeys(liveRows).map(({ row, key }) => (
                        <AgentLogRow
                          key={key}
                          row={row}
                          showTime={showTime}
                          isRunning={true}
                        />
                      ))}
                    </ul>
                  )
                ) : groups.length > 1 ? (
                  <ul className={styles.list}>
                    {hiddenRounds > 0 && (
                      <li>
                        <button
                          type="button"
                          className={styles.foldBar}
                          onClick={() => setShowAllRounds(true)}
                        >
                          <ChevronRight size={11} />
                          {t("ai.agent.log.showEarlierRounds", {
                            defaultValue: "更早的 {{n}} 轮",
                            n: hiddenRounds,
                          })}
                        </button>
                      </li>
                    )}
                    {visibleGroups.map(({ group, rows }) => (
                      <RoundBlock
                        key={group.round}
                        group={group}
                        rows={rows}
                        open={openRound === group.round}
                        onToggle={() => setOpenRound((v) => (v === group.round ? null : group.round))}
                        showTime={showTime}
                        isRunning={false}
                      />
                    ))}
                    {model.roundLimits.map((e, i) => (
                      <RoundLimitLine key={`limit-${i}`} event={e} showTime={showTime} />
                    ))}
                  </ul>
                ) : (
                  (singleRoundFlatRows.length > 0 || model.roundLimits.length > 0) && (
                    <ul className={styles.list}>
                      {assignRowKeys(singleRoundFlatRows).map(({ row, key }) => (
                        <AgentLogRow
                          key={key}
                          row={row}
                          showTime={showTime}
                          isRunning={false}
                        />
                      ))}
                      {model.roundLimits.map((e, i) => (
                        <RoundLimitLine key={`limit-${i}`} event={e} showTime={showTime} />
                      ))}
                    </ul>
                  )
                )}

                {model.subagents.length > 0 && (
                  <>
                    <div className={styles.sectionLabel}>
                      {subRunsLabel ?? t("ai.agent.log.subAgents", { defaultValue: "子代理" })}
                    </div>
                    <ul className={styles.list}>
                      {model.subagents.map((run) => (
                        <SubAgentCard
                          key={run.toolCallId}
                          run={run}
                          open={openSub === run.toolCallId}
                          onToggle={() =>
                            setOpenSub((v) => (v === run.toolCallId ? null : run.toolCallId))
                          }
                          showTime={showTime}
                          isParentRunning={isRunning}
                        />
                      ))}
                    </ul>
                  </>
                )}
              </div>

              {!isRunning && summary.state === "error" && summary.errorMessage && (
                <div className={styles.errorBox}>
                  <div>{summary.errorMessage}</div>
                  {(onRetry || onSwitchModelRetry || errorExtra) && (
                    <div className={styles.errorActions}>
                      {onRetry && (
                        <button type="button" className={styles.retryInline} onClick={onRetry}>
                          <RotateCw size={11} aria-hidden="true" />
                          {t("ai.agent.log.retry", { defaultValue: "重试" })}
                        </button>
                      )}
                      {onSwitchModelRetry && (
                        <button type="button" className={styles.switchInline} onClick={onSwitchModelRetry}>
                          {t("ai.agent.log.switchModelRetry", { defaultValue: "切换模型重试" })}
                        </button>
                      )}
                      {errorExtra}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {hasMutations && (
        <div className={styles.receiptWrap}>
          <div className={styles.receiptBar}>
            <span>
              {mutationCount === 0
                ? `↳ ${t("ai.agent.log.receiptPlanEmpty", { defaultValue: "方案未写入" })}`
                : allUndone
                  ? `↳ ${t("ai.agent.log.receiptUndone", { defaultValue: "已撤回全部修改" })}`
                  : `↳ ${t("ai.agent.log.receiptModified", { defaultValue: "已修改 {{n}} 处", n: standingIds.length })}`}
            </span>
            {!allUndone && (totalAdded > 0 || totalRemoved > 0) && (
              <span className={styles.receiptStats}>
                <span className={styles.receiptAdd}>+{totalAdded}</span>{" "}
                <span className={styles.receiptDel}>−{totalRemoved}</span>
              </span>
            )}
            {firstWriteFile && (
              <span className={styles.receiptFile} title={firstWriteFile}>
                {firstWriteFile}
              </span>
            )}
            <span className={styles.receiptSpacer} />
            <button
              type="button"
              className={styles.receiptAction}
              onClick={() => setReceiptOpen((v) => !v)}
              aria-expanded={receiptOpen}
            >
              {receiptOpen
                ? t("ai.agent.log.receiptHideDiff", { defaultValue: "收起改动" })
                : t("ai.agent.log.receiptViewDiff", { defaultValue: "查看改动" })}
            </button>
            {onUndo && standingIds.length > 0 && (
              <button
                type="button"
                className={styles.receiptAction}
                disabled={undoBusy}
                onClick={async () => {
                  setUndoBusy(true);
                  try {
                    await onUndo(standingIds);
                  } catch {
                    // Undo refusals/errors are recorded on the log by the store.
                  } finally {
                    setUndoBusy(false);
                  }
                }}
              >
                {t("ai.agent.log.receiptUndoAll", { defaultValue: "撤回" })}
              </button>
            )}
          </div>
          {receiptOpen && (
            <div className={styles.receiptDetail}>
              <PlanLedgerBand ledgers={ledgers} onUndo={onUndo} />
              <TurnWritesBand summary={writes} onUndo={onUndo} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
