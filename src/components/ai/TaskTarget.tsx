import { useTranslation } from "react-i18next";
import { Crosshair, ListChecks, X } from "lucide-react";
import { type ContinueMode } from "../../stores/composerStore";
import { useWritingFocus } from "../../stores/openDocument";
import { defaultTask } from "../../lib/profile";
import styles from "./AiPanel.module.css";
import { SectionHead } from "./taskSections";
import { basename, paragraphIndexAt } from "./taskLabels";
import { writingIsBusy } from "./taskEdits";

interface TaskTargetProps {
  target: {
    task: ReturnType<typeof defaultTask>;
    isContinue: boolean;
    focus: ReturnType<typeof useWritingFocus>;
    continueMode: ContinueMode;
    continueAnchor: number | null;
    content: string;
    locateAnchor: () => void;
  };
  selectionState: {
    selection: string;
    selectionSource: "marker" | "commit" | null;
    currentTaskLabel: string;
    targetSelectionRange: { from: number; to: number } | null;
    locateSelection: () => void;
    dismissTarget: () => void;
    needsAnchor: boolean;
    needsSelection: boolean;
  };
  batch: {
    hasConfig: boolean;
    writingBusy: boolean;
    setShowBatch: React.Dispatch<React.SetStateAction<boolean>>;
    batchRunning: boolean;
  };
}

export function TaskTarget({
  target: { task, isContinue, focus, continueMode, continueAnchor, content, locateAnchor },
  selectionState: { selection, selectionSource, currentTaskLabel, targetSelectionRange, locateSelection,
    dismissTarget, needsAnchor, needsSelection },
  batch: { hasConfig, writingBusy, setShowBatch, batchRunning },
}: TaskTargetProps) {
  const { t } = useTranslation();

  return (
    <>
      <SectionHead label={t("ai.panel.taskConfiguration")} />
      {/* Continue has a target too — it just isn't a selection. Name
          the file and the spot the passage will be written from and
          inserted at, so "where does this land?" is never a guess. */}
      {isContinue && focus.filePath && (
        <div className={styles.targetCard}>
          <span className={styles.targetLabel}>
            {continueMode === "opening"
              ? t("ai.panel.continueTargetOpening", {
                  defaultValue: "续写目标 · 从开头写起 · {{file}}",
                  file: basename(focus.filePath),
                })
              : continueMode === "end"
              ? t("ai.panel.continueTargetEnd", {
                  defaultValue: "续写目标 · 文末 · {{file}}",
                  file: basename(focus.filePath),
                })
              : continueAnchor === null
              ? t("ai.panel.continueTargetLost", {
                  defaultValue: "续写目标 · 选区已失效，请重新标记",
                })
              : t("ai.panel.continueTargetPara", {
                  defaultValue: "续写目标 · 第 {{para}} 段之后 · {{file}}",
                  para: paragraphIndexAt(content, continueAnchor),
                  file: basename(focus.filePath),
                })}
          </span>
          <button className={styles.linkBtn} onClick={locateAnchor}>
            <Crosshair size={10} strokeWidth={1.8} />
            {t("ai.panel.locateAnchor", { defaultValue: "定位插入点" })}
          </button>
        </div>
      )}

      {/* Selected text — the edit target, shown explicitly. Hidden for
          continue, which has its own target card above. */}
      {!isContinue && selection && (
        <div className={styles.targetCard}>
          <span className={styles.targetLabel}>
            {/* Naming the source ties the card to the band painted
                in the document, so a highlight is never unexplained. */}
            {t(selectionSource === "marker"
              ? "ai.panel.targetSummaryMarked"
              : "ai.panel.targetSummary", {
              defaultValue: "{{task}}选区 · 第 {{para}} 段, {{chars}} 字",
              task: currentTaskLabel,
              para: paragraphIndexAt(content, targetSelectionRange?.from ?? 0),
              chars: selection.length,
            })}
          </span>
          {targetSelectionRange && (
            <button className={styles.linkBtn} onClick={locateSelection}>
              <Crosshair size={10} strokeWidth={1.8} />
              {t("ai.panel.locateSelection", { defaultValue: "在正文中定位" })}
            </button>
          )}
          <button className={styles.linkBtn} onClick={dismissTarget}>
            <X size={10} strokeWidth={1.8} />
            {t("ai.panel.clearTarget", { defaultValue: "取消目标" })}
          </button>
        </div>
      )}
      {needsAnchor && (
        <div className={styles.warnLine}>
          {t("ai.panel.expandNeedsTarget", {
            defaultValue: "「扩写选区」需要一段可定位的选区 —— 请标记，或改用文末续写",
          })}
        </div>
      )}
      {needsSelection && (
        <div className={styles.warnLine}>{t("ai.panel.selectFirstHint")}</div>
      )}
      {task.batch && (
        <button
          className={styles.batchBtn}
          disabled={!hasConfig || writingBusy}
          onClick={() => { if (!writingIsBusy()) setShowBatch(true); }}
        >
          <ListChecks size={12} strokeWidth={1.8} />
          {batchRunning
            ? t("ai.batch.runningShort")
            : t("ai.batch.open", { task: currentTaskLabel })}
        </button>
      )}

    </>
  );
}
