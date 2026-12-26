import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  ArrowRight,
  BookMarked,
  PanelLeft,
  PenLine,
  Search,
  Settings,
  Sparkles,
  Theater,
} from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { useMainView } from "../../stores/projectStore";
import { useSyncStore } from "../../stores/syncStore";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { useStoryRoleplayStore } from "../../stores/storyRoleplayStore";
import { mostUrgentChatState, useAgentStore } from "../../stores/agentStore";
import { navBack, navForward, useNavStore } from "../../stores/navStore";
import { IS_TAURI, MOD_K } from "../../lib/platform";
import { comboLabel } from "../../lib/shortcuts";
import { ProjectCapsule } from "./ProjectCapsule";
import { ThemeMenu } from "./ThemeMenu";
import { useWindowControls } from "./useWindowControls";
import styles from "./TitleBar.module.css";

export function TitleBar() {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const view = useMainView();
  const terms = useTerms();
  const roleplayEnabled = useAppStore((s) => s.roleplayEnabled);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const showAiDrawer = useAppStore((s) => s.showAiDrawer);
  const setShowAiDrawer = useAppStore((s) => s.setShowAiDrawer);
  const showSettings = useAppStore((s) => s.showSettings);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const setShowCommandPalette = useAppStore((s) => s.setShowCommandPalette);
  const showScreen = useAppStore((s) => s.showScreen);

  const canGoBack = useNavStore((s) => s.past.length > 0);
  const canGoForward = useNavStore((s) => s.future.length > 0);
  const syncAttention = useSyncStore((s) => s.freshness?.verdict === "diverged");
  const soloAttention = useRoleplayStore(
    (s) => s.order.some((id) => s.unread[id]) || s.running.length > 0,
  );
  const storyAttention = useStoryRoleplayStore(
    (s) =>
      Object.values(s.unreadByScene).some(Boolean)
      || Object.values(s.sceneRuns).some((r) => Boolean(r.runningActorId))
      || Object.values(s.narratorRuns).some((r) => r.running),
  );
  const roleplayAttention = soloAttention || storyAttention;
  const pendingCount = useAgentStore(
    (s) =>
      s.pending.length +
      s.pendingPlans.length +
      s.pendingRoundLimits.length +
      s.pendingTruncations.length +
      s.pendingQuestions.length,
  );
  const chatUrgent = useAgentStore((s) => (showAiDrawer ? null : mostUrgentChatState(s)));

  const chrome = useWindowControls();

  return (
    <header
      className={`${styles.bar} ${chrome.showCaptionButtons ? styles.barCaptions : ""}`}
      aria-label={t("topBar.navLabel")}
      data-tauri-drag-region
    >
      {chrome.macInset ? (
        <div className={styles.macInset} data-tauri-drag-region />
      ) : !IS_TAURI ? (
        <div className={styles.traffic} aria-hidden="true">
          <span className={styles.trafficDot} />
          <span className={styles.trafficDot} />
          <span className={styles.trafficDot} />
        </div>
      ) : null}

      <div className={styles.flow} data-tauri-drag-region>
        <div className={styles.left} data-tauri-drag-region>
          {projectPath ? (
            <>
              {(view === "editor" || view === "lore-wall") && (
                <button
                  type="button"
                  className={`${styles.iconBtn} ${!sidebarCollapsed ? styles.iconBtnActive : ""}`}
                  aria-pressed={!sidebarCollapsed}
                  aria-label={t("topBar.toggleSidebar")}
                  title={`${t("topBar.toggleSidebar")} · ${comboLabel({ mod: true, key: "\\" })}`}
                  onClick={toggleSidebar}
                >
                  <PanelLeft size={15} strokeWidth={1.7} />
                </button>
              )}
              <button
                type="button"
                className={styles.iconBtn}
                disabled={!canGoBack}
                aria-label={t("topBar.back")}
                title={t("topBar.back")}
                onClick={navBack}
              >
                <ArrowLeft size={14} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                disabled={!canGoForward}
                aria-label={t("topBar.forward")}
                title={t("topBar.forward")}
                onClick={navForward}
              >
                <ArrowRight size={14} strokeWidth={1.7} />
              </button>
              <ProjectCapsule />
            </>
          ) : (
            <div className={styles.brand} data-tauri-drag-region>
              <span className={styles.brandIcon} aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <path d="M12 2 L22 8 L12 14 L2 8 Z M2 16 L12 22 L22 16" />
                </svg>
              </span>
              <span className={styles.brandName}>Manuscript</span>
            </div>
          )}
        </div>

        <div className={styles.center}>
          {projectPath ? (
            <nav className={styles.switcher} aria-label={t("topBar.navLabel")}>
              <button
                type="button"
                className={`${styles.switchBtn} ${view === "editor" && !showSettings ? styles.switchBtnActive : ""}`}
                aria-current={view === "editor" && !showSettings ? "page" : undefined}
                title={`${t("topBar.spaceWrite")} · ${comboLabel({ mod: true, key: "1" })}`}
                onClick={() => showScreen("write")}
              >
                <PenLine size={13} strokeWidth={1.7} />
                <span>{t("topBar.spaceWrite")}</span>
              </button>
              <button
                type="button"
                className={`${styles.switchBtn} ${view === "lore-wall" && !showSettings ? styles.switchBtnActive : ""}`}
                aria-current={view === "lore-wall" && !showSettings ? "page" : undefined}
                title={`${terms.kb} · ${comboLabel({ mod: true, key: "2" })}`}
                onClick={() => showScreen("knowledge")}
              >
                <BookMarked size={13} strokeWidth={1.7} />
                <span>{terms.kb}</span>
                {syncAttention && <span className={styles.dot} />}
              </button>
              {roleplayEnabled && (
                <button
                  type="button"
                  className={`${styles.switchBtn} ${view === "roleplay" && !showSettings ? styles.switchBtnActive : ""}`}
                  aria-current={view === "roleplay" && !showSettings ? "page" : undefined}
                  title={`${t("topBar.spaceRoleplay")} · ${comboLabel({ mod: true, key: "3" })}`}
                  onClick={() => showScreen("roleplay")}
                >
                  <Theater size={13} strokeWidth={1.7} />
                  <span>{t("topBar.spaceRoleplay")}</span>
                  {roleplayAttention && view !== "roleplay" && <span className={styles.dot} />}
                </button>
              )}
            </nav>
          ) : (
            <div className={styles.centerBrand} data-tauri-drag-region>
              {t("topBar.launcherBrand")}
            </div>
          )}
        </div>

        <div className={styles.right}>
          <button
            type="button"
            className={styles.cmdBtn}
            aria-label={t("topBar.commandPalette")}
            title={`${t("topBar.commandPalette")} · ${MOD_K}`}
            onClick={() => setShowCommandPalette(true)}
          >
            <Search size={13} strokeWidth={1.7} />
            <span className={styles.cmdText}>{t("topBar.commandShort")}</span>
            <kbd className={styles.cmdKbd}>{MOD_K}</kbd>
          </button>

          <ThemeMenu />

          {projectPath && (
            <button
              type="button"
              className={`${styles.aiBtn} ${showAiDrawer ? styles.aiBtnActive : ""}`}
              aria-pressed={showAiDrawer}
              aria-label={t("topBar.aiCompanion")}
              title={`${t("topBar.aiCompanion")} · ${comboLabel({ mod: true, key: "j" })}`}
              onClick={() => setShowAiDrawer(!showAiDrawer)}
            >
              <Sparkles size={14} strokeWidth={1.7} />
              <span className={styles.rightLabel}>{t("topBar.aiCompanion")}</span>
              {pendingCount > 0 ? (
                <span className={styles.badgeCount}>{pendingCount}</span>
              ) : chatUrgent ? (
                <span className={styles.markDot} />
              ) : null}
            </button>
          )}

          <button
            type="button"
            className={`${styles.iconBtn} ${showSettings ? styles.iconBtnActive : ""}`}
            aria-pressed={showSettings}
            aria-label={t("topBar.settings")}
            title={`${t("topBar.settings")} · ${comboLabel({ mod: true, key: "," })}`}
            onClick={() => (showSettings ? closeSettings() : openSettings())}
          >
            <Settings size={15} strokeWidth={1.7} />
          </button>
        </div>
      </div>

      {chrome.showCaptionButtons && (
        <div className={styles.captions}>
          <button
            type="button"
            className={styles.captionBtn}
            onClick={chrome.minimize}
            aria-label={t("titleBar.minimize")}
            title={t("titleBar.minimize")}
          >
            <svg width="10" height="10" viewBox="0 0 10 10">
              <path d="M0 5 H10" stroke="currentColor" strokeWidth="1" fill="none" />
            </svg>
          </button>
          <button
            type="button"
            className={styles.captionBtn}
            onClick={chrome.toggleMaximize}
            aria-label={t(chrome.isMaximized ? "titleBar.restore" : "titleBar.maximize")}
            title={t(chrome.isMaximized ? "titleBar.restore" : "titleBar.maximize")}
          >
            {chrome.isMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10">
                <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" strokeWidth="1" fill="none" />
                <path d="M2.5 2.5 V0.5 H9.5 V7.5 H7.5" stroke="currentColor" strokeWidth="1" fill="none" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10">
                <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className={`${styles.captionBtn} ${styles.captionClose}`}
            onClick={chrome.close}
            aria-label={t("titleBar.close")}
            title={t("titleBar.close")}
          >
            <svg width="10" height="10" viewBox="0 0 10 10">
              <path d="M0 0 L10 10 M10 0 L0 10" stroke="currentColor" strokeWidth="1" fill="none" />
            </svg>
          </button>
        </div>
      )}
    </header>
  );
}
