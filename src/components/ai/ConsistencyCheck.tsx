/** Consistency workspace: stable configuration, live progress and review results. */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2 } from "lucide-react";
import { useTerms, useProjectStore } from "../../stores/projectStore";
import { useEditorStore } from "../../stores/editorStore";
import { useConsistencyStore } from "../../stores/consistencyStore";
import { baseName } from "../../lib/paths";
import styles from "./ConsistencyCheck.module.css";
import { useElapsed } from "./reviewFormat";
import { ReviewAgentProgress, ExecutionFooter, RunningBody, ReportBody, ResultFooter } from "./reviewResults";
import { SettingsForm } from "./reviewScope";

// ─── Root ─────────────────────────────────────────────────────────────────────

export function ConsistencyCheck() {
  const { t } = useTranslation();
  const terms = useTerms();
  const projectPath = useProjectStore((s) => s.projectPath);
  const content = useEditorStore((s) => s.content);
  const openFilePath = useEditorStore((s) => s.filePath);

  const report = useConsistencyStore((s) => s.report);
  const isScanning = useConsistencyStore((s) => s.isScanning);
  const error = useConsistencyStore((s) => s.error);
  const [selected, setSelected] = useState<string[]>([]);
  const startedAt = useConsistencyStore((s) => s.startedAt);
  const scan = useConsistencyStore((s) => s.scan);
  const abort = useConsistencyStore((s) => s.abort);
  const loadScopeFor = useConsistencyStore((s) => s.loadScopeFor);


  useEffect(() => { loadScopeFor(projectPath); }, [projectPath, loadScopeFor]);

  const phase: "before" | "running" | "done" = isScanning ? "running" : report ? "done" : "before";
  const elapsed = useElapsed(startedAt, isScanning);

  useEffect(() => { setSelected([]); }, [report, openFilePath, isScanning]);

  // ⌘↵ starts, Esc stops — the same keys the composer uses, on the surface
  // that has no composer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape" && isScanning) { e.preventDefault(); abort(); return; }
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !isScanning) {
        e.preventDefault();
        void scan();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isScanning, scan, abort]);

  if (!openFilePath || !projectPath) {
    return (
      <div className={styles.root}>
        <div className={styles.emptyState}>
          <CheckCircle2 size={36} strokeWidth={1.2} color="var(--color-text-hint)" />
          <div className={styles.emptyTitle}>
            {t("ai.consistency.noDocTitle", { defaultValue: "打开一份{{doc}}，再对着{{kb}}核对它", doc: terms.doc, kb: terms.kb })}
          </div>
          {isScanning && <>
            <ReviewAgentProgress />
            <button className={styles.stopBtn} onClick={abort}>{t("ai.consistency.workspace.stop")}</button>
          </>}
          {report && (
            <div className={styles.emptyText}>
              {t("ai.consistency.lastReport", {
                defaultValue: "上次核对：{{file}} · {{conflicts}} 冲突 {{warnings}} 提醒",
                file: baseName(report.filePath ?? ""),
                conflicts: report.issues.filter((i) => i.severity === "conflict").length,
                warnings: report.issues.filter((i) => i.severity === "warning").length,
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  return <div className={styles.root}>
    <div className={styles.workspace}>
      <aside className={styles.configuration}>
        <div className={styles.configScroll}>
          <SettingsForm docText={content} filePath={openFilePath} locked={isScanning} />
        </div>
        <ExecutionFooter phase={phase} elapsedMs={elapsed} docText={content} />
      </aside>
      <section className={styles.results}>
        <header className={styles.resultHeader}>{t("ai.consistency.workspace.results")}</header>
        <div className={styles.wrap}>
          {error && <div className={styles.error}>{error}</div>}
          {phase === "before" ? <div className={styles.emptyState}>
            <CheckCircle2 size={36} strokeWidth={1.2} />
            <div className={styles.emptyTitle}>{t("ai.consistency.workspace.emptyTitle")}</div>
            <p className={styles.emptyText}>{t("ai.consistency.workspace.emptyText")}</p>
          </div> : <ReviewAgentProgress />}
          {phase === "running" && <RunningBody elapsedMs={elapsed} />}
          {phase === "done" && report && <ReportBody report={report} docText={content} openFilePath={openFilePath}
            selected={selected} onSelect={(id, checked) => setSelected(ids => checked ? [...ids, id] : ids.filter(value => value !== id))} />}
        </div>
        <ResultFooter selected={selected} onApplied={() => setSelected([])} />
      </section>
    </div>
  </div>;
}
