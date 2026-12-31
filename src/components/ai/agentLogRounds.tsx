import { useTranslation } from "react-i18next";
import { useTerms } from "../../stores/projectStore";
import { ChevronRight, Bot, Eye, FileText, Globe, ScrollText } from "lucide-react";
import type { AgentEvent } from "../../lib/agent/events";
import { type RoundGroup, type SubAgentRun } from "../../lib/agent/logModel";
import { TOOL_RESULT_DETAIL_CHARS, formatTokenCount } from "../../lib/agent/logFormat";
import styles from "./AgentLog.module.css";
import { Marker, assignRowKeys, toRows, AgentLogRow, DetailBlock } from "./agentLogRows";
import { measuredSuffix, measuredDelta } from "./agentLogMetrics";

// ─── ② Rounds ─────────────────────────────────────────────────────────────────

export function RoundBlock({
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

export function SubAgentCard({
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
