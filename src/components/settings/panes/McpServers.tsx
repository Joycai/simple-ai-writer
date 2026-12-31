import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Search } from "lucide-react";
import { isMcpEnabled, mcpAuthType, readMcpServers, removeMcpServer, subscribeMcpConfig, type McpServer } from "../../../lib/mcp/config";
import { subscribeMcpOAuth } from "../../../lib/mcp/oauth";
import { subscribeCatalogues } from "../../../lib/mcp/catalogue";
import { IS_TAURI } from "../../../lib/platform";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { Pane } from "./bits";
import { McpEditor, type McpEditorPreset } from "./McpEditor";
import { McpImport } from "./McpImport";
import { useMcpConnection } from "./useMcpConnection";
import { McpServerDetail, dotClass, hostOf } from "./McpServerDetail";
import styles from "./McpManagement.module.css";

export function McpServers({
  onLab,
  onEscapeInterceptChange,
}: {
  onLab: () => void;
  onEscapeInterceptChange: (handler: (() => void) | null) => void;
}) {
  const { t } = useTranslation();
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

  const connection = useMcpConnection(active);
  const { statusOf, refresh, act, startOAuth, setCopiedId } = connection;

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

            <section className={styles.detail}>
              {active && (
                <McpServerDetail
                  server={active}
                  connection={connection}
                  tab={tab}
                  setTab={setTab}
                  onBack={() => setDetail(false)}
                  onEdit={() => setEditor({ server: active })}
                  onDelete={() => setDeleting(true)}
                />
              )}
            </section>
          </div>
        )}
      </div>
    </Pane>
  );
}
