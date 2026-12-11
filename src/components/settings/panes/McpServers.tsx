import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Copy, Plus, Search, Trash2 } from "lucide-react";
import {
  connectionRevision,
  isMcpEnabled,
  mcpAuthType,
  mcpSecretAccount,
  readMcpServers,
  removeMcpServer,
  subscribeMcpConfig,
  toggleMcpServer,
  type McpServer,
} from "../../../lib/mcp/config";
import {
  authorizeMcpServer,
  cancelPendingMcpAuth,
  disconnectMcpOAuth,
  mcpOAuthPhase,
  subscribeMcpOAuth,
} from "../../../lib/mcp/oauth";
import {
  browseCatalogue,
  cancelCatalogue,
  catalogueStale,
  catalogueState,
  refreshCatalogue,
  subscribeCatalogues,
} from "../../../lib/mcp/catalogue";
import { McpError, mcpErrorCode } from "../../../lib/mcp/errors";
import { IS_TAURI } from "../../../lib/platform";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { Pane, Toggle } from "./bits";
import { McpEditor, type McpEditorPreset } from "./McpEditor";
import { McpImport } from "./McpImport";
import { McpTools } from "./McpTools";
import styles from "./McpManagement.module.css";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function maskClientId(id?: string): string {
  if (!id) return "—";
  return id.length > 22 ? `${id.slice(0, 10)}…${id.slice(-10)}` : id;
}

type StatusTone = "ok" | "warn" | "err" | "off";

