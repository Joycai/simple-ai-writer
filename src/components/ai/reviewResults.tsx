import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useActiveChatModel } from "./useActiveChatModel";
import { CheckCircle2, ChevronDown, ChevronUp, Crosshair } from "lucide-react";
import { useTerms, useProjectStore } from "../../stores/projectStore";
import { useAppStore } from "../../stores/appStore";
import { useAgentStore } from "../../stores/agentStore";
import { useLoreStore } from "../../stores/loreStore";
import { useEditorStore } from "../../stores/editorStore";
import { openIssues, reportMatchesOpenDocument, useConsistencyStore } from "../../stores/consistencyStore";
import {
  locateIssue,
  textNearAnchor,
  type ConsistencyIssue,
  type ConsistencyPass,
  type ConsistencyReport,
  type WindowOutcome,
} from "../../lib/consistency/model";
import { coverageOf } from "../../lib/consistency/merge";
import { MAX_WINDOWS } from "../../lib/consistency/budget";
import { resolveReviewScope } from "../../lib/consistency/scope";
import { categoryLabel, findCategory } from "../../lib/profile";
import { baseName, isSamePath } from "../../lib/paths";
import { MOD_KEY } from "../../lib/platform";
import { TaskPanel } from "./TaskPanel";
import { RoundLimitCard } from "./RoundLimitCard";
import { taskDocRevision } from "../../lib/agent/logModel";
import { AgentLog } from "./AgentLog";
import { CapabilityMenu } from "./CapabilityMenu";
import { ForecastRing } from "./ForecastRing";
import { GenerateDialog } from "./GenerateDialog";
import { ReasoningControls } from "./ReasoningControls";
import styles from "./ConsistencyCheck.module.css";
import { formatClock, formatDuration, formatChars, formatTokens } from "./reviewFormat";
import { entityByDir, ALL, TIMELINE, useScopeLabel, useReviewForecast, Allocation } from "./reviewScope";

// ─── Running ──────────────────────────────────────────────────────────────────

