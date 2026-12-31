import { useTranslation } from "react-i18next";
import { Play, Square } from "lucide-react";
import { usePlannedLimits } from "./usePlannedLimits";
import { useFocusBlock, useWritingFocus } from "../../stores/openDocument";
import { type ContextForecast } from "../../lib/context/forecast";
import { MOD_KEY } from "../../lib/platform";
import styles from "./AiPanel.module.css";
import { basename, formatBudget } from "./taskLabels";
import { ContextAllocation } from "./taskSections";

interface TaskFooterProps {
  notice: {
    hasConfig: boolean;
    focus: ReturnType<typeof useWritingFocus>;
    focusBlock: ReturnType<typeof useFocusBlock>;
    invalidParallelSelection: boolean;
  };
  budget: {
    forecast: ContextForecast | null;
    forecastModelName: string | undefined;
    workflow: string | null | undefined;
    limits: ReturnType<typeof usePlannedLimits>;
  };
  controls: {
    isRunning: boolean;
    isSettingUp: boolean;
    abort: () => void;
    canRun: boolean;
    handleRun: () => void;
    parallelModelIds: readonly string[] | null;
    currentTaskLabel: string;
  };
}

export function TaskFooter({
  notice: { hasConfig, focus, focusBlock, invalidParallelSelection },
  budget: { forecast, forecastModelName, workflow, limits },
  controls: { isRunning, isSettingUp, abort, canRun, handleRun, parallelModelIds, currentTaskLabel },
}: TaskFooterProps) {
  const { t } = useTranslation();

  return (
    <>
                {/* Focus not settled: the editor still holds the previous document, so
        say what is being waited on rather than silently disabling Run. */}
                {hasConfig && !focus.settled && (
      <div className={styles.focusNotice}>
        {focusBlock === "image"
          ? t("ai.panel.focusImage", { defaultValue: "当前打开的是图片，请先打开一个文档" })
          : focusBlock === "notDocument"
            ? t("ai.panel.focusNotDocument")
            : focus.pendingPath
              ? t("ai.panel.focusLoading", {
                  defaultValue: "正在载入 {{name}}…",
                  name: basename(focus.pendingPath),
                })
              : t("ai.panel.focusNone", { defaultValue: "未打开文档" })}
      </div>
                )}

                {invalidParallelSelection && <div className={styles.focusNotice} role="status">{t("ai.panel.parallelTargetUnavailable")}</div>}
                {forecast?.over && <div className={styles.focusNotice} role="alert">
      {forecastModelName && <strong>{forecastModelName} · </strong>}
      {t("ai.panel.forecastOver", {
        used: formatBudget(forecast.usedTokens), ceiling: formatBudget(forecast.ceilingTokens),
      })}
                </div>}
                {/* Sticky action footer — cost forecast + Run/Stop, always reachable */}
                {(hasConfig || isRunning || isSettingUp) && (
      <div className={styles.configFooter}>
        {workflow != null && <ContextAllocation forecast={forecast} contextSize={limits.contextSize ?? 0} modelName={forecastModelName} />}
        <div className={styles.estimate}>
          {forecastModelName && <span className={styles.estimateModel} title={forecastModelName}>{forecastModelName}</span>}
          <span>
            {t("ai.panel.estInput", { defaultValue: "预计输入" })}{" "}
            <strong>{forecast ? `${formatBudget(forecast.usedTokens)} tk` : workflow === undefined ? t("common.loading") : "—"}</strong>
          </span>
          <span>
            {t("ai.panel.estOutput", { defaultValue: "输出上限" })}{" "}
            <strong>
              {forecast ? forecast.reservedOutputTokens.toLocaleString() : "—"}
              {forecast ? " tk" : ""}
            </strong>
          </span>
        </div>
        {isRunning ? (
          <button className={styles.abortBtn} onClick={abort}>
            <Square size={11} fill="currentColor" />
            {t("ai.panel.stop")}
          </button>
        ) : isSettingUp ? (
          <button className={styles.runBtn} disabled>
            <span role="status">{t("ai.panel.settingUp")}</span>
          </button>
        ) : (
          <button className={styles.runBtn} disabled={!canRun} onClick={handleRun}>
            <Play size={12} fill="currentColor" />
            {parallelModelIds && parallelModelIds.length > 1
              ? t("ai.panel.parallel.run", { task: currentTaskLabel })
              : t("ai.panel.runTask", { defaultValue: "执行{{task}}", task: currentTaskLabel })}
            <kbd className={styles.runKbd}>{MOD_KEY === "⌘" ? "⌘↵" : "Ctrl ↵"}</kbd>
          </button>
        )}
      </div>
                )}
    </>
  );
}
