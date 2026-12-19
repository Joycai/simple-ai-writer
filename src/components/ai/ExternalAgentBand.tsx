import { Bot } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getExternalAgent } from "../../lib/extagent/registry";
import type { ExternalAgentId } from "../../lib/extagent/types";
import styles from "./SessionPermissionsMenu.module.css";

/** Persistent band shown on chats handed over to an external subagent. */
export function ExternalAgentBand({ agentId }: { agentId: ExternalAgentId }) {
  const { t } = useTranslation();
  const agentName = getExternalAgent(agentId).meta.displayName;
  return (
    <div className={styles.band} role="status">
      <Bot size={14} aria-hidden="true" />
      <span>{t("acp.band", { agent: agentName })}</span>
    </div>
  );
}