function windowsHeadline(windows: WindowOutcome[], t: (k: string, o: Record<string, unknown>) => string): string | undefined {
  if (windows.length <= 1) return undefined;
  const running = windows.filter((w) => w.status === "running").length;
  const done = windows.filter((w) => w.status === "done").length;
  const pending = windows.filter((w) => w.status === "pending").length;
  const failed = windows.filter((w) => w.status === "failed").length;
  const parts = [
    t("ai.consistency.headRunning", { defaultValue: "{{k}}/{{n}} 段核对中", k: running, n: windows.length }),
    t("ai.consistency.headDone", { defaultValue: "{{n}} 完成", n: done }),
    pending > 0 ? t("ai.consistency.headPending", { defaultValue: "{{n}} 等待", n: pending }) : "",
    failed > 0 ? t("ai.consistency.headFailed", { defaultValue: "{{n}} 失败", n: failed }) : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

/** Shared agent plan/progress and decision cards, scoped to each review window. */
export function ReviewAgentProgress() {
  const { t } = useTranslation();
  const windows = useConsistencyStore((s) => s.windows);
  const log = useConsistencyStore((s) => s.log);
  const pending = useAgentStore((s) => s.pendingRoundLimits);
  return <>
    {windows.length > 0 && <div className={styles.coverageLine}>{t("ai.consistency.windowsDone", { k: windows.filter(w => w.status === "done").length, n: windows.length })}</div>}
    {windows.map((window) => {
      const events = log.filter((e) => e.parentStep === window.logParent);
      const cards = pending.filter((p) => p.surface === `consistency:${window.index}`);
      return <div key={window.index} className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionLabel}>{t("ai.consistency.windowN", { k: window.index + 1 })}</span>
          <span className={styles.sectionRule} />
          {window.roundBudget && <span className={styles.stats}>{t("ai.consistency.agentRounds", {
            defaultValue: "第 {{used}} / {{budget}} 轮", used: window.rounds, budget: window.roundBudget,
          })}</span>}
        </div>
        <TaskPanel projectPath={window.taskProjectPath ?? null} taskId={window.taskId}
          revision={taskDocRevision([events])} tokens={{ input: window.inputTokens, output: window.outputTokens, subInput: 0, subOutput: 0 }} showCurrentStep />
        {cards.length > 0 && (
          <div className={styles.approvals}>
            {cards.map((item) => <RoundLimitCard key={item.id} item={item}
              description={t("ai.consistency.roundBudget", {
                defaultValue: "本段已使用 {{n}} 轮取证。继续将追加 {{extra}} 轮；提交现有结果将停止取证，保留最多 3 轮用于记录结果和更新计划。",
                n: item.roundsUsed, extra: item.extension,
              })}
              finishLabel={t("ai.consistency.submitResults", { defaultValue: "提交现有结果" })}
              onStop={() => useConsistencyStore.getState().abort()} />)}
          </div>
        )}
      </div>;
    })}
  </>;
}

export function RunningBody({ elapsedMs }: { elapsedMs: number }) {
  const { t } = useTranslation();
  const log = useConsistencyStore((s) => s.log);
  const windows = useConsistencyStore((s) => s.windows);
  const issues = useConsistencyStore((s) => s.liveIssues);
  const passes = useConsistencyStore((s) => s.livePasses);
  const content = useEditorStore((s) => s.content);
  const conflicts = issues.filter((i) => i.severity === "conflict").length;

  return (
    <>
      {log.length > 0 && (
        <AgentLog
          log={log}
          isRunning
          headline={windowsHeadline(windows, t as never)}
          subRunsLabel={t("ai.consistency.segments", { defaultValue: "段" })}
        />
      )}

      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionLabel}>{t("ai.consistency.findings", { defaultValue: "发现" })}</span>
          <span className={styles.sectionRule} />
          <span className={styles.stats} style={{ fontSize: 11 }}>
            {t("ai.consistency.liveCount", { defaultValue: "已记" })} <span className={styles.count}>{issues.length + passes.length}</span> {t("ai.consistency.items", { defaultValue: "项" })} ·{" "}
            <span className={`${styles.count} ${styles.countConflict}`}>{conflicts}</span> {t("ai.consistency.sevConflict", { defaultValue: "冲突" })} ·{" "}
            <span className={`${styles.count} ${styles.countWarning}`}>{issues.length - conflicts}</span> {t("ai.consistency.sevWarning", { defaultValue: "提醒" })} ·{" "}
            <span className={`${styles.count} ${styles.countPass}`}>{passes.length}</span> {t("ai.consistency.passWord", { defaultValue: "通过" })} · {formatClock(elapsedMs)}
          </span>
        </div>
        <div className={styles.issueList}>
          {issues.map((issue) => (
            <IssueCard key={issue.id} issue={issue} docText={content} actionable={false} live />
          ))}
          {passes.map((p, i) => <PassRow key={`${p.label}-${i}`} pass={p} />)}
        </div>
      </div>
    </>
  );
}

function PassRow({ pass }: { pass: ConsistencyPass }) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const cat = pass.entityDirPath ? entityByDir(useLoreStore.getState().index, pass.entityDirPath)?.category : undefined;
  const catDef = cat ? findCategory(cat) : null;
  return (
    <div className={styles.passRow}>
      <span className={styles.countPass}>{t("ai.consistency.passWord", { defaultValue: "通过" })}</span>
      <b>{pass.label}</b>
      {catDef && <span>· {categoryLabel(catDef, isZh)}</span>}
      {pass.entityName && <span>· {pass.entityName}</span>}
      {pass.line && <span className={styles.issueLine}>L{pass.line}</span>}
    </div>
  );
}

// ─── Report ───────────────────────────────────────────────────────────────────

