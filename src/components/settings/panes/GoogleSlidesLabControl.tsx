import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  clearCustomOAuthClient,
  hasBuiltInOAuthClient,
  hasStoredCustomClientSecret,
  readCustomClientId,
  saveCustomOAuthClient,
} from "../../../lib/googleSlides";
import { useGoogleSlidesStore } from "../../../stores/googleSlidesStore";
import ui from "../settingsUi.module.css";
import styles from "./Lab.module.css";

const GOOGLE_CLOUD_CONSOLE_URL = "https://console.cloud.google.com/apis/credentials";

/**
 * Settings → AI 配置 → 实验室: Google account OAuth connection & Desktop
 * OAuth client config rendered inside the Google Slides Lab row's foot.
 */
export function GoogleSlidesLabControl({ betaOn }: { betaOn: boolean }) {
  const { t, i18n } = useTranslation();
  const account = useGoogleSlidesStore((s) => s.account);
  const authStatus = useGoogleSlidesStore((s) => s.authStatus);
  const authError = useGoogleSlidesStore((s) => s.authError);
  const connectAccount = useGoogleSlidesStore((s) => s.connectAccount);
  const cancelConnect = useGoogleSlidesStore((s) => s.cancelConnect);
  const disconnectAccount = useGoogleSlidesStore((s) => s.disconnectAccount);

  const builtInClient = hasBuiltInOAuthClient();
  const [savedClientId, setSavedClientId] = useState(() => readCustomClientId());
  const [clientId, setClientId] = useState(() => readCustomClientId());
  const [clientSecret, setClientSecret] = useState("");
  const [hasSavedSecret, setHasSavedSecret] = useState(false);
  const [showClientForm, setShowClientForm] = useState(() => !builtInClient && !readCustomClientId());
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [busyDisconnect, setBusyDisconnect] = useState(false);

  useEffect(() => {
    let live = true;
    void hasStoredCustomClientSecret().then((has) => {
      if (live) setHasSavedSecret(has);
    });
    return () => {
      live = false;
    };
  }, [clientId]);

  const needsClientConfig = !builtInClient && !savedClientId;
  const clientConfigVisible = betaOn && showClientForm;

  const onSaveClient = async () => {
    setStatusNotice(null);
    setClientError(null);
    try {
      const trimmedId = clientId.trim();
      await saveCustomOAuthClient(clientId, clientSecret);
      setClientId(trimmedId);
      setSavedClientId(trimmedId);
      setClientSecret("");
      setHasSavedSecret(await hasStoredCustomClientSecret());
      setStatusNotice(t("systemSettings.lab.googleSlidesClientSaved"));
    } catch (err) {
      setClientError(err instanceof Error ? err.message : String(err));
    }
  };

  const onClearClient = async () => {
    setStatusNotice(null);
    setClientError(null);
    try {
      await clearCustomOAuthClient();
      setSavedClientId("");
      setClientId("");
      setClientSecret("");
      setHasSavedSecret(false);
    } catch (err) {
      setClientError(err instanceof Error ? err.message : String(err));
    }
  };

  const onDisconnect = async () => {
    setBusyDisconnect(true);
    setStatusNotice(null);
    try {
      const { revokedRemotely } = await disconnectAccount();
      setStatusNotice(
        revokedRemotely
          ? t("systemSettings.lab.googleSlidesDisconnected")
          : t("systemSettings.lab.googleSlidesDisconnectedLocalOnly"),
      );
    } finally {
      setBusyDisconnect(false);
    }
  };

  return (
    <div className={styles.googleBox}>
      {!betaOn && <div className={ui.rowDesc}>{t("systemSettings.lab.googleSlidesOffHint")}</div>}

      {(betaOn || account) && (
        <div className={styles.googleAccountBar}>
          {authStatus === "authorizing" ? (
            <div className={styles.googleRow}>
              <span className={styles.googleStatusText}>
                {t("systemSettings.lab.googleSlidesConnecting")}
              </span>
              <button
                type="button"
                className={styles.googleBtnSecondary}
                onClick={() => void cancelConnect()}
              >
                {t("systemSettings.lab.googleSlidesCancelAuth")}
              </button>
            </div>
          ) : account ? (
            <>
              <div className={styles.googleRow}>
                <div className={styles.googleAccountMeta}>
                  <span className={styles.googleDot} aria-hidden />
                  <span className={styles.googleAccountLabel}>
                    {t("systemSettings.lab.googleSlidesConnectedAs")}
                  </span>
                  <span className={styles.googleEmail}>
                    {account.displayName ? `${account.displayName} (${account.email})` : account.email}
                  </span>
                </div>
                <div className={styles.googleBtnGroup}>
                  {betaOn && (
                    <button
                      type="button"
                      className={styles.googleBtnSecondary}
                      disabled={busyDisconnect || needsClientConfig}
                      onClick={() => {
                        setStatusNotice(null);
                        void connectAccount(i18n.language);
                      }}
                    >
                      {t("systemSettings.lab.googleSlidesSwitchAccount")}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.googleBtnSecondary}
                    disabled={busyDisconnect}
                    onClick={() => void onDisconnect()}
                  >
                    {t("systemSettings.lab.googleSlidesDisconnect")}
                  </button>
                </div>
              </div>
              <div className={styles.subHint} style={{ paddingLeft: 0 }}>
                {t("systemSettings.lab.googleSlidesScopeNote")}
              </div>
            </>
          ) : (
            <div className={styles.googleRow}>
              <button
                type="button"
                className={styles.allowAddBtn}
                disabled={needsClientConfig}
                onClick={() => {
                  setStatusNotice(null);
                  void connectAccount(i18n.language);
                }}
              >
                {t("systemSettings.lab.googleSlidesConnect")}
              </button>
              <button
                type="button"
                className={`${styles.goLink} ${styles.googleToggleLink}`}
                aria-expanded={clientConfigVisible}
                onClick={() => setShowClientForm((v) => !v)}
              >
                {t("systemSettings.lab.googleSlidesClientToggle")}
                {clientConfigVisible ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              </button>
            </div>
          )}

          {account && betaOn && (
            <div>
              <button
                type="button"
                className={`${styles.goLink} ${styles.googleToggleLink}`}
                aria-expanded={clientConfigVisible}
                onClick={() => setShowClientForm((v) => !v)}
              >
                {t("systemSettings.lab.googleSlidesClientToggle")}
                {clientConfigVisible ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              </button>
            </div>
          )}

          {authStatus === "error" && authError && (
            <div className={styles.allowError} role="alert">
              {t("systemSettings.lab.googleSlidesAuthFailed")} {authError}
            </div>
          )}
          {clientError && (
            <div className={styles.allowError} role="alert">
              {clientError}
            </div>
          )}
          {statusNotice && <div className={styles.allowFoot}>{statusNotice}</div>}

          {clientConfigVisible && (
            <div className={styles.googleClientForm}>
              <div className={styles.googleHintRow}>
                <span className={styles.allowDesc}>{t("systemSettings.lab.googleSlidesClientHint")}</span>
                <button
                  type="button"
                  className={`${styles.goLink} ${styles.googleExternalLink}`}
                  onClick={() => void openUrl(GOOGLE_CLOUD_CONSOLE_URL).catch(() => {})}
                >
                  {t("systemSettings.lab.googleSlidesOpenConsole")}
                  <ExternalLink size={12} aria-hidden />
                </button>
              </div>
              <label className={styles.googleField}>
                <span className={styles.googleFieldLabel}>
                  {t("systemSettings.lab.googleSlidesClientIdLabel")}
                </span>
                <input
                  className={styles.googleFieldInput}
                  type="text"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder={t("systemSettings.lab.googleSlidesClientIdPlaceholder")}
                  spellCheck={false}
                />
              </label>
              <label className={styles.googleField}>
                <span className={styles.googleFieldLabel}>
                  {t("systemSettings.lab.googleSlidesClientSecretLabel")}
                  {hasSavedSecret ? ` · ${t("systemSettings.lab.googleSlidesClientSecretSaved")}` : ""}
                </span>
                <input
                  className={styles.googleFieldInput}
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder={t("systemSettings.lab.googleSlidesClientSecretPlaceholder")}
                  spellCheck={false}
                />
              </label>
              <div className={styles.googleBtnGroup}>
                <button
                  type="button"
                  className={styles.allowAddBtn}
                  disabled={!clientId.trim()}
                  onClick={() => void onSaveClient()}
                >
                  {t("systemSettings.lab.googleSlidesSaveClient")}
                </button>
                {savedClientId && (
                  <button
                    type="button"
                    className={styles.googleBtnSecondary}
                    onClick={() => void onClearClient()}
                  >
                    {t("systemSettings.lab.googleSlidesClearClient")}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
