import { useEffect, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X } from "lucide-react";
import { McpDialog } from "./McpDialog";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import {
  GOOGLE_SLIDES_MCP_PRESET,
  mcpAuthType,
  mcpHeaderNames,
  saveMcpServer,
  type McpServer,
} from "../../../lib/mcp/config";
import { mcpErrorCode } from "../../../lib/mcp/errors";
import { Toggle } from "./bits";
import styles from "./McpManagement.module.css";

export type McpEditorPreset = "google-slides" | "oauth-generic" | "custom";

type AuthChoice = "oauth" | "bearer" | "custom" | "none";
type SecretMode = "keep" | "replace" | "remove";
type Header = { name: string; value: string; saved: boolean; mode: SecretMode };

const AUTH_ORDER: AuthChoice[] = ["oauth", "bearer", "custom", "none"];

function isGoogleSlidesHost(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    return new URL(trimmed).hostname === "slidesmcp.googleapis.com";
  } catch {
    return trimmed.toLowerCase().includes("slidesmcp.googleapis.com");
  }
}

export function McpEditor({
  server,
  initialPreset = "google-slides",
  onClose,
  onSaved,
}: {
  server?: McpServer;
  initialPreset?: McpEditorPreset;
  onClose: () => void;
  onSaved: (s: McpServer, act: boolean) => void;
}) {
  const { t } = useTranslation();
  const isNew = !server;
  const existingAuth = server ? mcpAuthType(server) : undefined;

  const [preset, setPreset] = useState<McpEditorPreset>(initialPreset);
  const [name, setName] = useState(() => {
    if (server) return server.name;
    return initialPreset === "google-slides" ? GOOGLE_SLIDES_MCP_PRESET.name : "";
  });
  const [url, setUrl] = useState(() => {
    if (server) return server.url;
    return initialPreset === "google-slides" ? GOOGLE_SLIDES_MCP_PRESET.url : "";
  });
  const [enabled, setEnabled] = useState(server?.enabled ?? true);

  const [auth, setAuth] = useState<AuthChoice>(() => {
    if (!server) return initialPreset === "custom" ? "bearer" : "oauth";
    if (existingAuth === "oauth") return "oauth";
    if (existingAuth === "none") return "none";
    return "custom";
  });

  // OAuth fields
  const [clientId, setClientId] = useState(() => server?.oauth?.clientId ?? "");
  const [hasSavedSecret] = useState(() => Boolean(server?.oauth?.hasClientSecret));
  const [secretMode, setSecretMode] = useState<SecretMode>("keep");
  const [clientSecret, setClientSecret] = useState("");
  const [scopesText, setScopesText] = useState(() => {
    if (server?.oauth) return server.oauth.scopes.join(" ");
    if (!server && initialPreset === "google-slides") {
      return GOOGLE_SLIDES_MCP_PRESET.scopes.join(" ");
    }
    return "";
  });
  const [authEndpoint, setAuthEndpoint] = useState(() => {
    if (server?.oauth) return server.oauth.authorizationEndpoint ?? "";
    if (!server && initialPreset === "google-slides") {
      return GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint;
    }
    return "";
  });
  const [tokenEndpoint, setTokenEndpoint] = useState(() => {
    if (server?.oauth) return server.oauth.tokenEndpoint ?? "";
    if (!server && initialPreset === "google-slides") {
      return GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint;
    }
    return "";
  });
  const [revokeEndpoint, setRevokeEndpoint] = useState(() => {
    if (server?.oauth) return server.oauth.revocationEndpoint ?? "";
    if (!server && initialPreset === "google-slides") {
      return GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint;
    }
    return "";
  });
  const [resource, setResource] = useState(() => server?.oauth?.resource ?? "");

  // Bearer / Custom header fields
  const [hasSavedBearer, setHasSavedBearer] = useState(false);
  const [bearerMode, setBearerMode] = useState<"keep" | "replace">("replace");
  const [token, setToken] = useState("");
  const [headers, setHeaders] = useState<Header[]>(() =>
    !server && initialPreset === "custom"
      ? [{ name: "Authorization", value: "", saved: false, mode: "replace" }]
      : [],
  );

  const [dirty, setDirty] = useState(false);
  const [credentialsChanged, setCredentialsChanged] = useState(false);
  const [loading, setLoading] = useState(() => Boolean(server && existingAuth !== "oauth"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);

  useEffect(() => {
    if (!server || existingAuth === "oauth") return;
    let live = true;
    void mcpHeaderNames(server)
      .then((names) => {
        if (!live) return;
        if (names.length === 1 && names[0].toLowerCase() === "authorization") {
          setAuth("bearer");
          setHasSavedBearer(true);
          setBearerMode("keep");
          setHeaders([{ name: names[0], value: "", saved: true, mode: "keep" }]);
        } else if (names.length > 0) {
          setAuth("custom");
          setHeaders(names.map((n) => ({ name: n, value: "", saved: true, mode: "keep" })));
        } else {
          setAuth("none");
          setHeaders([]);
        }
      })
      .catch(() => {
        if (live) setError("credentials");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [server, existingAuth]);

  const applyPreset = (next: McpEditorPreset) => {
    setPreset(next);
    setError("");
    setDirty(true);
    setCredentialsChanged(true);
    if (next === "google-slides") {
      setName(GOOGLE_SLIDES_MCP_PRESET.name);
      setUrl(GOOGLE_SLIDES_MCP_PRESET.url);
      setAuth("oauth");
      setClientId("");
      setClientSecret("");
      setScopesText(GOOGLE_SLIDES_MCP_PRESET.scopes.join(" "));
      setAuthEndpoint(GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint);
      setTokenEndpoint(GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint);
      setRevokeEndpoint(GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint);
      setResource("");
    } else if (next === "oauth-generic") {
      setName("");
      setUrl("");
      setAuth("oauth");
      setClientId("");
      setClientSecret("");
      setScopesText("");
      setAuthEndpoint("");
      setTokenEndpoint("");
      setRevokeEndpoint("");
      setResource("");
    } else {
      setName("");
      setUrl("");
      setAuth("bearer");
      setToken("");
      setHeaders([{ name: "Authorization", value: "", saved: false, mode: "replace" }]);
      setScopesText("");
      setAuthEndpoint("");
      setTokenEndpoint("");
      setRevokeEndpoint("");
      setResource("");
    }
  };

  const close = () => {
    if (busy) return;
    if (dirty) setDiscard(true);
    else onClose();
  };

  const changeHeader = (index: number, patch: Partial<Header>) => {
    setDirty(true);
    setCredentialsChanged(true);
    setHeaders((all) => all.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const selectAuth = (next: AuthChoice) => {
    setAuth(next);
    setDirty(true);
    setError("");
    if (next === "bearer" && hasSavedBearer && existingAuth === "headers") {
      setBearerMode("keep");
      setCredentialsChanged(false);
    } else {
      setCredentialsChanged(true);
      if (next !== "custom") {
        setHeaders((all) => all.map((h) => ({ ...h, mode: "remove" })));
      } else if (!headers.length) {
        setHeaders([{ name: "", value: "", saved: false, mode: "replace" }]);
      } else {
        setHeaders((all) =>
          all.map((h) => (h.saved && h.mode === "remove" ? { ...h, mode: "keep" } : h)),
        );
      }
    }
  };

  const onAuthKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = AUTH_ORDER.indexOf(auth);
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = AUTH_ORDER[(idx + 1) % AUTH_ORDER.length];
      selectAuth(next);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = AUTH_ORDER[(idx - 1 + AUTH_ORDER.length) % AUTH_ORDER.length];
      selectAuth(next);
    }
  };

  const isGoogle =
    isGoogleSlidesHost(url) || (isNew && !url.trim() && preset === "google-slides");

  const scopesList = scopesText.trim().split(/\s+/).filter(Boolean);

  const toggleGoogleScope = (scopeId: string) => {
    const next = scopesList.includes(scopeId)
      ? scopesList.filter((s) => s !== scopeId)
      : [...scopesList, scopeId];
    setScopesText(next.join(" "));
    setDirty(true);
  };

  const googleScopeLabel = (scopeId: string): string => {
    if (scopeId === "https://www.googleapis.com/auth/presentations.readonly") {
      return t("mcp.manage.editor.scopeReadonly");
    }
    if (scopeId === "https://www.googleapis.com/auth/presentations") {
      return t("mcp.manage.editor.scopeWrite");
    }
    if (scopeId === "https://www.googleapis.com/auth/drive.file") {
      return t("mcp.manage.editor.scopeDriveFile");
    }
    return scopeId;
  };

  const save = async (actAfter: boolean) => {
    if (busy || loading) return;
    setError("");

    if (auth === "oauth") {
      const trimmedId = clientId.trim();
      if (!trimmedId || trimmedId.length > 512 || /\s/.test(trimmedId)) {
        setError("oauth_config");
        return;
      }
      const hasAuthEp = Boolean(authEndpoint.trim());
      const hasTokenEp = Boolean(tokenEndpoint.trim());
      if (hasAuthEp !== hasTokenEp) {
        setError("oauth_config");
        return;
      }

      let secretPatch: string | null | undefined;
      if (hasSavedSecret) {
        if (secretMode === "keep") secretPatch = undefined;
        else if (secretMode === "remove") secretPatch = null;
        else secretPatch = clientSecret.trim() || null;
      } else {
        secretPatch = clientSecret.trim() || undefined;
      }

      setBusy(true);
      try {
        const saved = await saveMcpServer({
          id: server?.id,
          revision: server?.revision,
          name,
          url,
          enabled,
          authType: "oauth",
          oauth: {
            clientId: trimmedId,
            scopes: scopesList,
            authorizationEndpoint: authEndpoint.trim() || undefined,
            tokenEndpoint: tokenEndpoint.trim() || undefined,
            revocationEndpoint: revokeEndpoint.trim() || undefined,
            resource: resource.trim() || undefined,
            clientSecret: secretPatch,
          },
        });
        setClientSecret("");
        setToken("");
        setHeaders([]);
        onSaved(saved, actAfter);
      } catch (e) {
        setError(mcpErrorCode(e));
      } finally {
        setBusy(false);
      }
      return;
    }

    let patch: Record<string, string | null> | undefined;
    let remainingHeaderCount = 0;

    if (auth === "bearer") {
      if (server && hasSavedBearer && bearerMode === "keep" && !credentialsChanged) {
        patch = undefined;
        remainingHeaderCount = 1;
      } else {
        const trimmedToken = token.trim();
        if (!trimmedToken || /\s/.test(trimmedToken)) {
          setError("token");
          return;
        }
        patch = { Authorization: `Bearer ${trimmedToken}` };
        remainingHeaderCount = 1;
      }
    } else if (auth === "custom") {
      if (!server || credentialsChanged) {
        patch = {};
        const names = new Set<string>();
        for (const h of headers) {
          if (!h.name.trim() || names.has(h.name.toLowerCase())) {
            setError("headers");
            return;
          }
          names.add(h.name.toLowerCase());
          if (h.mode === "keep" && h.saved) {
            remainingHeaderCount++;
            continue;
          }
          if (h.mode !== "remove" && !h.value.trim()) {
            setError("headers");
            return;
          }
          if (h.mode !== "remove") remainingHeaderCount++;
          patch[h.name] = h.mode === "remove" ? null : h.value;
        }
      } else {
        remainingHeaderCount = headers.filter((h) => h.mode !== "remove").length;
      }
    } else {
      patch = !server || credentialsChanged || existingAuth === "oauth" ? {} : undefined;
      remainingHeaderCount = 0;
    }

    const targetAuthType =
      auth === "none" || (auth === "custom" && remainingHeaderCount === 0) ? "none" : "headers";

    setBusy(true);
    try {
      const saved = await saveMcpServer({
        id: server?.id,
        revision: server?.revision,
        name,
        url,
        enabled,
        authType: targetAuthType,
        headers: patch,
        replaceHeaders: auth !== "custom",
      });
      setToken("");
      setClientSecret("");
      setHeaders([]);
      onSaved(saved, actAfter);
    } catch (e) {
      setError(mcpErrorCode(e));
    } finally {
      setBusy(false);
    }
  };

  const title = server
    ? t("mcp.manage.editor.editTitlePrefix", { name: server.name })
    : t("mcp.manage.add");

  const defaultOpenAdvanced = Boolean(
    server?.oauth?.authorizationEndpoint && !isGoogleSlidesHost(url),
  );

  return (
    <>
      <McpDialog busy={busy} onClose={close} title={title}>
        <header className={styles.drawerHead}>
          <h2>{title}</h2>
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

        <form
          className={styles.drawerBody}
          id="mcp-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void save(false);
          }}
        >
          <fieldset disabled={busy || loading}>
            {isNew && (
              <div
                className={styles.presetBar}
                role="group"
                aria-label={t("mcp.manage.editor.presetsAria")}
              >
                <button
                  type="button"
                  className={`${styles.presetCard} ${preset === "google-slides" ? styles.presetCardActive : ""}`}
                  aria-pressed={preset === "google-slides"}
                  onClick={() => applyPreset("google-slides")}
                >
                  <strong>{t("mcp.manage.editor.presetGoogleTitle")}</strong>
                  <small>{t("mcp.manage.editor.presetGoogleSub")}</small>
                </button>
                <button
                  type="button"
                  className={`${styles.presetCard} ${preset === "oauth-generic" ? styles.presetCardActive : ""}`}
                  aria-pressed={preset === "oauth-generic"}
                  onClick={() => applyPreset("oauth-generic")}
                >
                  <strong>{t("mcp.manage.editor.presetOAuthTitle")}</strong>
                  <small>{t("mcp.manage.editor.presetOAuthSub")}</small>
                </button>
                <button
                  type="button"
                  className={`${styles.presetCard} ${preset === "custom" ? styles.presetCardActive : ""}`}
                  aria-pressed={preset === "custom"}
                  onClick={() => applyPreset("custom")}
                >
                  <strong>{t("mcp.manage.editor.presetCustomTitle")}</strong>
                  <small>{t("mcp.manage.editor.presetCustomSub")}</small>
                </button>
              </div>
            )}

            {/* Section 1: Identity & endpoint */}
            <div className={styles.formSec}>
              <div className={styles.formSecTitle}>{t("mcp.manage.editor.secIdentity")}</div>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="mcp-name">
                  <span>{t("mcp.manage.name")}</span>
                  <small>{t("mcp.manage.editor.nameSlashHint")}</small>
                </label>
                <input
                  id="mcp-name"
                  className={styles.input}
                  autoFocus
                  maxLength={100}
                  value={name}
                  placeholder={t("mcp.manage.editor.namePlaceholder")}
                  onChange={(e) => {
                    setName(e.target.value);
                    setDirty(true);
                  }}
                  required
                />
              </div>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="mcp-url">
                  <span>{t("mcp.manage.url")}</span>
                  <small>{t("mcp.manage.editor.urlHttpsHint")}</small>
                </label>
                <input
                  id="mcp-url"
                  className={`${styles.input} ${styles.inputMono}`}
                  type="url"
                  value={url}
                  placeholder={
                    auth === "oauth"
                      ? GOOGLE_SLIDES_MCP_PRESET.url
                      : "https://example.com/mcp"
                  }
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setDirty(true);
                  }}
                  required
                />
                {isGoogle && (
                  <div className={styles.endpointSwitch}>
                    <button
                      type="button"
                      className={`${styles.epOpt} ${url.trim() === GOOGLE_SLIDES_MCP_PRESET.url ? styles.epOptActive : ""}`}
                      onClick={() => {
                        setUrl(GOOGLE_SLIDES_MCP_PRESET.url);
                        setDirty(true);
                      }}
                    >
                      {t("mcp.manage.editor.epV1Self")}
                    </button>
                    <button
                      type="button"
                      className={`${styles.epOpt} ${url.trim() === GOOGLE_SLIDES_MCP_PRESET.primaryUrl ? styles.epOptActive : ""}`}
                      onClick={() => {
                        setUrl(GOOGLE_SLIDES_MCP_PRESET.primaryUrl);
                        setDirty(true);
                      }}
                    >
                      {t("mcp.manage.editor.epV1Primary")}
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Section 2: Authentication */}
            <div className={styles.formSec}>
              <div className={styles.formSecTitle}>{t("mcp.manage.editor.secAuth")}</div>

              <div
                className={styles.authModes}
                role="radiogroup"
                aria-label={t("mcp.manage.auth")}
                onKeyDown={onAuthKeyDown}
              >
                {(
                  [
                    ["oauth", t("mcp.manage.editor.modeOAuth"), t("mcp.manage.editor.modeOAuthSub")],
                    ["bearer", t("mcp.manage.editor.modeBearer"), t("mcp.manage.editor.modeBearerSub")],
                    ["custom", t("mcp.manage.editor.modeHeaders"), t("mcp.manage.editor.modeHeadersSub")],
                    ["none", t("mcp.manage.editor.modeNone"), t("mcp.manage.editor.modeNoneSub")],
                  ] as const
                ).map(([val, label, sub]) => {
                  const checked = auth === val;
                  return (
                    <button
                      key={val}
                      type="button"
                      className={`${styles.authMode} ${checked ? styles.authModeActive : ""}`}
                      role="radio"
                      aria-checked={checked}
                      onClick={() => selectAuth(val)}
                    >
                      <div className={styles.authModeTitle}>
                        <span className={styles.radioDot} aria-hidden="true" />
                        {label}
                      </div>
                      <div className={styles.authModeSub}>{sub}</div>
                    </button>
                  );
                })}
              </div>

              {auth === "oauth" && (
                <div className={styles.authSection}>
                  <div className={styles.field}>
                    <label className={styles.fieldLabel} htmlFor="mcp-client-id">
                      <span>{t("mcp.manage.editor.clientId")}</span>
                      <small>{t("mcp.manage.editor.clientIdReq")}</small>
                    </label>
                    <input
                      id="mcp-client-id"
                      className={`${styles.input} ${styles.inputMono}`}
                      spellCheck={false}
                      autoComplete="off"
                      value={clientId}
                      placeholder="xxxx.apps.googleusercontent.com"
                      onChange={(e) => {
                        setClientId(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </div>

                  <div className={styles.field}>
                    <label className={styles.fieldLabel} htmlFor="mcp-client-secret">
                      <span>{t("mcp.manage.editor.clientSecret")}</span>
                      <small>
                        {hasSavedSecret
                          ? t("mcp.manage.keepSecret")
                          : t("mcp.manage.editor.clientSecretHintNew")}
                      </small>
                    </label>

                    {hasSavedSecret && secretMode !== "replace" ? (
                      <div className={styles.secretRow}>
                        <span className={secretMode === "remove" ? styles.secretRemoveText : ""}>
                          {secretMode === "remove"
                            ? t("mcp.manage.willRemove")
                            : t("mcp.manage.oauth.secretSaved")}
                        </span>
                        <div className={styles.btnGroup}>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSm}`}
                            onClick={() => {
                              setSecretMode("replace");
                              setClientSecret("");
                              setDirty(true);
                            }}
                          >
                            {t("mcp.manage.replace")}
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                            onClick={() => {
                              setSecretMode(secretMode === "remove" ? "keep" : "remove");
                              setDirty(true);
                            }}
                          >
                            {secretMode === "remove"
                              ? t("mcp.manage.keep")
                              : t("mcp.manage.editor.removeSecret")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <input
                          id="mcp-client-secret"
                          className={`${styles.input} ${styles.inputMono}`}
                          type="password"
                          autoComplete="off"
                          value={clientSecret}
                          placeholder={t("mcp.manage.editor.clientSecretPlaceholder")}
                          onChange={(e) => {
                            setClientSecret(e.target.value);
                            setDirty(true);
                          }}
                        />
                        {hasSavedSecret && (
                          <div className={styles.fieldHint}>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                              onClick={() => {
                                setSecretMode("keep");
                                setClientSecret("");
                              }}
                            >
                              {t("mcp.manage.keep")}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className={styles.field}>
                    <label className={styles.fieldLabel} htmlFor="mcp-scopes">
                      <span>{t("mcp.manage.editor.scopesTitle")}</span>
                      <small>{t("mcp.manage.editor.scopesMinHint")}</small>
                    </label>
                    {isGoogle && (
                      <div className={styles.scopeChips}>
                        {GOOGLE_SLIDES_MCP_PRESET.recommendedScopes.map((sc) => {
                          const on = scopesList.includes(sc);
                          return (
                            <button
                              key={sc}
                              type="button"
                              className={`${styles.scopeChip} ${on ? styles.scopeChipActive : ""}`}
                              aria-pressed={on}
                              onClick={() => toggleGoogleScope(sc)}
                            >
                              {on ? "✓" : "+"} {googleScopeLabel(sc)}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <input
                      id="mcp-scopes"
                      className={`${styles.input} ${styles.inputMono}`}
                      spellCheck={false}
                      value={scopesText}
                      placeholder={t("mcp.manage.editor.scopesPlaceholder")}
                      onChange={(e) => {
                        setScopesText(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </div>

                  {isGoogle && (
                    <div className={styles.guideBox}>
                      <strong>{t("mcp.manage.editor.googleChecklistTitle")}</strong>
                      <ol>
                        <li>{t("mcp.manage.editor.googleCheck1")}</li>
                        <li>{t("mcp.manage.editor.googleCheck2")}</li>
                        <li>{t("mcp.manage.editor.googleCheck3")}</li>
                      </ol>
                    </div>
                  )}

                  <details className={styles.advFold} open={defaultOpenAdvanced || undefined}>
                    <summary>{t("mcp.manage.editor.advancedSummary")}</summary>
                    <div className={styles.advInner}>
                      <div className={styles.field}>
                        <label className={styles.fieldLabel} htmlFor="mcp-auth-ep">
                          <span>{t("mcp.manage.editor.authEndpoint")}</span>
                        </label>
                        <input
                          id="mcp-auth-ep"
                          className={`${styles.input} ${styles.inputMono}`}
                          spellCheck={false}
                          value={authEndpoint}
                          placeholder={GOOGLE_SLIDES_MCP_PRESET.authorizationEndpoint}
                          onChange={(e) => {
                            setAuthEndpoint(e.target.value);
                            setDirty(true);
                          }}
                        />
                      </div>
                      <div className={styles.field}>
                        <label className={styles.fieldLabel} htmlFor="mcp-token-ep">
                          <span>{t("mcp.manage.editor.tokenEndpoint")}</span>
                        </label>
                        <input
                          id="mcp-token-ep"
                          className={`${styles.input} ${styles.inputMono}`}
                          spellCheck={false}
                          value={tokenEndpoint}
                          placeholder={GOOGLE_SLIDES_MCP_PRESET.tokenEndpoint}
                          onChange={(e) => {
                            setTokenEndpoint(e.target.value);
                            setDirty(true);
                          }}
                        />
                      </div>
                      <div className={styles.field}>
                        <label className={styles.fieldLabel} htmlFor="mcp-revoke-ep">
                          <span>{t("mcp.manage.editor.revocationEndpoint")}</span>
                          <small>{t("mcp.manage.editor.revocationOptional")}</small>
                        </label>
                        <input
                          id="mcp-revoke-ep"
                          className={`${styles.input} ${styles.inputMono}`}
                          spellCheck={false}
                          value={revokeEndpoint}
                          placeholder={GOOGLE_SLIDES_MCP_PRESET.revocationEndpoint}
                          onChange={(e) => {
                            setRevokeEndpoint(e.target.value);
                            setDirty(true);
                          }}
                        />
                      </div>
                      <div className={styles.field}>
                        <label className={styles.fieldLabel} htmlFor="mcp-resource">
                          <span>{t("mcp.manage.editor.resourceLabel")}</span>
                          <small>{t("mcp.manage.editor.resourceOptional")}</small>
                        </label>
                        <input
                          id="mcp-resource"
                          className={`${styles.input} ${styles.inputMono}`}
                          spellCheck={false}
                          value={resource}
                          placeholder="https://example.com/mcp"
                          onChange={(e) => {
                            setResource(e.target.value);
                            setDirty(true);
                          }}
                        />
                      </div>
                    </div>
                  </details>
                </div>
              )}

              {auth === "bearer" && (
                <div className={styles.authSection}>
                  <div className={styles.field}>
                    <label className={styles.fieldLabel} htmlFor="mcp-bearer">
                      <span>{t("mcp.manage.editor.bearerLabel")}</span>
                      <small>{t("mcp.manage.editor.bearerKeyringHint")}</small>
                    </label>
                    {server && hasSavedBearer && bearerMode === "keep" ? (
                      <div className={styles.secretRow}>
                        <span>{t("mcp.manage.secretSaved")}</span>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnSm}`}
                          onClick={() => {
                            setBearerMode("replace");
                            setCredentialsChanged(true);
                            setDirty(true);
                          }}
                        >
                          {t("mcp.manage.replace")}
                        </button>
                      </div>
                    ) : (
                      <>
                        <input
                          id="mcp-bearer"
                          className={`${styles.input} ${styles.inputMono}`}
                          type="password"
                          autoComplete="off"
                          value={token}
                          placeholder={t("mcp.manage.editor.bearerPlaceholder")}
                          onChange={(e) => {
                            setToken(e.target.value);
                            setDirty(true);
                            setCredentialsChanged(true);
                          }}
                        />
                        <p className={styles.fieldHint}>{t("mcp.manage.tokenHint")}</p>
                        {server && hasSavedBearer && (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                            onClick={() => {
                              setBearerMode("keep");
                              setToken("");
                              setCredentialsChanged(false);
                            }}
                          >
                            {t("mcp.manage.keep")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {auth === "custom" && (
                <div className={styles.authSection}>
                  <p className={styles.fieldHint}>{t("mcp.manage.keepSecret")}</p>
                  {headers.map((h, i) => (
                    <div className={styles.hdrRow} key={i}>
                      <input
                        className={`${styles.input} ${styles.inputMono}`}
                        aria-label={t("mcp.manage.headerName")}
                        disabled={h.saved}
                        value={h.name}
                        placeholder={t("mcp.manage.headerName")}
                        onChange={(e) => changeHeader(i, { name: e.target.value })}
                      />
                      {h.saved && h.mode === "keep" ? (
                        <span className={styles.hdrSavedCell}>{t("mcp.manage.secretSaved")}</span>
                      ) : h.mode === "remove" ? (
                        <span className={`${styles.hdrSavedCell} ${styles.secretRemoveText}`}>
                          {t("mcp.manage.willRemove")}
                        </span>
                      ) : (
                        <input
                          className={`${styles.input} ${styles.inputMono}`}
                          type="password"
                          autoComplete="off"
                          aria-label={t("mcp.manage.headerValue")}
                          placeholder={t("mcp.manage.headerValue")}
                          value={h.value}
                          onChange={(e) => changeHeader(i, { value: e.target.value })}
                        />
                      )}
                      <div className={styles.hdrActions}>
                        {h.saved && (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSm}`}
                            onClick={() =>
                              changeHeader(i, {
                                mode: h.mode === "keep" ? "replace" : "keep",
                                value: "",
                              })
                            }
                          >
                            {t(h.mode === "keep" ? "mcp.manage.replace" : "mcp.manage.keep")}
                          </button>
                        )}
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost} ${styles.btnIconOnly}`}
                          aria-label={t("mcp.manage.removeHeader")}
                          onClick={() => {
                            if (h.saved) {
                              changeHeader(i, { mode: "remove" });
                            } else {
                              setHeaders((all) => all.filter((_, index) => index !== i));
                              setDirty(true);
                              setCredentialsChanged(true);
                            }
                          }}
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  ))}
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    onClick={() => {
                      setHeaders((all) => [
                        ...all,
                        { name: "", value: "", saved: false, mode: "replace" },
                      ]);
                      setDirty(true);
                      setCredentialsChanged(true);
                    }}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t("mcp.manage.addHeader")}
                  </button>
                </div>
              )}

              {auth === "none" && (
                <p className={styles.fieldHint}>{t("mcp.manage.editor.noneDesc")}</p>
              )}
            </div>

            {/* Section 3: Status */}
            <div className={styles.formSec}>
              <div className={styles.formSecTitle}>{t("mcp.manage.editor.secStatus")}</div>
              <div className={styles.switchRow}>
                <div>
                  <strong>{t("mcp.manage.editor.enableAfterSave")}</strong>
                  <small>{t("mcp.manage.editor.enableAfterSaveDesc")}</small>
                </div>
                <Toggle
                  on={enabled}
                  onChange={(v) => {
                    setEnabled(v);
                    setDirty(true);
                  }}
                  label={t("mcp.manage.enabled")}
                />
              </div>
              <p className={styles.fieldHint}>{t("mcp.manage.saveHint")}</p>
            </div>
          </fieldset>

          {error && (
            <p className={styles.formError} role="alert">
              {t(`mcp.manage.errors.${error}`, { defaultValue: t("mcp.manage.errors.failed") })}
            </p>
          )}
        </form>

        <footer className={styles.drawerFoot}>
          <button type="button" className={styles.btn} disabled={busy} onClick={close}>
            {t("common.cancel")}
          </button>
          <span className={styles.drawerSpacer} />
          <button
            type="submit"
            form="mcp-editor"
            className={styles.btn}
            disabled={busy || loading}
          >
            {t("common.save")}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy || loading}
            onClick={() => void save(true)}
          >
            {t(auth === "oauth" ? "mcp.manage.saveAuthorize" : "mcp.manage.saveCheck")}
          </button>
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
