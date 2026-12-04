import { useState, type ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import { useTranslation } from "react-i18next";
import { GenerateDialog } from "./GenerateDialog";
import styles from "./ParallelWritingDetails.module.css";

type Detail = "references" | "runLog" | "more";

export function ParallelWritingDetails({ report, log, usage, onClear, clearDisabled }: {
  report?: ReactNode;
  log?: ReactNode;
  usage?: ReactNode;
  onClear: () => void;
  clearDisabled: boolean;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const { t } = useTranslation();

  return (
    <div className={styles.actions}>
      {report && <button type="button" className={styles.action} aria-haspopup="dialog"
        onClick={() => setDetail("references")}>
        {t("ai.panel.parallel.references")}
      </button>}
      {log && <button type="button" className={styles.action} aria-haspopup="dialog"
        onClick={() => setDetail("runLog")}>
        {t("ai.panel.parallel.runLog")}
      </button>}
      <button type="button" className={styles.action} aria-haspopup="dialog"
        aria-label={t("ai.panel.parallel.more")} title={t("ai.panel.parallel.more")}
        onClick={() => setDetail("more")}>
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {detail && (
        <GenerateDialog title={t(`ai.panel.parallel.${detail}`)} onClose={() => setDetail(null)}>
          {detail === "references" && report}
          {detail === "runLog" && log}
          {detail === "more" && <>
            {usage}
            <button type="button" className={styles.clear} disabled={clearDisabled} onClick={() => {
              setDetail(null);
              onClear();
            }}>
              {t("ai.panel.clear")}
            </button>
          </>}
        </GenerateDialog>
      )}
    </div>
  );
}
