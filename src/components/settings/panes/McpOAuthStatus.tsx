import { useTranslation } from "react-i18next";
import type { McpServer } from "../../../lib/mcp/config";
import { cancelPendingMcpAuth, mcpOAuthPhase } from "../../../lib/mcp/oauth";
import { IS_TAURI } from "../../../lib/platform";
import type { McpConnection } from "./useMcpConnection";
import styles from "./McpManagement.module.css";

function maskClientId(id?: string): string {
  if (!id) return "—";
  return id.length > 22 ? `${id.slice(0, 10)}…${id.slice(-10)}` : id;
}

export function McpOAuthStatus({ server: s, connection }: {
  server: McpServer;
  connection: Pick<McpConnection, "disconnectOAuth" | "disconnectingId" | "startOAuth" | "date">;
}) {
  const { t } = useTranslation();
  const { disconnectOAuth, disconnectingId, startOAuth, date } = connection;
  if (!s.oauth) return null;
  const phase = mcpOAuthPhase(s.id);
  return (
    <>
      {phase.status === "authorizing" ? (
        <div className={`${styles.oauthStrip} ${styles.oauthStripWait}`} role="status">
          <div className={styles.oauthInfo}>
            <div className={styles.oauthTitle}>
              <span className={styles.spinner} aria-hidden="true" />
              {t("mcp.manage.oauth.waitingTitle")}
            </div>
            <div className={styles.oauthDesc}>{t("mcp.manage.oauth.waitingDesc")}</div>
            <div className={styles.oauthMeta}>
              {phase.port !== undefined && (
                <span>
                  {t("mcp.manage.oauth.callbackLabel", {
                    url: `http://127.0.0.1:${phase.port}/callback`,
                  })}
                </span>
              )}
              <span>{t("mcp.manage.oauth.pkceNote")}</span>
            </div>
          </div>
          <div className={styles.btnGroup}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              onClick={() => void cancelPendingMcpAuth(s.id)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : s.oauth.expired ? (
        <div className={`${styles.oauthStrip} ${styles.oauthStripErr}`} role="alert">
          <div className={styles.oauthInfo}>
            <div className={styles.oauthTitle}>
              {t("mcp.manage.oauth.expiredTitle")}
            </div>
            <div className={styles.oauthDesc}>{t("mcp.manage.oauth.expiredDesc")}</div>
          </div>
          <div className={styles.btnGroup}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
              disabled={!IS_TAURI}
              onClick={() => void startOAuth(s)}
            >
              {t("mcp.manage.oauth.reauthorize")}
            </button>
          </div>
        </div>
      ) : !s.oauth.authorized ? (
        <div className={`${styles.oauthStrip} ${styles.oauthStripNeed}`}>
          <div className={styles.oauthInfo}>
            <div className={styles.oauthTitle}>{t("mcp.manage.oauth.needTitle")}</div>
            <div className={styles.oauthDesc}>
              {t("mcp.manage.oauth.needDesc", {
                clientId: maskClientId(s.oauth.clientId),
              })}
            </div>
            <div className={styles.oauthMeta}>
              <span>
                {s.oauth.scopes.length > 0
                  ? t("mcp.manage.oauth.scopeCount", {
                      count: s.oauth.scopes.length,
                    })
                  : t("mcp.manage.oauth.scopeDefault")}
              </span>
              <span>{t("mcp.manage.oauth.refreshKeyringNote")}</span>
            </div>
          </div>
          <div className={styles.btnGroup}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
              disabled={!IS_TAURI}
              onClick={() => void startOAuth(s)}
            >
              {t("mcp.manage.oauth.authorize")}
            </button>
          </div>
        </div>
      ) : (
        <div className={`${styles.oauthStrip} ${styles.oauthStripOk}`}>
          <div className={styles.oauthInfo}>
            <div className={styles.oauthTitle}>
              <span className={`${styles.dot} ${styles.dotOk}`} aria-hidden="true" />
              {t("mcp.manage.oauth.authorizedTitle")}
            </div>
            <div className={styles.oauthMeta}>
              <span>{maskClientId(s.oauth.clientId)}</span>
              {s.oauth.scopes.length > 0 && (
                <span>
                  {t("mcp.manage.oauth.scopeCount", {
                    count: s.oauth.scopes.length,
                  })}
                </span>
              )}
              {s.oauth.authorizedAt && (
                <span>
                  {t("mcp.manage.oauth.authorizedAt", {
                    date: date(s.oauth.authorizedAt),
                  })}
                </span>
              )}
            </div>
          </div>
          <div className={styles.btnGroup}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              disabled={!IS_TAURI || disconnectingId === s.id}
              onClick={() => void startOAuth(s)}
            >
              {t("mcp.manage.oauth.reauthorize")}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost} ${styles.btnDanger}`}
              disabled={!IS_TAURI || disconnectingId === s.id}
              onClick={() => void disconnectOAuth(s)}
            >
              {t("mcp.manage.oauth.disconnect")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