export function ReportBody({ report, docText, openFilePath, selected, onSelect }: {
  report: ConsistencyReport; docText: string; openFilePath: string;
  selected: string[]; onSelect: (id: string, checked: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = useTerms();
  const setMainView = useAppStore((s) => s.setMainView);
  const openDetail = useLoreStore((s) => s.openDetail);
  const setActiveFilePath = useProjectStore((s) => s.setActiveFilePath);
  const ignored = useConsistencyStore((s) => s.ignored);
  const applied = useConsistencyStore((s) => s.applied);
  const log = useConsistencyStore((s) => s.log);
  const ignore = useConsistencyStore((s) => s.ignore);
  const unignore = useConsistencyStore((s) => s.unignore);
  const apply = useConsistencyStore((s) => s.apply);
  const undoApply = useConsistencyStore((s) => s.undoApply);
  const remove = useConsistencyStore((s) => s.remove);
  const locate = useConsistencyStore((s) => s.locate);
  const locateNear = useConsistencyStore((s) => s.locateNear);
  const rerunWindow = useConsistencyStore((s) => s.rerunWindow);
  const resume = useConsistencyStore((s) => s.resume);
  const scan = useConsistencyStore((s) => s.scan);

  const [filter, setFilter] = useState<string>(ALL);
  const [showPassed, setShowPassed] = useState(false);

  const open = useMemo(() => openIssues(report.issues, ignored, applied), [report, ignored, applied]);
  const onTarget = isSamePath(report.filePath, openFilePath);

  const label = useCallback((id: string): string => {
    if (id === TIMELINE) return t("ai.consistency.filter.time", { defaultValue: "时序" });
    const cat = findCategory(id);
    return cat ? categoryLabel(cat, isZh) : id;
  }, [t, isZh]);

  const filters = useMemo(() => {
    const seen: string[] = [];
    for (const issue of open) if (!seen.includes(issue.category)) seen.push(issue.category);
    return [ALL, ...seen];
  }, [open]);
  const visible = filter === ALL ? open : open.filter((i) => i.category === filter);

  const conflicts = report.issues.filter((i) => i.severity === "conflict").length;
  const warnings = report.issues.length - conflicts;
  const doneWindows = report.windows.filter((w) => w.status === "done");
  const failedWindows = report.windows.filter((w) => w.status === "failed" || w.status === "incomplete");
  const notDone = report.windows.filter((w) => w.status !== "done");
  const coverage = coverageOf(report.windows, report.docChars, report.uncheckedFrom);
  const rounds = report.windows.reduce((n, w) => n + w.rounds, 0);
  const tokens = report.windows.reduce((n, w) => n + w.inputTokens + w.outputTokens, 0);
  const allChecked = notDone.length === 0 && report.uncheckedFrom === null;
  const lastAborted = report.aborted ? report.windows.find((w) => w.status === "aborted" || w.status === "pending") : undefined;

  const goToEntity = (dirPath: string) => { openDetail(dirPath); setMainView("lore-wall"); };
  const { first: scopeFirst, more: scopeMore } = useScopeLabel(report.scope);

  const resolvedIgnored = report.issues.filter((i) => ignored.has(i.id));
  const resolvedApplied = report.issues.filter((i) => applied.has(i.id));

  return (
    <>
      {/* ── Report head ── */}
      <div className={styles.reportHead}>
        <div className={styles.stats}>
          {report.emptyRun ? (
            <>
              <span className={styles.statsNum}>0</span>
              <span>{t("ai.consistency.checkedWord", { defaultValue: "项核对" })} · {t("ai.consistency.emptyStat", { defaultValue: "模型没有记录任何一项" })} · {formatDuration(report.durationMs)}</span>
            </>
          ) : (
            <>
              <span className={styles.statsNum}>{report.checkedCount}</span>
              <span>{t("ai.consistency.checkedWord", { defaultValue: "项核对" })} ·</span>
              <span className={`${styles.statsNum} ${styles.countConflict}`}>{conflicts}</span>
              <span>{t("ai.consistency.sevConflict", { defaultValue: "冲突" })} ·</span>
              <span className={`${styles.statsNum} ${styles.countWarning}`}>{warnings}</span>
              <span>{t("ai.consistency.sevWarning", { defaultValue: "提醒" })} ·</span>
              <span className={`${styles.statsNum} ${styles.countPass}`}>{report.passed.length}</span>
              <span>{t("ai.consistency.consistentWord", { defaultValue: "一致" })}</span>
              {report.uncheckedFrom !== null && (
                <span className={styles.statsTail}>
                  · {t("ai.consistency.tailUnchecked", { defaultValue: "后 {{n}} 字未核对", n: formatChars(report.docChars - report.uncheckedFrom) })}
                </span>
              )}
              {failedWindows.map((w) => (
                <span key={w.index} className={styles.statsTail}>
                  · {t("ai.consistency.windowNotChecked", { defaultValue: "第 {{k}} 段没查", k: w.index + 1 })}
                </span>
              ))}
              {report.aborted && (
                <span className={styles.statsTail}>
                  · {t("ai.consistency.stoppedAt", {
                    defaultValue: "查到第 {{k}}/{{n}} 段时停止",
                    k: (lastAborted?.index ?? report.windows.length - 1) + 1,
                    n: report.windows.length,
                  })}
                </span>
              )}
              <span>· {formatDuration(report.durationMs)}</span>
            </>
          )}
        </div>

        <div className={styles.reportDoc}>
          <b>{baseName(report.filePath ?? "")}</b>
          <span>{t("ai.consistency.docChars", { defaultValue: "{{n}} 字", n: formatChars(report.docChars) })}</span>
          <span className={styles.spacer} />
          <span>
            <span className={styles.settingsKey}>{t("ai.consistency.range", { defaultValue: "范围" })}</span>{" "}
            {scopeFirst}{scopeMore > 0 ? ` ＋${scopeMore}` : ""}
            {" · "}
            <span className={styles.settingsKey}>{t("ai.consistency.focus", { defaultValue: "重点" })}</span>{" "}
            {report.focus.trim() || t("ai.consistency.focusNoneShort", { defaultValue: "无" })}
          </span>
        </div>

        <div className={styles.coverage} title={t("ai.consistency.coverageTitle", { defaultValue: "实心＝核对过 · 斜纹＝没查 · 方块＝失败" })}>
          {coverage.spans.map((s, i) => (
            <span
              key={i}
              className={`${styles.coverageSeg} ${styles[`coverage_${s.status}`]}`}
              style={{ flexGrow: Math.max(1, s.to - s.from) }}
            />
          ))}
        </div>
        <div className={styles.coverageLine}>
          <span>
            {allChecked
              ? t("ai.consistency.coverageAll", { defaultValue: "{{n}}/{{n}} 段 · 全文已核对", n: report.windows.length })
              : t("ai.consistency.coveragePart", { defaultValue: "{{k}}/{{n}} 段", k: doneWindows.length, n: report.windows.length })}
          </span>
          {report.uncheckedFrom !== null && !report.aborted && (
            <span>
              {t("ai.consistency.coverageChecked", { defaultValue: "前 {{n}} 字已核对", n: formatChars(report.uncheckedFrom) })}
            </span>
          )}
          <span className={styles.spacer} />
          <span>{t("ai.consistency.roundsTokens", { defaultValue: "{{r}} 轮 · {{tk}} tk", r: rounds, tk: formatTokens(tokens) })}</span>
        </div>

        {report.emptyRun && (
          <div className={styles.emptyRun}>
            <div className={styles.emptyRunText}>
              {t("ai.consistency.emptyRunText", {
                defaultValue: "本次没有有效的核对记录，不能判定{{doc}}与{{entry}}一致。可能尚未提交结果，或提交未通过校验；请查看日志后重试。",
                doc: terms.doc, entry: terms.entry,
              })}
            </div>
            <div className={styles.emptyRunActions}>
              <button className={styles.btnSecondary} onClick={() => void scan()}>
                {t("ai.consistency.retry", { defaultValue: "重试" })}
              </button>
            </div>
          </div>
        )}

        {failedWindows.map((w) => (
          <div key={w.index} className={styles.failedLine}>
            <b>{t("ai.consistency.windowN", { defaultValue: "第 {{k}} 段", k: w.index + 1 })}</b>
            <span>
              {w.error ?? (w.status === "incomplete"
                ? t("ai.consistency.incomplete", { defaultValue: "结果提交未完成，已记录的结果已保留" })
                : t("ai.consistency.failedWord", { defaultValue: "失败" }))} · {t("ai.consistency.windowRange", {
                defaultValue: "第 {{from}}–{{to}} 字未完成核对", from: formatChars(w.from + 1), to: formatChars(w.to),
              })}
            </span>
            <span className={styles.spacer} />
            <button className={`${styles.btnSecondary} ${styles.btnSmall}`} onClick={() => void rerunWindow(w.index)}>
              {t("ai.consistency.rerunWindow", { defaultValue: "重跑第 {{k}} 段", k: w.index + 1 })}
            </button>
          </div>
        ))}

        {(report.aborted || (report.uncheckedFrom !== null && failedWindows.length === 0)) && !report.emptyRun && (
          <div>
            <button className={styles.linkBtn} onClick={() => void resume()}>
              {report.aborted
                ? t("ai.consistency.resumeFromStop", { defaultValue: "从停下的地方继续 →" })
                : t("ai.consistency.resumeFromCap", { defaultValue: "从第 {{n}} 字起 · 再跑一次 →", n: formatChars((report.uncheckedFrom ?? 0) + 1) })}
            </button>
          </div>
        )}

        {!report.emptyRun && doneWindows.some((w) => w.summary) && (
          <div className={styles.summary}>
            {doneWindows.filter((w) => w.summary).map((w) => (
              <div key={w.index} className={styles.summaryRow}>
                {report.windows.length > 1 && (
                  <span className={styles.summaryTag}>{t("ai.consistency.windowN", { defaultValue: "第 {{k}} 段", k: w.index + 1 })}</span>
                )}
                <span>{w.summary}</span>
              </div>
            ))}
          </div>
        )}

        {log.length > 0 && (
          <AgentLog
            log={log}
            isRunning={false}
            subRunsLabel={t("ai.consistency.segments", { defaultValue: "段" })}
            onRetry={() => void scan()}
          />
        )}
      </div>

      {!onTarget && (
        <div className={styles.readonlyBar}>
          {t("ai.consistency.readonlyLead", { defaultValue: "这份检查针对的是" })} <b>{baseName(report.filePath ?? "")}</b>
          <span className={styles.spacer} />
          {report.filePath && (
            <button
              className={styles.linkBtn}
              onClick={() => {
                // The editor only loads files while it is the visible view
                // (see CommandPalette.openDocument for the same two steps).
                setActiveFilePath(report.filePath!);
                setMainView("editor");
              }}
            >
              {t("ai.consistency.openIt", { defaultValue: "打开它 →" })}
            </button>
          )}
          <button className={styles.linkBtn} onClick={() => void scan()}>
            {t("ai.consistency.checkCurrent", { defaultValue: "核对当前{{doc}}", doc: terms.doc })}
          </button>
        </div>
      )}

      {/* ── Filters + cards ── */}
      {!report.emptyRun && open.length > 0 && (
        <div className={styles.filterTabs}>
          {filters.map((f) => {
            const n = f === ALL ? open.length : open.filter((i) => i.category === f).length;
            return (
              <button
                key={f}
                className={`${styles.filterTab} ${filter === f ? styles.filterTabActive : ""}`}
                onClick={() => setFilter(f)}
              >
                {f === ALL ? t("ai.consistency.filter.all", { defaultValue: "全部" }) : label(f)}
                {n > 0 && <span className={styles.filterTabBadge}>{n}</span>}
              </button>
            );
          })}
        </div>
      )}

      {!report.emptyRun && (
        <div className={styles.issueList}>
          {visible.map((issue) => (
            <IssueCard
              key={issue.id}
              issue={issue}
              docText={docText}
              actionable={onTarget}
              selected={selected.includes(issue.id)} onSelect={checked => onSelect(issue.id, checked)}
              showWindow={report.windows.length > 1}
              onLocate={() => locate(issue.id)}
              onLocateNear={() => locateNear(issue.id)}
              onApply={() => apply(issue.id)}
              onIgnore={() => ignore(issue.id)}
              onRemove={() => remove(issue.id)}
              onOpenEntity={issue.entityDirPath ? () => goToEntity(issue.entityDirPath!) : undefined}
            />
          ))}
          {open.length === 0 && (
            <div className={styles.emptyState} style={{ padding: "28px 24px" }}>
              <CheckCircle2 size={32} strokeWidth={1.2} color={report.passed.length > 0 ? "var(--color-success)" : "var(--color-text-hint)"} />
              <div className={styles.emptyTitle}>
                {report.issues.length === 0
                  ? report.passed.length > 0
                    ? t("ai.consistency.allClear", { defaultValue: "没有发现冲突" })
                    : t("ai.consistency.nothingRecorded", { defaultValue: "没有记录到任何一项" })
                  : t("ai.consistency.allHandled", { defaultValue: "本轮的卡都已处理" })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Resolved rows ── */}
      {(resolvedIgnored.length > 0 || resolvedApplied.length > 0) && (
        <div className={styles.resolved}>
          {resolvedApplied.map((issue) => (
            <div key={issue.id} className={styles.resolvedRow}>
              <span className={styles.resolvedTag}>{t("ai.consistency.appliedTag", { defaultValue: "已应用" })}</span>
              <span className={styles.resolvedTitle}>{issue.title}</span>
              {issue.suggestion && (
                <span>「<span className={styles.replaceFrom}>{issue.quote}</span>」→「<span className={styles.replaceTo}>{issue.suggestion}</span>」</span>
              )}
              {issue.line && <span className={styles.issueLine}>L{issue.line}</span>}
              <span className={styles.spacer} />
              <button className={styles.linkBtn} disabled={!onTarget} onClick={() => undoApply(issue.id)}>
                {t("ai.consistency.undo", { defaultValue: "撤销" })}
              </button>
            </div>
          ))}
          {resolvedIgnored.map((issue) => (
            <div key={issue.id} className={styles.resolvedRow}>
              <span className={styles.resolvedTag}>{t("ai.consistency.ignoredTag", { defaultValue: "已忽略" })}</span>
              <span className={styles.resolvedTitle}>{issue.title}</span>
              <span>{label(issue.category)}{issue.entityName ? ` · ${issue.entityName}` : ""}</span>
              {issue.line && <span className={styles.issueLine}>L{issue.line}</span>}
              <span className={styles.spacer} />
              <button className={styles.linkBtn} onClick={() => unignore(issue.id)}>
                {t("ai.consistency.undo", { defaultValue: "撤销" })}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* ── 已通过 — reassurance, not work; expanding it audits the reach ── */}
      {report.passed.length > 0 && (
        <div className={styles.passSummary}>
          <button className={styles.passToggle} onClick={() => setShowPassed((v) => !v)} aria-expanded={showPassed}>
            <span className={styles.passCheck}><CheckCircle2 size={13} strokeWidth={2} /></span>
            <span className={styles.passLabel}>
              {t("ai.consistency.passedTitle", { defaultValue: "已通过 {{n}} 项", n: report.passed.length })}
            </span>
            {!showPassed && <span className={styles.passList}>{report.passed.map((p) => p.label).join(" · ")}</span>}
            <span className={styles.spacer} />
            {showPassed ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
          {showPassed && (
            <div className={styles.passItems}>
              {report.passed.map((p, i) => (
                <span key={`${p.label}-${i}`} className={styles.passItem}>
                  {p.entityName ? <><b>{p.entityName}</b> · {p.label}</> : <b>{p.label}</b>}
                  {p.line && <span className={styles.issueLine}>L{p.line}</span>}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ─── Card ─────────────────────────────────────────────────────────────────────

function IssueCard({
  issue, docText, actionable, live = false, showWindow = false, selected, onSelect,
  onLocate, onLocateNear, onApply, onIgnore, onRemove, onOpenEntity,
}: {
  issue: ConsistencyIssue;
  selected?: boolean;
  onSelect?: (checked: boolean) => void;
  docText: string;
  /** False once the author has moved to another document — read-only then. */
  actionable: boolean;
  /** In the findings stream during a run: no buttons yet. */
  live?: boolean;
  showWindow?: boolean;
  onLocate?: () => void;
  onLocateNear?: () => void;
  onApply?: () => boolean;
  onIgnore?: () => void;
  onRemove?: () => void;
  onOpenEntity?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = useTerms();
  // Re-checked against the live text on every render: the author edits while
  // working the list, and a button that silently no-ops is worse than one that
  // isn't offered.
  const located = useMemo(() => locateIssue(docText, issue) !== null, [docText, issue]);
  const gone = actionable && !located;
  const conflict = issue.severity === "conflict";
  const cat = findCategory(issue.category);
  const catLabel = issue.category === TIMELINE
    ? t("ai.consistency.filter.time", { defaultValue: "时序" })
    : cat ? categoryLabel(cat, isZh) : issue.category;
  const near = gone ? textNearAnchor(docText, issue) : null;

  return (
    <div className={`${styles.issue} ${gone ? styles.issueGone : conflict ? styles.issueConflict : styles.issueWarning} ${!actionable && !live ? styles.issueReadonly : ""}`}>
      <div className={styles.issueHead}>
        {onSelect && issue.suggestion && <input type="checkbox" aria-label={t("ai.consistency.workspace.select", { title: issue.title })}
          disabled={!actionable || gone} checked={!!selected} onChange={e => onSelect(e.target.checked)} />}
        <span className={`${styles.sev} ${gone ? styles.sevGone : conflict ? styles.sevConflict : styles.sevWarning}`}>
          {conflict ? t("ai.consistency.sevConflict", { defaultValue: "冲突" }) : t("ai.consistency.sevWarning", { defaultValue: "提醒" })}
        </span>
        <span className={styles.issueTitle}>{issue.title}</span>
        <span className={styles.issueMeta}>
          {catLabel}{issue.entityName ? <> · <b>{issue.entityName}</b></> : null}
        </span>
        <span className={styles.issueLine}>
          {showWindow && issue.window !== undefined ? `${t("ai.consistency.windowN", { defaultValue: "第 {{k}} 段", k: issue.window + 1 })} · ` : ""}
          {gone
            ? t("ai.consistency.wasAtLine", { defaultValue: "曾在 L{{n}}", n: issue.line ?? "?" })
            : issue.line ? `L${issue.line}` : ""}
        </span>
      </div>

      <div className={styles.row}>
        <span className={styles.rowLabel}>{t("ai.consistency.rowCurrent", { defaultValue: "本文" })}</span>
        <span className={styles.rowText}>
          {gone
            ? <span className={styles.quoteGone}>{issue.quote}</span>
            : <span className={conflict ? styles.quoteMark : styles.quoteMarkWarn}>{issue.quote}</span>}
        </span>
      </div>
      {issue.reference && (
        <div className={styles.row}>
          <span className={styles.rowLabel}>{terms.kb}</span>
          <span className={styles.rowRef}>
            {issue.entityName && <><b>{issue.entityName}</b> · </>}{issue.reference}
          </span>
        </div>
      )}
      {issue.suggestion && !gone && (
        <div className={styles.row}>
          <span className={styles.rowLabel}>{t("ai.consistency.rowSuggested", { defaultValue: "建议" })}</span>
          <span className={styles.rowSuggest}>
            「<span className={styles.replaceFrom}>{issue.quote}</span>」→「<span className={styles.replaceTo}>{issue.suggestion}</span>」
          </span>
        </div>
      )}

      {gone && (
        <div className={styles.goneNote}>
          {t("ai.consistency.quoteGoneLead", { defaultValue: "这句原文已找不到——核对之后你改过它。" })}
          {near && <> {t("ai.consistency.quoteGoneNear", { defaultValue: "附近现在是「" })}<b>{near}</b>」。</>}
        </div>
      )}

      {!live && (
        <div className={styles.actions}>
          {gone ? (
            <>
              {onLocateNear && (
                <button className={styles.linkBtn} onClick={onLocateNear}>
                  <Crosshair size={10} strokeWidth={1.8} /> {t("ai.consistency.jumpNear", { defaultValue: "跳到附近 ↗" })}
                </button>
              )}
              <span className={styles.spacer} />
              <button className={styles.btnGhost} onClick={onRemove}>{t("ai.consistency.remove", { defaultValue: "移除" })}</button>
            </>
          ) : (
            <>
              {issue.suggestion && (
                <button className={actionable ? styles.btnPrimary : styles.btnSecondary} disabled={!actionable} onClick={onApply}>
                  {t("ai.consistency.applyOne", { defaultValue: "应用建议" })}
                </button>
              )}
              <button className={styles.btnGhost} disabled={!actionable} onClick={onIgnore}>
                {t("ai.consistency.ignoreOne", { defaultValue: "忽略 · 这是有意为之" })}
              </button>
              {onOpenEntity && (
                <button className={styles.btnSecondary} onClick={onOpenEntity}>
                  {t("ai.consistency.updateLore", { defaultValue: "更新{{entry}}", entry: terms.entry })}
                </button>
              )}
              <span className={styles.spacer} />
              <button className={styles.linkBtn} disabled={!actionable} onClick={onLocate}>
                <Crosshair size={10} strokeWidth={1.8} /> {t("ai.consistency.jumpToText", { defaultValue: "跳到原文" })} ↗
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Footer ───────────────────────────────────────────────────────────────────

export function ExecutionFooter({ phase, elapsedMs, docText }: { phase: "before" | "running" | "done"; elapsedMs: number; docText: string }) {
  const { t } = useTranslation();
  const scope = useConsistencyStore(s => s.scope);
  const index = useLoreStore(s => s.index);
  const declared = useProjectStore(s => s.collections);
  const scan = useConsistencyStore(s => s.scan);
  const abort = useConsistencyStore(s => s.abort);
  const activeModel = useActiveChatModel();
  const windows = useConsistencyStore(s => s.windows);
  const resolved = useMemo(() => resolveReviewScope(scope, index, declared).effective, [scope, index, declared]);
  const plan = useReviewForecast(docText, resolved);
  const [details, setDetails] = useState(false);
  const running = phase === "running";
  const totalInput = windows.reduce((sum, w) => sum + w.inputTokens, 0);
  const totalOutput = windows.reduce((sum, w) => sum + w.outputTokens, 0);
  return <footer className={styles.executionFooter}>
    <div className={styles.modelControls}>
      <div className={styles.forecastControl}>
        <ForecastRing segments={plan.assumed ? null : plan.segments} open={details} onClick={() => setDetails(true)}
          label={`${t("ai.consistency.forecastInput")} · ${formatTokens(plan.perWindowTokens)} / ${formatTokens(plan.ceilingTokens)} tk`} />
        <span className={styles.footerMeta}>{t("ai.consistency.forecastInput")}<br/><b>{formatTokens(plan.perWindowTokens)} tk</b></span>
      </div>
      <fieldset disabled={running} className={styles.runtimeControls}><ReasoningControls variant="compact" /></fieldset>
    </div>
    <fieldset disabled={running} className={styles.capabilityControl}><CapabilityMenu variant="panel" /></fieldset>
    {plan.uncheckedChars > 0 && <p className={styles.settingsWarn}>{t("ai.consistency.allocCapNote", { max: MAX_WINDOWS, n: formatChars(plan.uncheckedChars) })}</p>}
    {running && <span className={styles.runningNote}>{t("ai.consistency.runningNote")} · {formatClock(elapsedMs)}</span>}
    <button className={styles.btnPrimary} disabled={!running && (!activeModel || !docText.trim())}
      onClick={() => running ? abort() : void scan()}>
      {running ? t("ai.consistency.workspace.stop") : t(phase === "before" ? "ai.consistency.run" : "ai.consistency.rerun")}
      <span className={styles.kbd}>{running ? "Esc" : `${MOD_KEY}↵`}</span>
    </button>
    {details && <GenerateDialog title={t("ai.panel.contextAllocation")} onClose={() => setDetails(false)}>
      <p className={styles.hint}>{t("ai.consistency.workspace.forecastNote")}</p>
      <Allocation plan={plan} docChars={docText.length} />
      {windows.length > 0 && <p className={styles.hint}>{t("ai.consistency.workspace.usage", { input: formatTokens(totalInput), output: formatTokens(totalOutput) })}</p>}
    </GenerateDialog>}
  </footer>;
}

export function ResultFooter({ selected, onApplied }: { selected: string[]; onApplied: () => void }) {
  const { t } = useTranslation();
  const report = useConsistencyStore(s => s.report);
  const scanning = useConsistencyStore(s => s.isScanning);
  const ignored = useConsistencyStore(s => s.ignored);
  const applied = useConsistencyStore(s => s.applied);
  const content = useEditorStore(s => s.content);
  // Subscribe to navigation as well as edits; the helper reads both stores.
  useEditorStore(s => s.filePath);
  useProjectStore(s => s.projectPath);
  const onTarget = reportMatchesOpenDocument(report);
  const eligible = report && !scanning && onTarget ? openIssues(report.issues, ignored, applied)
    .filter(issue => selected.includes(issue.id) && issue.suggestion && locateIssue(content, issue) !== null) : [];
  return <footer className={styles.footer}>
    <span className={styles.footerHint}>{t(scanning ? "ai.consistency.workspace.updating" : "ai.consistency.workspace.selected", { n: eligible.length })}</span>
    <button className={styles.btnPrimary} disabled={!eligible.length} onClick={() => {
      useConsistencyStore.getState().applyAll(eligible.map(issue => issue.id)); onApplied();
    }}>{t("ai.consistency.workspace.applySelected", { n: eligible.length })}</button>
  </footer>;
}
