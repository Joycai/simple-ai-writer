import { Bot } from "lucide-react";
import { useTranslation } from "react-i18next";
import styles from "./SessionPermissionsMenu.module.css";

/** Persistent band shown on chats handed over to the external agy ACP agent. */
export function ExternalAgentBand() {
  const { t } = useTranslation();
  return (
    <div className={styles.band} role="status">
      <Bot size={14} aria-hidden="true" />
      <span>{t("acp.band")}</span>
    </div>
  );
}
