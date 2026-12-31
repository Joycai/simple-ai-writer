import { useTranslation } from "react-i18next";
import { mcpAuthType, mcpSecretAccount, type McpServer } from "../../../lib/mcp/config";
import type { McpConnection } from "./useMcpConnection";
import styles from "./McpManagement.module.css";

export function McpConnectionFacts({ server: s, connection }: {
  server: McpServer;
  connection: Pick<McpConnection, "state" | "snapshot" | "date">;
}) {
  const { t } = useTranslation();
  const { state, snapshot, date } = connection;
  const auth = mcpAuthType(s);
  const isOAuth = auth === "oauth";
  return (
    <>
      <div className={styles.factSection}>
        <div className={styles.eyebrow}>{t("mcp.manage.sectionEndpoint")}</div>
        <dl className={styles.factList}>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.url")}</dt>
            <dd className={styles.mono}>{s.url}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.transport")}</dt>
            <dd>{t("mcp.manage.transportDetail")}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.protocol")}</dt>
            <dd className={styles.mono}>{snapshot?.info.protocolVersion || "—"}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.serverVersion")}</dt>
            <dd className={styles.mono}>
              {[snapshot?.info.name, snapshot?.info.version].filter(Boolean).join(" / ") ||
                "—"}
            </dd>
          </div>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.lastSuccess")}</dt>
            <dd>{date(snapshot?.fetchedAt)}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.lastAttempt")}</dt>
            <dd>{date(state.attemptedAt)}</dd>
          </div>
        </dl>
      </div>

      <div className={styles.factSection}>
        <div className={styles.eyebrow}>{t("mcp.manage.sectionAuth")}</div>
        <dl className={styles.factList}>
          {isOAuth && s.oauth ? (
            <>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.auth")}</dt>
                <dd>{t("mcp.manage.oauth.methodDesc")}</dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.oauth.clientIdLabel")}</dt>
                <dd className={styles.mono}>{s.oauth.clientId}</dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.oauth.clientSecretLabel")}</dt>
                <dd>
                  {s.oauth.hasClientSecret
                    ? t("mcp.manage.oauth.secretSaved")
                    : t("mcp.manage.oauth.secretUnset")}
                </dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.oauth.scopesLabel")}</dt>
                <dd>
                  {s.oauth.scopes.length > 0 ? (
                    <div className={styles.scopeList}>
                      {s.oauth.scopes.map((sc) => (
                        <span className={styles.scopeTag} key={sc}>
                          {sc}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span>{t("mcp.manage.oauth.scopesDefaultText")}</span>
                  )}
                </dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.oauth.endpointsLabel")}</dt>
                <dd className={styles.mono}>
                  {s.oauth.authorizationEndpoint && s.oauth.tokenEndpoint ? (
                    <>
                      {s.oauth.authorizationEndpoint}
                      <br />
                      {s.oauth.tokenEndpoint}
                      {s.oauth.revocationEndpoint && (
                        <>
                          <br />
                          {s.oauth.revocationEndpoint}
                        </>
                      )}
                    </>
                  ) : (
                    t("mcp.manage.oauth.endpointsAuto")
                  )}
                </dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.oauth.lifecycleLabel")}</dt>
                <dd>{t("mcp.manage.oauth.lifecycleDesc")}</dd>
              </div>
            </>
          ) : (
            <>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.auth")}</dt>
                <dd>
                  {auth === "none"
                    ? t("mcp.manage.noAuth")
                    : s.headerNames?.length === 1 &&
                        s.headerNames[0].toLowerCase() === "authorization"
                      ? t("mcp.manage.authMethodBearer")
                      : t("mcp.manage.authMethodHeaders")}
                </dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.configuredHeaders")}</dt>
                <dd className={styles.mono}>
                  {auth === "none"
                    ? "—"
                    : s.headerNames?.join(", ") || t("mcp.manage.authHidden")}
                </dd>
              </div>
              <div className={styles.factRow}>
                <dt>{t("mcp.manage.storageLocation")}</dt>
                <dd>
                  {t("mcp.manage.storageHeadersDesc", {
                    account: mcpSecretAccount(s.id),
                  })}
                </dd>
              </div>
            </>
          )}
        </dl>
      </div>

      <div className={styles.factSection}>
        <div className={styles.eyebrow}>{t("mcp.manage.sectionSafety")}</div>
        <dl className={styles.factList}>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.approvalPolicyLabel")}</dt>
            <dd>{t("mcp.manage.approvalPolicyDesc")}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>{t("mcp.manage.retryPolicyLabel")}</dt>
            <dd>{t("mcp.manage.retryPolicyDesc")}</dd>
          </div>
        </dl>
      </div>
    </>
  );
}
