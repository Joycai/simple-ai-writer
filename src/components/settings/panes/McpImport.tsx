import { useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { McpDialog } from "./McpDialog";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import {
  GOOGLE_SLIDES_MCP_PRESET,
  parseMcpImport,
  readMcpServers,
  saveMcpServer,
  type McpImport as Entry,
} from "../../../lib/mcp/config";
import { mcpErrorCode } from "../../../lib/mcp/errors";
import styles from "./McpManagement.module.css";

const GOOGLE_SLIDES_EXAMPLE_JSON = JSON.stringify(
  {
    mcpServers: {
      slides: {
        serverUrl: GOOGLE_SLIDES_MCP_PRESET.url,
        oauth: {
          clientId: "YOUR_CLIENT_ID.apps.googleusercontent.com",
          clientSecret: "YOUR_CLIENT_SECRET",
          scopes: GOOGLE_SLIDES_MCP_PRESET.scopes,
        },
      },
    },
  },
  null,
  2,
);

export function McpImport({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported?: (serverId: string) => void;
}) {
  const { t } = useTranslation();
  const [raw, setRaw] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [replace, setReplace] = useState<Record<string, boolean>>({});
  const [results, setResults] = useState<Record<string, "saved" | "failed">>({});
  const [errorCode, setErrorCode] = useState<string>("");
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);

  const close = () => {
    if (busy) return;
    if (raw.trim() || entries.length > 0) {
      const allDone =
        entries.length > 0 &&
        entries.every(
          (e) =>
            results[e.name] === "saved" ||
            (readMcpServers().some((s) => s.name.toLowerCase() === e.name.toLowerCase()) &&
              !replace[e.name] &&
              Object.keys(results).length > 0),
        );
      if (allDone) onClose();
      else setDiscard(true);
    } else {
      onClose();
    }
  };

  const importAll = async () => {
    setBusy(true);
    let lastSavedId = "";
    for (const entry of entries) {
      if (results[entry.name] === "saved") continue;
      const old = readMcpServers().find(
        (s) => s.name.toLowerCase() === entry.name.toLowerCase(),
      );
      if (old && !replace[entry.name]) continue;
      try {
        const saved =
          entry.authType === "oauth" && entry.oauth
            ? await saveMcpServer({
                name: entry.name,
                url: entry.url,
                authType: "oauth",
                oauth: entry.oauth,
                id: old?.id,
                revision: old?.revision,
                enabled: true,
              })
            : await saveMcpServer({
                name: entry.name,
                url: entry.url,
                headers: entry.headers,
                authType: Object.keys(entry.headers).length > 0 ? "headers" : "none",
                id: old?.id,
                revision: old?.revision,
                enabled: true,
                replaceHeaders: true,
              });
        lastSavedId = saved.id;
        setResults((all) => ({ ...all, [entry.name]: "saved" }));
        setEntries((all) =>
          all.map((e) =>
            e.name === entry.name
              ? {
                  ...e,
                  headers: {},
                  oauth: e.oauth ? { ...e.oauth, clientSecret: undefined } : undefined,
                }
              : e,
          ),
        );
      } catch {
        setResults((all) => ({ ...all, [entry.name]: "failed" }));
      }
    }
    setRaw("");
    setBusy(false);
    if (lastSavedId) onImported?.(lastSavedId);
  };

  const existingServers = readMcpServers();

  return (
    <>
      <McpDialog busy={busy} variant="modal" onClose={close} title={t("mcp.import")}>
        <header className={styles.drawerHead}>
          <h2>{t("mcp.import")}</h2>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnGhost} ${styles.btnIconOnly}`}
            onClick={close}
            disabled={busy}
            aria-label={t("common.close")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className={styles.drawerBody}>
          {!entries.length ? (
            <>
              <div className={styles.field}>
                <div className={styles.fieldLabel}>
                  <label htmlFor="mcp-import-json">{t("mcp.importLabel")}</label>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                    onClick={() => {
                      setRaw(GOOGLE_SLIDES_EXAMPLE_JSON);
                      setErrorCode("");
                    }}
                  >
                    {t("mcp.manage.insertGoogleExample")}
                  </button>
                </div>
                <textarea
                  id="mcp-import-json"
                  className={`${styles.textarea} ${styles.textareaMono}`}
                  autoFocus
                  rows={11}
                  spellCheck={false}
                  autoComplete="off"
                  value={raw}
                  onChange={(e) => {
                    setRaw(e.target.value);
                    if (errorCode) setErrorCode("");
                  }}
                  placeholder={'{"mcpServers":{"search":{"url":"https://example.com/mcp"}}}'}
                />
                <p className={styles.fieldHint}>{t("mcp.manage.importPlaceholderHint")}</p>
              </div>
              {errorCode && (
                <p role="alert" className={styles.formError}>
                  {t(`mcp.manage.errors.${errorCode}`, {
                    defaultValue: t("mcp.manage.errors.json"),
                  })}
                </p>
              )}
            </>
          ) : (
            <>
              <p className={styles.importLead}>
                {t("mcp.manage.importPreviewCount", { count: entries.length })}
              </p>
              {entries.map((entry) => {
                const existing = existingServers.some(
                  (s) => s.name.toLowerCase() === entry.name.toLowerCase(),
                );
                const isOAuth = entry.authType === "oauth";
                const hasHeaders = Object.keys(entry.headers).length > 0;
                const authChipLabel = isOAuth
                  ? t("mcp.manage.importAuthOAuth")
                  : hasHeaders
                    ? t("mcp.manage.hasCredentials")
                    : t("mcp.manage.noAuth");

                return (
                  <div className={styles.importItem} key={entry.name}>
                    <div className={styles.importItemHead}>
                      <strong>{entry.name}</strong>
                      <span
                        className={`${styles.authChip} ${isOAuth ? styles.authChipOAuth : ""}`}
                      >
                        {authChipLabel}
                      </span>
                    </div>
                    <div className={styles.importItemUrl}>{entry.url}</div>
                    {existing && results[entry.name] !== "saved" && (
                      <label className={styles.importItemCheck}>
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={!!replace[entry.name]}
                          onChange={(e) =>
                            setReplace((all) => ({ ...all, [entry.name]: e.target.checked }))
                          }
                        />
                        {t("mcp.manage.replaceExisting")}
                      </label>
                    )}
                    {results[entry.name] && (
                      <p
                        role="status"
                        className={`${styles.importItemStatus} ${results[entry.name] === "failed" ? styles.importItemStatusErr : ""}`}
                      >
                        {t(
                          results[entry.name] === "saved"
                            ? "mcp.saved"
                            : "mcp.manage.errors.failed",
                        )}
                      </p>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>

        <footer className={styles.drawerFoot}>
          {entries.length > 0 && !Object.keys(results).length && (
            <button
              type="button"
              className={styles.btn}
              disabled={busy}
              onClick={() => setEntries([])}
            >
              {t("mcp.manage.backToJson")}
            </button>
          )}
          <span className={styles.drawerSpacer} />
          <button type="button" className={styles.btn} disabled={busy} onClick={close}>
            {t("common.close")}
          </button>
          {entries.length ? (
            <button
              type="button"
              disabled={
                busy ||
                entries.every(
                  (e) =>
                    results[e.name] === "saved" ||
                    (existingServers.some(
                      (s) => s.name.toLowerCase() === e.name.toLowerCase(),
                    ) &&
                      !replace[e.name]),
                )
              }
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void importAll()}
            >
              {t("mcp.manage.confirmImport")}
            </button>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={!raw.trim()}
              onClick={() => {
                try {
                  const parsed = parseMcpImport(raw);
                  if (
                    new Set(parsed.map((e) => e.name.toLowerCase())).size !== parsed.length
                  ) {
                    setErrorCode("duplicate");
                    return;
                  }
                  setEntries(parsed);
                  setErrorCode("");
                } catch (err) {
                  const code = mcpErrorCode(err);
                  setErrorCode(code === "oauth_config" ? "oauth_config" : "json");
                }
              }}
            >
              {t("mcp.manage.preview")}
            </button>
          )}
        </footer>
      </McpDialog>

      {discard && (
        <ConfirmDialog
          title={t("mcp.manage.discard")}
          message={t("mcp.manage.discardHint")}
          confirmLabel={t("mcp.manage.discard")}
          onClose={() => setDiscard(false)}
          onConfirm={onClose}
        />
      )}
    </>
  );
}
