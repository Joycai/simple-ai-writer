import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";
import { Bot, CheckCircle2, Maximize2, Minimize2, Sparkles, X } from "lucide-react";
import { useAppStore, type AiDrawerMode } from "../../stores/appStore";
import { mostUrgentChatState, useAgentStore } from "../../stores/agentStore";
import { comboLabel, matchesCombo, type Combo } from "../../lib/shortcuts";
import { useProjectStore } from "../../stores/projectStore";
import { isCliEnabled } from "../../lib/cli/flag";
import { IS_TAURI, MOD_KEY } from "../../lib/platform";
import { isSamePath } from "../../lib/paths";
import { SessionPermissionsMenu } from "./SessionPermissionsMenu";
import { AgentChat } from "./AgentChat";
import { ChatMark } from "./ChatMark";
import { SessionMenu } from "./SessionMenu";
import { SessionTabs } from "./SessionTabs";
import { SessionTitle } from "./SessionTitle";
import { ModelSelector } from "./ModelSelector";
import { AiPanel } from "./AiPanel";
import { ConsistencyCheck } from "./ConsistencyCheck";
import { TaskWorkspaceView } from "./TaskWorkspaceView";
import { drawerSlide, overlayFade, overlayFadeTransition, springDrawer, useMotionPreset } from "../../lib/motion";
import styles from "./AiDrawer.module.css";

type Mode = AiDrawerMode;

/** Global binding that reaches each mode (see useGlobalShortcuts). */
const MODE_SHORTCUT: Record<Mode, string> = {
  generate: "J",
  chat: "L",
  consistency: "J",
};

/** 新会话 — bound while the companion is open on 对话助手. */
const NEW_CHAT_COMBO: Combo = { mod: true, key: "n" };

