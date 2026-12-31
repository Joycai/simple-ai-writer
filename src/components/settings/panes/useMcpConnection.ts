import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { connectionRevision, mcpAuthType, type McpServer } from "../../../lib/mcp/config";
import { authorizeMcpServer, disconnectMcpOAuth, mcpOAuthPhase } from "../../../lib/mcp/oauth";
import { browseCatalogue, catalogueState, refreshCatalogue } from "../../../lib/mcp/catalogue";
import { mcpErrorCode } from "../../../lib/mcp/errors";
import { IS_TAURI } from "../../../lib/platform";

export type StatusTone = "ok" | "warn" | "err" | "off";

// Keep in-flight notices and timers keyed by server across detail switches.
export function useMcpConnection(active?: McpServer) {
  const { t, i18n } = useTranslation();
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

  const copyUrl = (s: McpServer) => {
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
  };

  const dismissNotice = (s: McpServer) => setSoftNotices((all) => ({ ...all, [s.id]: "" }));
  const dismissError = (s: McpServer, key?: string) => {
    if (errors[s.id]) setErrors((all) => ({ ...all, [s.id]: "" }));
    if (key) setDismissedCatErrorKey((all) => ({ ...all, [s.id]: key }));
  };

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

  return {
    state, snapshot, refresh, act, mutation, startOAuth, disconnectOAuth, disconnectingId,
    statusOf, date, errors, softNotices, dismissedCatErrorKey, copiedId, setCopiedId, copyUrl, dismissError, dismissNotice,
  };
}

export type McpConnection = ReturnType<typeof useMcpConnection>;
