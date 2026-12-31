import { useTranslation } from "react-i18next";
import { ArrowLeft, Copy, Trash2 } from "lucide-react";
import { toggleMcpServer, mcpAuthType, type McpServer } from "../../../lib/mcp/config";
import { mcpOAuthPhase } from "../../../lib/mcp/oauth";
import { cancelCatalogue, catalogueStale } from "../../../lib/mcp/catalogue";
import { McpError, mcpErrorCode } from "../../../lib/mcp/errors";
import { IS_TAURI } from "../../../lib/platform";
import { Toggle } from "./bits";
import { McpTools } from "./McpTools";
import type { McpConnection, StatusTone } from "./useMcpConnection";
import { McpOAuthStatus } from "./McpOAuthStatus";
import { McpConnectionFacts } from "./McpConnectionFacts";
import styles from "./McpManagement.module.css";

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export const dotClass = (tone: StatusTone) =>
  tone === "ok"
    ? styles.dotOk
    : tone === "warn"
      ? styles.dotWarn
      : tone === "err"
        ? styles.dotErr
        : styles.dotOff;

const pillClass = (tone: StatusTone) =>
  tone === "ok"
    ? styles.statusPillOk
    : tone === "warn"
      ? styles.statusPillWarn
      : tone === "err"
        ? styles.statusPillErr
        : "";