export function McpServers({
  onLab,
  onEscapeInterceptChange,
}: {
  onLab: () => void;
  onEscapeInterceptChange: (handler: (() => void) | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const [, render] = useState(0);

  useEffect(() => {
    const a = subscribeMcpConfig(() => render((n) => n + 1));
    const b = subscribeCatalogues(() => render((n) => n + 1));
    const c = subscribeMcpOAuth(() => render((n) => n + 1));
    return () => {
      a();
      b();
      c();
    };
  }, []);

  const servers = readMcpServers();
  const [selected, setSelected] = useState(servers[0]?.id ?? "");
  const active = servers.find((s) => s.id === selected) ?? servers[0];
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState(false);
  const [tab, setTab] = useState<"tools" | "connection">("tools");
  const [editor, setEditor] = useState<{
    server?: McpServer;
    preset?: McpEditorPreset;
  } | null>(null);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    onEscapeInterceptChange(editor || importing || deleting ? () => {} : null);
    return () => onEscapeInterceptChange(null);
  }, [editor, importing, deleting, onEscapeInterceptChange]);

  const [mutation, setMutation] = useState(false);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [softNotices, setSoftNotices] = useState<Record<string, string>>({});
  const [dismissedCatErrorKey, setDismissedCatErrorKey] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const state = active ? catalogueState(active) : {};
  const snapshot = state.snapshot;
  const connection = active ? connectionRevision(active) : "";

  useEffect(() => {
    if (!active || !IS_TAURI) return;
    const controller = new AbortController();
    void browseCatalogue(active, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [active?.id, connection, active?.enabled, active?.oauth?.authorized]);

  const refresh = (s: McpServer) => {
    setErrors((all) => ({ ...all, [s.id]: "" }));
    void refreshCatalogue(s).catch(() => {});
  };

  const act = async (s: McpServer, run: () => Promise<void>) => {
    if (mutation) return;
    setMutation(true);
    setErrors((all) => ({ ...all, [s.id]: "" }));
    setSoftNotices((all) => ({ ...all, [s.id]: "" }));
    try {
      await run();
    } catch (error) {
      setErrors((all) => ({ ...all, [s.id]: mcpErrorCode(error) }));
    } finally {
      setMutation(false);
    }
  };

  const startOAuth = async (s: McpServer) => {
    if (!IS_TAURI) return;
    setErrors((all) => ({ ...all, [s.id]: "" }));
    setSoftNotices((all) => ({ ...all, [s.id]: "" }));
    try {
      const updated = await authorizeMcpServer(s, { lang: i18n.language });
      refresh(updated);
    } catch (error) {
      const code = mcpErrorCode(error);
      if (code === "oauth_cancelled" || code === "cancelled") {
        setSoftNotices((all) => ({
          ...all,
          [s.id]: t("mcp.manage.oauth.cancelledNotice"),
        }));
      } else {
        setErrors((all) => ({ ...all, [s.id]: code }));
      }
    }
  };

  const disconnectOAuth = async (s: McpServer) => {
    if (disconnectingId) return;
    setDisconnectingId(s.id);
    setErrors((all) => ({ ...all, [s.id]: "" }));
    setSoftNotices((all) => ({ ...all, [s.id]: "" }));
    try {
      await disconnectMcpOAuth(s);
    } catch (error) {
      setErrors((all) => ({ ...all, [s.id]: mcpErrorCode(error) }));
    } finally {
      setDisconnectingId(null);
    }
  };

  const date = (value?: number) =>
    value ? new Date(value).toLocaleString(i18n.language) : t("mcp.manage.notChecked");

  const statusOf = (
    s: McpServer,
  ): {
    tone: StatusTone;
    label: string;
    short: string;
    shortTone: "normal" | "warn" | "err";
  } => {
    const auth = mcpAuthType(s);
    const cat = catalogueState(s);
    const phase = mcpOAuthPhase(s.id);

    if (!s.enabled) {
      return {
        tone: "off",
        label: t("mcp.manage.disabled"),
        short: t("mcp.manage.disabled"),
        shortTone: "normal",
      };
    }
    if (auth === "oauth") {
      if (phase.status === "authorizing") {
        return {
          tone: "warn",
          label: t("mcp.manage.oauth.statusAuthorizing"),
          short: t("mcp.manage.oauth.shortAuthorizing"),
          shortTone: "warn",
        };
      }
      if (s.oauth?.expired) {
        return {
          tone: "err",
          label: t("mcp.manage.oauth.statusExpired"),
          short: t("mcp.manage.oauth.shortExpired"),
          shortTone: "err",
        };
      }
      if (!s.oauth?.authorized) {
        return {
          tone: "warn",
          label: t("mcp.manage.oauth.statusUnauthorized"),
          short: t("mcp.manage.oauth.shortUnauthorized"),
          shortTone: "warn",
        };
      }
    }
    if (cat.error || errors[s.id]) {
      return {
        tone: "err",
        label: t("mcp.manage.statusError"),
        short: t("mcp.manage.updateFailed"),
        shortTone: "err",
      };
    }
    return {
      tone: "ok",
      label:
        auth === "oauth"
          ? t("mcp.manage.oauth.statusReady")
          : t("mcp.manage.statusReady"),
      short: cat.snapshot
        ? t("mcp.manage.toolCount", { count: cat.snapshot.tools.length })
        : t("mcp.manage.notLoaded"),
      shortTone: "normal",
    };
  };

  const authChipOf = (s: McpServer): { text: string; isOAuth: boolean } => {
    const auth = mcpAuthType(s);
    if (auth === "oauth") return { text: t("mcp.manage.authChipOAuth"), isOAuth: true };
    if (auth === "headers") {
      const isBearer =
        s.headerNames?.length === 1 && s.headerNames[0].toLowerCase() === "authorization";
      return {
        text: isBearer ? t("mcp.manage.authChipBearer") : t("mcp.manage.authChipHeaders"),
        isOAuth: false,
      };
    }
    return { text: t("mcp.manage.authChipNone"), isOAuth: false };
  };

  const dotClass = (tone: StatusTone) =>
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

  const enabledCount = servers.filter((s) => s.enabled).length;
  const oauthReadyCount = servers.filter(
    (s) => mcpAuthType(s) === "oauth" && s.oauth?.authorized && !s.oauth?.expired,
  ).length;

  const trimmedQuery = query.trim().toLowerCase();
  const filteredServers = servers.filter((s) =>
    `${s.name} ${s.url}`.toLowerCase().includes(trimmedQuery),
  );

  const drawer = (
    <>
      {editor && (
        <McpEditor
          server={editor.server}
          initialPreset={editor.preset}
          onClose={() => setEditor(null)}
          onSaved={(saved, actNow) => {
            setSelected(saved.id);
            setDetail(true);
            setEditor(null);
            if (actNow) {
              if (mcpAuthType(saved) === "oauth") void startOAuth(saved);
              else refresh(saved);
            }
          }}
        />
      )}
      {importing && (
        <McpImport
          onClose={() => setImporting(false)}
          onImported={(id) => {
            setSelected(id);
            setDetail(true);
          }}
        />
      )}
      {deleting && active && (
        <ConfirmDialog
          title={t("mcp.remove")}
          message={t("mcp.manage.deleteHint", { name: active.name })}
          confirmLabel={t("mcp.remove")}
          onClose={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            void act(active, () => removeMcpServer(active.id));
          }}
        />
      )}
    </>
  );

  const renderDetail = (s: McpServer) => {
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
          onClick={() => setDetail(false)}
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
                onClick={() => setEditor({ server: s })}
              >
                {t("mcp.manage.edit")}
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost} ${styles.btnDanger} ${styles.btnIconOnly}`}
                disabled={mutation}
                aria-label={t("mcp.remove")}
                title={t("mcp.remove")}
                onClick={() => setDeleting(true)}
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
              onClick={() => {
                if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                void navigator.clipboard
                  .writeText(s.url)
                  .then(() => {
                    setCopiedId(s.id);
                    copyTimerRef.current = setTimeout(() => setCopiedId(null), 1600);
                  })
                  .catch(() =>
                    setErrors((all) => ({ ...all, [s.id]: "clipboard" })),
                  );
              }}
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

        {/* Dedicated OAuth status strip */}
        {isOAuth && s.oauth && (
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
        )}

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
              onClick={() => setSoftNotices((all) => ({ ...all, [s.id]: "" }))}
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
              onClick={() => {
                if (explicitErrCode) setErrors((all) => ({ ...all, [s.id]: "" }));
                if (showCatError) {
                  setDismissedCatErrorKey((all) => ({ ...all, [s.id]: catErrorKey }));
                }
              }}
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
          )}
        </div>
      </>
    );
  };

  return (
    <Pane width="wide" drawer={drawer}>
      <div className={styles.root}>
        <header className={styles.paneHead}>
          <div>
            <div className={styles.paneTitleRow}>
              <h2 className={styles.paneTitle}>{t("mcp.title")}</h2>
              <span className={styles.betaTag}>{t("mcp.manage.betaTag")}</span>
            </div>
            <p className={styles.paneSub}>{t("mcp.manage.subtitle")}</p>
            <div className={styles.paneStats}>
              <span className={styles.paneStatsItem}>
                <span
                  className={`${styles.dot} ${enabledCount > 0 ? styles.dotOk : styles.dotOff}`}
                  aria-hidden="true"
                />
                {t("mcp.manage.count", {
                  enabled: enabledCount,
                  total: servers.length,
                })}
              </span>
              {oauthReadyCount > 0 && (
                <span>
                  {t("mcp.manage.oauthReadyCount", { count: oauthReadyCount })}
                </span>
              )}
              <span>{t("mcp.manage.headerPrivacyNote")}</span>
            </div>
          </div>

          <div className={styles.paneHeadActions}>
            <button
              type="button"
              className={styles.btn}
              disabled={!IS_TAURI}
              onClick={() => setImporting(true)}
            >
              {t("mcp.manage.importJson")}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={!IS_TAURI}
              onClick={() => setEditor({ preset: "google-slides" })}
            >
              <Plus size={15} aria-hidden="true" />
              {t("mcp.manage.add")}
            </button>
          </div>
        </header>

        {!isMcpEnabled() && (
          <div className={styles.betaBanner} role="status">
            <div>
              <strong className={styles.betaBannerTitle}>
                {t("mcp.manage.betaOffTitle")}
              </strong>
              <small className={styles.betaBannerDesc}>
                {t("mcp.manage.betaOffDesc")}
              </small>
            </div>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
              onClick={onLab}
            >
              {t("mcp.manage.openLab")}
            </button>
          </div>
        )}

        {!IS_TAURI && (
          <p className={styles.desktopOnlyBanner}>{t("mcp.desktopOnly")}</p>
        )}

        {servers.length === 0 ? (
          <div className={styles.workspaceEmpty}>
            <div className={styles.emptyState}>
              <div className={styles.emptyIcon}>MCP</div>
              <h3>{t("mcp.manage.empty")}</h3>
              <p>{t("mcp.manage.emptyDesc")}</p>
              <div className={styles.btnGroup}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={!IS_TAURI}
                  onClick={() => setEditor({ preset: "google-slides" })}
                >
                  <Plus size={15} aria-hidden="true" />
                  {t("mcp.manage.connectGoogleSlides")}
                </button>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={!IS_TAURI}
                  onClick={() => setEditor({ preset: "custom" })}
                >
                  {t("mcp.manage.addManually")}
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnGhost}`}
                  disabled={!IS_TAURI}
                  onClick={() => setImporting(true)}
                >
                  {t("mcp.manage.importJson")}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className={`${styles.workspace} ${detail ? styles.showDetail : ""}`}>
            <aside className={styles.rail}>
              <div className={styles.railSearch}>
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  aria-label={t("mcp.manage.searchServices")}
                  placeholder={t("mcp.manage.searchServices")}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              <div
                className={styles.railList}
                role="listbox"
                aria-label={t("mcp.manage.details")}
              >
                {filteredServers.length > 0 ? (
                  filteredServers.map((s) => {
                    const st = statusOf(s);
                    const chip = authChipOf(s);
                    const isSelected = active?.id === s.id;
                    const countClass =
                      st.shortTone === "err"
                        ? styles.svcCountErr
                        : st.shortTone === "warn"
                          ? styles.svcCountNeedAuth
                          : "";
                    return (
                      <button
                        key={s.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`${styles.svcRow} ${isSelected ? styles.svcRowSelected : ""} ${!s.enabled ? styles.svcRowDisabled : ""}`}
                        onClick={() => {
                          setSelected(s.id);
                          setDetail(true);
                          setCopiedId(null);
                        }}
                      >
                        <div className={styles.svcRowTop}>
                          <span
                            className={`${styles.dot} ${dotClass(st.tone)}`}
                            aria-hidden="true"
                          />
                          <span className={styles.svcName}>{s.name}</span>
                          <span
                            className={`${styles.authChip} ${chip.isOAuth ? styles.authChipOAuth : ""}`}
                          >
                            {chip.text}
                          </span>
                        </div>
                        <div className={styles.svcRowSub}>
                          <span className={styles.svcHost}>{hostOf(s.url)}</span>
                          <span className={`${styles.svcCount} ${countClass}`}>
                            {st.short}
                          </span>
                        </div>
                      </button>
                    );
                  })
                ) : (
                  <div className={`${styles.emptyState} ${styles.emptyStateCompact}`}>
                    <p>{t("mcp.manage.noMatches")}</p>
                  </div>
                )}
              </div>

              <div className={styles.railFoot}>{t("mcp.manage.railPrivacyNote")}</div>
            </aside>

            <section className={styles.detail}>{active && renderDetail(active)}</section>
          </div>
        )}
      </div>
    </Pane>
  );
}
