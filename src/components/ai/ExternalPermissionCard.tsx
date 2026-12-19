import { useTranslation } from "react-i18next";
import { ShieldAlert } from "lucide-react";
import { useAgentStore, type ExternalPermission } from "../../stores/agentStore";
import styles from "./ExternalPermissionCard.module.css";

/** Permission prompt emitted by the external `agy acp` process. */
export function ExternalPermissionCard({ item }: { item: ExternalPermission }) {
  const { t } = useTranslation();
  const answer = useAgentStore((s) => s.answerExternalPermission);

  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <ShieldAlert size={13} strokeWidth={1.8} className={styles.headerIcon} aria-hidden />
        <span className={styles.headerTitle}>{t("acp.permissionTitle")}</span>
        <span className={styles.statusTag}>{t("acp.permissionWaiting")}</span>
      </div>
      <div className={styles.body}>
        <div className={styles.toolLine}>
          <span className={styles.toolTitle}>{item.toolTitle}</span>
          {item.kind && <span className={styles.toolKind}>{item.kind}</span>}
        </div>
        {item.locations.length > 0 && (
          <ul className={styles.locations}>
            {item.locations.map((loc) => (
              <li key={loc} className={styles.location}>{loc}</li>
            ))}
          </ul>
        )}
      </div>
      <div className={styles.actions}>
        {item.options.map((opt) => {
          const primary = opt.kind.startsWith("allow");
          return (
            <button
              key={opt.optionId}
              type="button"
              className={primary ? styles.btnAllow : styles.btnReject}
              onClick={() => answer(item.id, opt.optionId)}
            >
              {opt.name}
            </button>
          );
        })}
        <button
          type="button"
          className={styles.btnCancel}
          onClick={() => answer(item.id, null)}
        >
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}
