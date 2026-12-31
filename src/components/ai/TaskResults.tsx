import { ModelGroupResponse } from "./ModelGroupResponse";
import { ParallelWritingDetails } from "./ParallelWritingDetails";
import { useParallelDraftScroll } from "./useParallelDraftScroll";
import { RetrievalProgressText } from "./RetrievalProgressText";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { totalUsage, useAiTaskStore } from "../../stores/aiTaskStore";
import { useAgentStore } from "../../stores/agentStore";
import { cardsForSurface } from "../../lib/agent/approvalRouting";
import { AgentLog } from "./AgentLog";
import { TaskPanel } from "./TaskPanel";
import { sumTokens, taskDocRevision } from "../../lib/agent/logModel";
import { ApprovalCard } from "./ApprovalCard";
import { PlanCard } from "./PlanCard";
import { RoundLimitCard } from "./RoundLimitCard";
import { TruncationCard } from "./TruncationCard";
import { QuestionCard } from "./QuestionCard";
import { AutoApproveChip } from "./AutoApproveChip";
import { type Draft } from "../../lib/ai/drafts";
import styles from "./AiPanel.module.css";
import { SectionHead } from "./taskSections";
import { readyWritingDraft } from "./taskEdits";
import { LoreReportSection, ErrorBlock, ErrorPromptAction } from "./taskReport";
import { basename } from "./taskLabels";

interface TaskResultsProps {
  draft: {
    parallelResult: boolean;
    activeDraft: Draft | null;
    output: string;
    resultRunning: boolean;
    writingBatchId: string | undefined;
    usage: ReturnType<typeof totalUsage>;
    hasResults: boolean;
  };
  actions: {
    raiseLoreBudget: () => void;
    handleRun: () => void;
    clearIdleOutput: () => void;
    switchModelAndRetry: () => void;
    handleApply: () => void;
  };
  progress: {
    charsPerToken: number;
    canRun: boolean;
    writingBusy: boolean;
    batchRunning: boolean;
    parallelModelIds: readonly string[] | null;
  };
  target: {
    destination: string;
    outputMismatched: boolean;
    parallelTarget: { from: number; to: number; replace: boolean; } | null;
    projectPath: string | null;
    replaceRange: { from: number; to: number; } | null;
  };
}