export function McpServerDetail({ server: s, connection, tab, setTab, onBack, onEdit, onDelete }: {
  server: McpServer;
  connection: McpConnection;
  tab: "tools" | "connection";
  setTab: (tab: "tools" | "connection") => void;
  onBack: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const {
    state, snapshot, refresh, act, mutation, startOAuth, statusOf, date, errors, softNotices,
    dismissedCatErrorKey, copiedId, copyUrl, dismissNotice, dismissError,
  } = connection;
  const auth = mcpAuthType(s);
  const isOAuth = auth === "oauth";
  const phase = mcpOAuthPhase(s.id);
  const oauthAuthorized = Boolean(s.oauth?.authorized && !s.oauth?.expired);
  const st = statusOf(s);

  const isV1Self = s.url.endsWith("/mcp/v1self");
  const isV1Primary = s.url.endsWith("/mcp/v1");

  const catErrorKey = `${s.id}:${state.attemptedAt ?? 0}`;
  const showCatError =
    Boolean(state.error) &&
    dismissedCatErrorKey[s.id] !== catErrorKey &&
    !(
      isOAuth &&
      s.oauth?.expired &&
      mcpErrorCode(state.error) === "oauth_reauth"
    );
  const explicitErrCode = errors[s.id];
  const displayErrCode = explicitErrCode || (showCatError ? mcpErrorCode(state.error) : "");
  const softNotice = softNotices[s.id];

  const refreshDisabled =
    !IS_TAURI ||
    (!state.loading && isOAuth && (!oauthAuthorized || phase.status === "authorizing"));

  return (
    <>
      <button
        type="button"
        className={styles.detailBack}
        onClick={onBack}
      >
        <ArrowLeft size={14} aria-hidden="true" />
        {t("mcp.manage.back")}
      </button>

      <header className={styles.detailHead}>
        <div className={styles.detailTitleBar}>
          <div className={styles.detailTitleLeft}>
            <h2>{s.name}</h2>
          </div>
          <div className={styles.detailToolbar}>
            <Toggle
              on={s.enabled}
              onChange={(next) => void act(s, () => toggleMcpServer(s.id, next))}
              label={s.name}
            />
            <span className={styles.toolbarSep} aria-hidden="true" />
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              disabled={refreshDisabled}
              onClick={() => (state.loading ? cancelCatalogue(s) : refresh(s))}
            >
              {state.loading ? (
                <>
                  <span className={styles.spinner} aria-hidden="true" />
                  {t("mcp.stop")}
                </>
              ) : (
                t("mcp.manage.refreshTools")
              )}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              disabled={mutation || !IS_TAURI}
              onClick={onEdit}
            >
              {t("mcp.manage.edit")}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost} ${styles.btnDanger} ${styles.btnIconOnly}`}
              disabled={mutation}
              aria-label={t("mcp.remove")}
              title={t("mcp.remove")}
              onClick={onDelete}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className={styles.endpointLine}>
          <span className={`${styles.statusPill} ${pillClass(st.tone)}`}>
            <span className={`${styles.dot} ${dotClass(st.tone)}`} aria-hidden="true" />
            {st.label}
          </span>

          <button
            type="button"
            className={styles.urlCopy}
            title={t("mcp.manage.copyUrlHint")}
            onClick={() => copyUrl(s)}
          >
            <span>{s.url}</span>
            <Copy size={12} aria-hidden="true" />
          </button>

          {isV1Self && (
            <span
              className={styles.endpointBadge}
              title={t("mcp.manage.endpointSelfTitle")}
            >
              {t("mcp.manage.endpointSelfMode")}
            </span>
          )}
          {isV1Primary && (
            <span
              className={styles.endpointBadge}
              title={t("mcp.manage.endpointPrimaryTitle")}
            >
              {t("mcp.manage.endpointPrimary")}
            </span>
          )}
          {copiedId === s.id && (
            <span className={styles.copiedToast} role="status">
              {t("mcp.manage.copied")}
            </span>
          )}
        </div>
      </header>

      {isOAuth && <McpOAuthStatus server={s} connection={connection} />}

      {!s.enabled && (
        <div className={styles.inlineNotice} role="status">
          <span>{t("mcp.manage.disabledHint")}</span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSm}`}
            disabled={mutation}
            onClick={() => void act(s, () => toggleMcpServer(s.id, true))}
          >
            {t("mcp.manage.quickEnable")}
          </button>
        </div>
      )}

      {softNotice && !displayErrCode && (
        <div className={styles.inlineNotice} role="status">
          <span>{softNotice}</span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSm}`}
            onClick={() => dismissNotice(s)}
          >
            {t("mcp.manage.dismiss")}
          </button>
        </div>
      )}

      {displayErrCode && (
        <div className={`${styles.inlineNotice} ${styles.inlineNoticeErr}`} role="alert">
          <div>
            <span>
              {t(`mcp.manage.errors.${displayErrCode}`, {
                defaultValue: t("mcp.manage.errors.failed"),
              })}
            </span>
            {!explicitErrCode && state.error instanceof McpError && (
              <small className={styles.inlineNoticeMeta}>
                {state.error.stage}
                {state.error.status ? ` · HTTP ${state.error.status}` : ""}
              </small>
            )}
            {snapshot && (
              <small className={styles.inlineNoticeMeta}>
                {t("mcp.manage.retained", { date: date(snapshot.fetchedAt) })}
              </small>
            )}
          </div>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSm}`}
            onClick={() => dismissError(s, showCatError ? catErrorKey : undefined)}
          >
            {t("mcp.manage.dismiss")}
          </button>
        </div>
      )}

      <div className={styles.tabs} role="tablist" aria-label={t("mcp.manage.details")}>
        {(["tools", "connection"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            id={`mcp-${value}`}
            className={styles.tabBtn}
            aria-selected={tab === value}
            tabIndex={tab === value ? 0 : -1}
            aria-controls="mcp-details"
            onClick={() => setTab(value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const next = value === "tools" ? "connection" : "tools";
                setTab(next);
                document.getElementById(`mcp-${next}`)?.focus();
              }
            }}
          >
            {t(`mcp.manage.${value}`)}
            {value === "tools" && (
              <span className={styles.tabCount}>{snapshot?.tools.length ?? "—"}</span>
            )}
          </button>
        ))}
      </div>

      <div
        id="mcp-details"
        role="tabpanel"
        aria-labelledby={`mcp-${tab}`}
        className={styles.tabPanel}
      >
        {tab === "tools" ? (
          isOAuth && !oauthAuthorized ? (
            <div className={styles.emptyState}>
              <div className={styles.emptyIcon}>KEY</div>
              <h3>{t("mcp.manage.oauth.toolsEmptyTitle")}</h3>
              <p>
                {t("mcp.manage.oauth.toolsEmptyDesc", { host: hostOf(s.url) })}
              </p>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
                disabled={!IS_TAURI || phase.status === "authorizing"}
                onClick={() => void startOAuth(s)}
              >
                {phase.status === "authorizing" ? (
                  <>
                    <span className={styles.spinner} aria-hidden="true" />
                    {t("mcp.manage.oauth.shortAuthorizing")}
                  </>
                ) : (
                  t(
                    s.oauth?.expired
                      ? "mcp.manage.oauth.reauthorize"
                      : "mcp.manage.oauth.authorize",
                  )
                )}
              </button>
            </div>
          ) : !snapshot ? (
            <div className={styles.emptyState}>
              <div className={styles.emptyIcon}>{"{ }"}</div>
              <h3>{t("mcp.manage.noCacheTitle")}</h3>
              <p>{t("mcp.manage.noCache")}</p>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
                disabled={!IS_TAURI}
                onClick={() => (state.loading ? cancelCatalogue(s) : refresh(s))}
              >
                {state.loading ? (
                  <>
                    <span className={styles.spinner} aria-hidden="true" />
                    {t("mcp.stop")}
                  </>
                ) : (
                  t("mcp.manage.getTools")
                )}
              </button>
            </div>
          ) : (
            <McpTools
              key={s.id}
              tools={snapshot.tools}
              fetchedAt={date(snapshot.fetchedAt)}
              protocolVersion={snapshot.info.protocolVersion}
              loading={state.loading}
              stale={catalogueStale(snapshot)}
              persisted={state.persisted}
              onStop={() => cancelCatalogue(s)}
            />
          )
        ) : (
          <McpConnectionFacts server={s} connection={connection} />
        )}
      </div>
    </>
  );
}
