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
import { ChevronRight, RotateCw } from "lucide-react";
import type { AgentEvent } from "../../lib/agent/events";
import { buildPlanLedgers, summarizeTurnWrites } from "../../lib/agent/planLedger";
import { PlanLedgerBand, type UndoHandler } from "./PlanLedger";
import { TurnWritesBand } from "./TurnWrites";
import { buildLogModel, roundRows } from "../../lib/agent/logModel";
import { baseName } from "../../lib/paths";
import { formatDurationShort, formatTokenCount } from "../../lib/agent/logFormat";
import styles from "./AgentLog.module.css";
import { useHeadline, useRunElapsed, useStreamedTokens, useLiveTokenRate, ROUND_WINDOW } from "./agentLogMetrics";
import { toRows, type MarkerState, Marker, assignRowKeys, AgentLogRow, RoundLimitLine } from "./agentLogRows";
import { RoundBlock, SubAgentCard } from "./agentLogRounds";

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