export function TaskResults({
  draft: { parallelResult, activeDraft, output, resultRunning, writingBatchId, usage, hasResults },
  actions: { raiseLoreBudget, handleRun, clearIdleOutput, switchModelAndRetry, handleApply },
  progress: { charsPerToken, canRun, writingBusy, batchRunning, parallelModelIds },
  target: { destination, outputMismatched, parallelTarget, projectPath, replaceRange },
}: TaskResultsProps) {
  const { t } = useTranslation();
  const { retrievalProgress, taskWorkspace, loreReport, lastMessages, setActiveDraft, drafts, adoptedDraftId, agentLog, isRunning, isSettingUp, error, sourceFilePath } = useAiTaskStore();
  const adoptedModel = drafts.find(d => d.id === adoptedDraftId)?.parallelModel?.name;
  // 同 AgentChat：只渲染没有 surface 标记的卡片（lib/agent/approvalRouting）。
  const pendingApprovals = cardsForSurface(useAgentStore((s) => s.pending), null);
  const pendingPlans = cardsForSurface(useAgentStore((s) => s.pendingPlans), null);
  const pendingRoundLimits = cardsForSurface(useAgentStore((s) => s.pendingRoundLimits), null);
  const pendingTruncations = cardsForSurface(useAgentStore((s) => s.pendingTruncations), null);
  const pendingQuestions = cardsForSurface(useAgentStore((s) => s.pendingQuestions), null);
  const taskAbortController = useAiTaskStore((s) => s.abortController);
  const outputRef = useRef<HTMLDivElement>(null);
  const { ref: parallelOutputRef, onScroll: onParallelOutputScroll } =
    useParallelDraftScroll(parallelResult && activeDraft ? activeDraft.id : null, output, resultRunning, writingBatchId ?? null);

  useEffect(() => {
    if (!parallelResult && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [activeDraft?.id, output, parallelResult]);
  return (
    <>
      {parallelResult && activeDraft ? (
        <div className={styles.writingResult}>
          <SectionHead
            label={t("ai.panel.resultSection")}
            meta={<span role="status">
              {t("ai.panel.parallel.completedCount", { done: drafts.filter(readyWritingDraft).length, total: drafts.length })}
            </span>}
            action={<ParallelWritingDetails
              report={loreReport ? <LoreReportSection report={loreReport} charsPerToken={charsPerToken}
                onRaiseBudget={raiseLoreBudget} collapseDropped /> : undefined}
              log={agentLog.length > 0 ? <AgentLog log={agentLog} isRunning={resultRunning} liveOutputText={resultRunning ? output : undefined} onRetry={canRun ? handleRun : undefined} /> : undefined}
              usage={usage && hasResults ? (
                <div className={styles.usageBar}>
                  <span>{t("ai.panel.inputTokens", { tokens: usage.inputTokens.toLocaleString() })}</span>
                  <span>{t("ai.panel.outputTokens", { tokens: usage.outputTokens.toLocaleString() })}</span>
                  <span>≈ ${usage.cost.toFixed(5)}</span>
                </div>
              ) : undefined}
              onClear={clearIdleOutput}
              clearDisabled={writingBusy}
            />}
          />
          <div className={`${styles.writingDraftTabs} with-scrollbar`} role="group" aria-label={t("ai.panel.parallel.versions")}>
            {drafts.map(d => {
              const status = adoptedDraftId === d.id ? "adopted"
                : d.stopped ? "stopped"
                : d.error ? "failed"
                : !d.done ? "generating"
                : readyWritingDraft(d) ? "completed" : "empty";
              return (
                <button type="button" key={d.id}
                  className={styles.writingDraftTab}
                  aria-pressed={d.id === activeDraft.id}
                  onClick={() => setActiveDraft(d.id)}
                  title={d.parallelModel?.name}
                >
                  <strong>{d.parallelModel?.name}</strong>
                  <span className={status === "failed" ? styles.draftTabFailed : styles.hintLine}>
                    {t(`ai.panel.parallel.status.${status}`)}
                  </span>
                </button>
              );
            })}
          </div>
          {output && activeDraft.error && (
            <details className={styles.writingErrorDetails} key={`error-${activeDraft.id}`}>
              <summary>{t("ai.panel.parallel.errorDetails")}</summary>
              <div className={`${styles.writingErrorBody} with-scrollbar`}>
                <ErrorBlock message={activeDraft.error} onRetry={null} messages={lastMessages} />
              </div>
            </details>
          )}
          <div className={`${styles.writingReadingPane} with-scrollbar`} ref={parallelOutputRef} onScroll={onParallelOutputScroll}
            key={activeDraft.id} tabIndex={0} role="region" aria-label={activeDraft.parallelModel?.name}>
            {!output && activeDraft.error && <ErrorBlock
              message={activeDraft.error}
              onRetry={null}
              messages={lastMessages}
            />}
            {output ? (
              <div className={styles.writingProse}>
                {output}
                {resultRunning && <span className={styles.cursor}>▌</span>}
              </div>
            ) : !activeDraft.error && (
              <div className={styles.writingEmpty} role="status">
                {resultRunning && <span className={styles.spinner} />}
                {resultRunning
                  ? (retrievalProgress ? <RetrievalProgressText progress={retrievalProgress} /> : t("ai.panel.thinking"))
                  : t(activeDraft.stopped ? "ai.panel.parallel.status.stopped" : "ai.panel.parallel.status.empty")}
              </div>
            )}
            {activeDraft.truncated && !activeDraft.error && (
              <div className={styles.truncatedNotice}>{t("ai.panel.truncatedNotice")}</div>
            )}
          </div>
          <div className={styles.writingResultActions}>
            <div className={styles.writingDestination}>
              {sourceFilePath && <span className={styles.destination}>
                {t("ai.panel.parallel.destination", { file: basename(sourceFilePath), target: destination })}
              </span>}
              {!!adoptedModel && <span className={styles.hintLine} role="status">
                {t("ai.panel.parallel.adoptedModel", { model: adoptedModel })}
              </span>}
              {!adoptedModel && (outputMismatched && sourceFilePath ? (
                <span className={styles.truncatedNotice}>
                  {t("ai.panel.outputMismatched", { file: basename(sourceFilePath) })}
                </span>
              ) : !parallelTarget && (
                <span className={styles.truncatedNotice}>{t("ai.panel.parallelTargetUnavailable")}</span>
              ))}
            </div>
            {!adoptedModel && <button type="button" className={styles.btnPrimary} onClick={handleApply}
              disabled={!parallelTarget || !readyWritingDraft(activeDraft) || isSettingUp || batchRunning}>
              {t("ai.panel.parallel.adopt")}
            </button>}
          </div>
        </div>
      ) : <div className={styles.resultScroll}>
        {/* Injection transparency: what lore went into this run and why */}
        {loreReport && (
          <LoreReportSection
            report={loreReport}
            charsPerToken={charsPerToken}
            onRaiseBudget={raiseLoreBudget}
          />
        )}

        {/* Only while 本次任务都批准 is live. Keyed to the running task's own
            controller, which is exactly what aiTaskStore passed as the grant
            key — so the chip goes out by itself when the run ends. */}
        <AutoApproveChip owner={taskAbortController} />

        {/* Pending lore plans + manuscript edits + round-cap questions — the
            loop is blocked on these */}
        {(pendingPlans.length > 0 || pendingApprovals.length > 0
          || pendingTruncations.length > 0 || pendingRoundLimits.length > 0
          || pendingQuestions.length > 0) && (
          <div className={styles.approvals}>
            {pendingPlans.map((p) => (
              <PlanCard key={p.plan.id} item={p} />
            ))}
            {pendingApprovals.map((p) => (
              <ApprovalCard key={p.proposal.id} item={p} />
            ))}
            {pendingQuestions.map((p) => (
              <QuestionCard key={p.id} item={p} />
            ))}
            {pendingTruncations.map((p) => (
              <TruncationCard key={p.id} item={p} />
            ))}
            {pendingRoundLimits.map((p) => (
              <RoundLimitCard key={p.id} item={p} />
            ))}
          </div>
        )}

        {/* Execution log: run lifecycle, rounds, tool calls */}
        {(agentLog.length > 0 || error) && (
          <div className={styles.resultSection}>
            {agentLog.length > 0 && (
              <AgentLog
                log={agentLog}
                isRunning={resultRunning}
                liveOutputText={resultRunning ? output : undefined}
                onRetry={canRun ? handleRun : undefined}
                onSwitchModelRetry={canRun && !parallelModelIds ? switchModelAndRetry : undefined}
                errorExtra={lastMessages && lastMessages.length > 0 ? <ErrorPromptAction messages={lastMessages} /> : undefined}
              />
            )}
            {/* Band ④ — the plan, when the agent split the work. Read off
                disk (see TaskPanel.tsx), so it also shows a task resumed
                from an earlier session. */}
            <TaskPanel
              projectPath={projectPath}
              taskId={taskWorkspace?.taskId}
              revision={taskDocRevision([agentLog])}
              tokens={sumTokens([agentLog])}
            />
            {error && !agentLog.some((e) => e.kind === "run-error") && (
              <ErrorBlock
                message={error}
                onRetry={canRun ? handleRun : null}
                onSwitchModel={parallelModelIds ? undefined : switchModelAndRetry}
                messages={lastMessages}
              />
            )}
          </div>
        )}

        {/* Waiting for the first token */}
        {resultRunning && !output && (Boolean(retrievalProgress) || agentLog.length === 0) && (
          <div className={styles.thinking}>
            <span className={styles.spinner} />
            {retrievalProgress ? <RetrievalProgressText progress={retrievalProgress} /> : t("ai.panel.thinking")}
          </div>
        )}

        {/* Result */}
        <div className={`${styles.resultSection} ${styles.resultSectionGrow}`}>
          <SectionHead
            label={t("ai.panel.resultSection", { defaultValue: "结果" })}
            action={output ? (
              <span className={styles.resultActions}>
                <button className={styles.btnSecondary} disabled={writingBusy} onClick={clearIdleOutput}>
                  {t("ai.panel.clear")}
                </button>
                <button
                  className={styles.btnPrimary}
                  onClick={handleApply}
                  disabled={outputMismatched || isSettingUp || batchRunning}
                  title={outputMismatched ? t("ai.panel.outputMismatchedTitle") : undefined}
                >
                  {replaceRange ? t("ai.panel.replaceSelection") : t("ai.panel.insertToDoc")}
                </button>
              </span>
            ) : undefined}
          />
          {drafts.length === 1 && <ModelGroupResponse log={agentLog} running={isRunning} />}
          {/* Draft tabs — only when there is a choice to make. A single-draft
              run keeps the pane exactly as it was. */}
          {drafts.length > 1 && (
            <div className={styles.draftTabs} role="tablist">
              {drafts.map((d) => (
                <button
                  key={d.id}
                  role="tab"
                  aria-selected={d.id === activeDraft?.id}
                  className={`${styles.draftTab} ${d.id === activeDraft?.id ? styles.draftTabActive : ""} ${d.error ? styles.draftTabFailed : ""}`}
                  onClick={() => setActiveDraft(d.id)}
                  title={d.error ?? undefined}
                >
                  {t("ai.panel.draftLabel", { n: d.index, defaultValue: `版本 ${d.index}` })}
                  {/* Per-draft state, because they finish at different times and
                      an empty tab is otherwise indistinguishable from a failed one. */}
                  {d.error ? (
                    <span className={styles.draftTabMark}>!</span>
                  ) : !d.done ? (
                    <span className={styles.draftSpinner} />
                  ) : null}
                </button>
              ))}
            </div>
          )}
          {(() => {
            const singleDraftErrorInLog = drafts.length === 1 && agentLog.some((e) => e.kind === "run-error");
            return (
              <>
                {activeDraft?.error && !singleDraftErrorInLog && (
                  <ErrorBlock
                    key={activeDraft.id}
                    message={activeDraft.error}
                    onRetry={canRun ? handleRun : null}
                    onSwitchModel={parallelModelIds ? undefined : switchModelAndRetry}
                    messages={lastMessages}
                  />
                )}
                {(!activeDraft?.error || singleDraftErrorInLog) && (output ? (
                  <div className={styles.output} ref={outputRef} key={activeDraft?.id}>
                    {output}
                    {resultRunning && !activeDraft?.done && <span className={styles.cursor}>▌</span>}
                  </div>
                ) : (
                  <div className={styles.resultEmpty}>
                    <span>{t("ai.panel.resultsPlaceholder")}</span>
                    <span className={styles.resultEmptySub}>
                      {t("ai.panel.resultsPlaceholderSub", {
                        defaultValue: "可对比、替换或插入到文档",
                      })}
                    </span>
                  </div>
                ))}
              </>
            );
          })()}
        </div>

        {/* The model hit its max-output length rather than finishing on its
            own — the text above is real, but may stop mid-thought. */}
        {activeDraft?.truncated && !activeDraft.error && (
          <div className={styles.truncatedNotice}>{t("ai.panel.truncatedNotice")}</div>
        )}

        {/* This result was generated against a different document than the
            one now open — applying it here would splice one chapter's
            output into another. Switch back to insert it. */}
        {outputMismatched && sourceFilePath && !adoptedModel && (
          <div className={styles.truncatedNotice}>
            {t("ai.panel.outputMismatched", { file: basename(sourceFilePath) })}
          </div>
        )}
        {/* Token usage for the finished run */}
        {usage && hasResults && (
          <div className={styles.usageBar}>
            <span>{t("ai.panel.inputTokens", { tokens: usage.inputTokens.toLocaleString() })}</span>
            <span>{t("ai.panel.outputTokens", { tokens: usage.outputTokens.toLocaleString() })}</span>
            <span>≈ ${usage.cost.toFixed(5)}</span>
          </div>
        )}
      </div>}
    </>
  );
}
