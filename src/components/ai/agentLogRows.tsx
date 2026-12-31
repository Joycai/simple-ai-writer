import { SemanticReport } from "./SemanticReport";
import { FacetImageTrace } from "./FacetImageTrace";
import { errorPreview } from "./ChatError";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { findTask, taskLabel, taskPackLabel } from "../../lib/profile";
import { useTerms } from "../../stores/projectStore";
import { ChevronRight } from "lucide-react";
import type { AgentEvent, ToolStep } from "../../lib/agent/events";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import {
  TOOL_ARGS_DETAIL_CHARS,
  TOOL_RESULT_DETAIL_CHARS,
  detailTruncated,
  formatStepSummary,
  formatTokenCount,
  formatToolArgsDetail,
  formatToolArgsDisplay,
} from "../../lib/agent/logFormat";
import styles from "./AgentLog.module.css";
import { formatLogTime, measuredSuffix, recoverySentence, unrecoveredTruncation } from "./agentLogMetrics";

export type MarkerState = "pending" | "running" | "done" | "error" | "warning";

const MARKER_CLASS: Record<MarkerState, string> = {
  pending: styles.markerPending,
  running: styles.markerSpinner,
  done: styles.markerDone,
  error: styles.markerError,
  warning: styles.markerWarning,
};

export function Marker({ state }: { state: MarkerState }) {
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

export function assignRowKeys(rows: readonly Row[]): Array<{ row: Row; key: string }> {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const base = baseRowKey(row.event);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { row, key: count === 0 ? base : `${base}#${count}` };
  });
}

export function toRows(log: AgentEvent[], filterTopLevel = true, isRunning = false): Row[] {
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

export function DetailBlock({ label, body, cap, truncated }: {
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

export function RoundLimitLine({ event, showTime }: {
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

export function AgentLogRow({ row, showTime, isRunning, runStatus }: {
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