export function AiDrawer() {
  const { t } = useTranslation();
  const showAiDrawer = useAppStore((s) => s.showAiDrawer);
  const aiDrawerMode = useAppStore((s) => s.aiDrawerMode);
  const aiCompanionMode = useAppStore((s) => s.aiCompanionMode);
  const setShowAiDrawer = useAppStore((s) => s.setShowAiDrawer);
  const setAiCompanionMode = useAppStore((s) => s.setAiCompanionMode);

  const activeChatKey = useAgentStore((s) => s.activeChatKey);
  const projectPath = useProjectStore((s) => s.projectPath);
  const codeGrant = useAgentStore((s) => s.chats[s.activeChatKey]?.codeDevelopment);
  const setCodeDevelopment = useAgentStore((s) => s.setCodeDevelopment);
  const newChat = useAgentStore((s) => s.newChat);
  const chatMark = useAgentStore((s) => (aiDrawerMode === "chat" ? null : mostUrgentChatState(s)));

  const close = () => setShowAiDrawer(false);
  const setMode = (m: Mode) => {
    setShowTasks(false);
    setShowAiDrawer(true, m);
  };

  // ── Session history menu ──
  const [showSessions, setShowSessions] = useState(false);
  const [showTasks, setShowTasks] = useState(false);
  const sessionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showSessions) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.("[data-context-menu]")) return;
      if (!sessionsRef.current?.contains(e.target as Node)) setShowSessions(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [showSessions]);

  const [flash, setFlash] = useState<{ key: string; seq: number } | null>(null);
  const openNewChat = () => {
    setShowTasks(false);
    setShowSessions(false);
    const before = useAgentStore.getState().chatOrder;
    const key = newChat();
    if (before.includes(key)) setFlash((f) => ({ key, seq: (f?.seq ?? 0) + 1 }));
  };
  useEffect(() => {
    if (!showAiDrawer || aiDrawerMode !== "chat") return;
    const onKey = (e: KeyboardEvent) => {
      if (!matchesCombo(e, NEW_CHAT_COMBO)) return;
      e.preventDefault();
      openNewChat();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openNewChat reads the store directly
  }, [showAiDrawer, aiDrawerMode]);

  const headerTitle =
    aiDrawerMode === "consistency"
      ? t("ai.drawer.consistencyTitle", { defaultValue: "一致性检查" })
      : aiDrawerMode === "chat"
        ? t("ai.chat.title")
        : t("ai.drawer.generateTitle", { defaultValue: "AI 助手" });

  const shortcut = MODE_SHORTCUT[aiDrawerMode];
  const isWide = aiCompanionMode === "wide";
  const drawerVariants = useMotionPreset(drawerSlide);

  const innerContent = (
    <>
      <div className={styles.header}>
        <div className={styles.avatar}>
          {aiDrawerMode === "consistency"
            ? <CheckCircle2 size={15} strokeWidth={1.6} />
            : aiDrawerMode === "chat"
              ? <Bot size={15} strokeWidth={1.6} />
              : <Sparkles size={15} strokeWidth={1.6} />}
        </div>

        <div className={styles.titleBlock}>
          {aiDrawerMode === "chat" ? <SessionTitle /> : <div className={styles.title}>{headerTitle}</div>}
          <div className={styles.subtitle}>
            <ModelSelector />
          </div>
        </div>

        <div className={styles.headerActions}>
          {aiDrawerMode === "chat" && IS_TAURI && isCliEnabled() && projectPath && (
            <SessionPermissionsMenu
              key={`${activeChatKey}:${projectPath}`}
              enabled={!!codeGrant && isSamePath(codeGrant.projectPath, projectPath)}
              onChange={(on) => setCodeDevelopment(on, projectPath, activeChatKey)}
            />
          )}
          {aiDrawerMode === "chat" && (
            <button
              className={`${styles.headerBtn} ${showTasks ? styles.headerBtnAccent : ""}`}
              onClick={() => setShowTasks((v) => !v)}
              title={t("ai.taskWorkspace.title", { defaultValue: "任务工作区" })}
            >
              {t("ai.drawer.tasksAction", { defaultValue: "任务" })}
            </button>
          )}
          {aiDrawerMode === "chat" && (
            <div className={styles.sessionMenuWrap} ref={sessionsRef}>
              <button
                className={styles.headerBtn}
                onClick={() => setShowSessions((v) => !v)}
                aria-expanded={showSessions}
                title={t("ai.chat.history", { defaultValue: "历史会话" })}
              >
                {t("ai.chat.history", { defaultValue: "历史会话" })}
              </button>
              {showSessions && <SessionMenu onClose={() => setShowSessions(false)} />}
            </div>
          )}
          {aiDrawerMode === "chat" && (
            <button
              className={`${styles.headerBtn} ${styles.headerBtnAccent} ${styles.newChatBtn}`}
              onClick={openNewChat}
              title={t("ai.chat.newSessionTitle", { defaultValue: "新开一段对话；已有一个空标签时是聚焦它" })}
            >
              {t("ai.chat.newSession")}
              <span className={styles.newChatKey}>{comboLabel(NEW_CHAT_COMBO)}</span>
            </button>
          )}
          <span className={styles.shortcutHint}>
            {MOD_KEY === "⌘" ? `⌘${shortcut}` : `Ctrl ${shortcut}`}
          </span>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={() => setAiCompanionMode(isWide ? "docked" : "wide")}
            title={t(isWide ? "ai.drawer.dockMode" : "ai.drawer.wideMode")}
            aria-label={t(isWide ? "ai.drawer.dockMode" : "ai.drawer.wideMode")}
          >
            {isWide ? <Minimize2 size={14} strokeWidth={1.6} /> : <Maximize2 size={14} strokeWidth={1.6} />}
          </button>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={close}
            title={t("ai.drawer.collapse")}
            aria-label={t("ai.drawer.collapse")}
          >
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      <div className={styles.modeTabs}>
        <button
          className={`${styles.modeTab} ${aiDrawerMode === "generate" ? styles.modeTabActive : ""}`}
          onClick={() => setMode("generate")}
        >
          {t("ai.drawer.tabGenerate", { defaultValue: "生成" })}
        </button>
        <button
          className={`${styles.modeTab} ${aiDrawerMode === "chat" ? styles.modeTabActive : ""}`}
          onClick={() => setMode("chat")}
        >
          {t("ai.chat.title")}
          {chatMark && <span className={styles.modeTabMark}><ChatMark state={chatMark} size="mode" /></span>}
        </button>
        <button
          className={`${styles.modeTab} ${aiDrawerMode === "consistency" ? styles.modeTabActive : ""}`}
          onClick={() => setMode("consistency")}
        >
          {t("ai.drawer.consistencyTitle", { defaultValue: "一致性检查" })}
        </button>
      </div>

      {aiDrawerMode === "chat" && !showTasks && (
        <SessionTabs flash={flash} onOverflow={() => setShowSessions(true)} />
      )}

      <div className={styles.body}>
        {showTasks ? (
          <TaskWorkspaceView onClose={() => setShowTasks(false)} />
        ) : aiDrawerMode === "generate" ? (
          <AiPanel />
        ) : aiDrawerMode === "chat" ? (
          <AgentChat key={activeChatKey} />
        ) : (
          <ConsistencyCheck />
        )}
      </div>
    </>
  );

  if (!showAiDrawer) return null;

  if (!isWide) {
    return (
      <aside
        className={styles.docked}
        data-ai-surface
        data-ai-companion
        aria-label={headerTitle}
      >
        {innerContent}
      </aside>
    );
  }

  return (
    <AnimatePresence>
      <motion.div
        key="ai-backdrop"
        className={styles.backdrop}
        onClick={close}
        variants={overlayFade}
        initial="initial"
        animate="animate"
        exit="exit"
        transition={overlayFadeTransition}
      />
      <motion.aside
        key="ai-drawer"
        className={styles.drawer}
        role="dialog"
        aria-modal
        data-ai-surface
        data-ai-companion
        variants={drawerVariants}
        initial="initial"
        animate="animate"
        exit="exit"
        transition={springDrawer}
      >
        {innerContent}
      </motion.aside>
    </AnimatePresence>
  );
}
