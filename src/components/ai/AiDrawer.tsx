import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, FilePlus, ListChecks, Maximize2, Minimize2, Sparkles, X } from "lucide-react";
import { useAppStore, type AiDrawerMode } from "../../stores/appStore";
import { mostUrgentChatState, useActiveChat, useAgentStore } from "../../stores/agentStore";
import { openIssues, useConsistencyStore } from "../../stores/consistencyStore";
import { comboLabel, matchesCombo, type Combo } from "../../lib/shortcuts";
import { MAX_CONCURRENT_RUNS } from "../../lib/agent/scheduler";
import { liveLabel } from "../../lib/agent/chatLabel";
import { useProjectStore } from "../../stores/projectStore";
import { useEditorStore } from "../../stores/editorStore";
import { useLoreStore } from "../../stores/loreStore";
import { UNGROUPED, concreteScopeCollections, scopeHas } from "../../lib/lore";
import { baseName } from "../../lib/paths";
import { AgentChat } from "./AgentChat";
import { ChatMark } from "./ChatMark";
import { SessionMenu } from "./SessionMenu";
import { SessionTabs } from "./SessionTabs";
import { SessionTitle } from "./SessionTitle";
import { ModelSelector } from "./ModelSelector";
import { useActiveChatModel } from "./useActiveChatModel";
import { AiPanel } from "./AiPanel";
import { ConsistencyCheck } from "./ConsistencyCheck";
import { TaskWorkspaceView } from "./TaskWorkspaceView";
import styles from "./AiDrawer.module.css";

type Mode = AiDrawerMode;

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
  const chatOrderLength = useAgentStore((s) => s.chatOrder.length);
  const runningCount = useAgentStore((s) => s.runningChats.length);
  const queuedCount = useAgentStore((s) => s.chatQueue.length);
  const activeTaskId = useActiveChat((c) => c.taskWorkspace?.taskId ?? null);
  const activeLabelKind = useActiveChat((c) => liveLabel(c).kind);
  const activeLabelText = useActiveChat((c) => liveLabel(c).text);
  const newChat = useAgentStore((s) => s.newChat);
  const chatMark = useAgentStore((s) => (aiDrawerMode === "chat" ? null : mostUrgentChatState(s)));

  const openFindingCount = useConsistencyStore((s) =>
    s.report ? openIssues(s.report.issues, s.ignored, s.applied).length : 0,
  );

  const editorFilePath = useEditorStore((s) => s.filePath);
  const projectPath = useProjectStore((s) => s.projectPath);
  const loreScope = useLoreStore((s) => s.scope);
  const activeModel = useActiveChatModel();

  const close = () => setShowAiDrawer(false);
  const setMode = (m: Mode) => {
    setShowSessions(false);
    setShowTasks(false);
    setShowAiDrawer(true, m);
  };

  // ── Session history menu ──
  const [showSessions, setShowSessions] = useState(false);
  const [showTasks, setShowTasks] = useState(false);
  useEffect(() => {
    if (!showAiDrawer) setShowSessions(false);
  }, [showAiDrawer]);
  const sessionsRef = useRef<HTMLDivElement>(null);
  const sessionTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!showSessions) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.("[data-context-menu], [data-session-menu], [data-session-menu-trigger]")) return;
      if (!sessionsRef.current?.contains(e.target as Node)) setShowSessions(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [showSessions]);

  const [flash, setFlash] = useState<{ key: string; seq: number } | null>(null);
  const openNewChat = () => {
    setShowTasks(false);
    setShowSessions(false);
    if (useAppStore.getState().aiDrawerMode !== "chat") {
      useAppStore.getState().setShowAiDrawer(true, "chat");
    }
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

  if (!showAiDrawer) return null;

  const isWide = aiCompanionMode === "wide";
  const headerTitle =
    aiDrawerMode === "consistency"
      ? t("ai.drawer.consistencyTitle", { defaultValue: "核对" })
      : aiDrawerMode === "chat"
        ? t("ai.chat.title")
        : t("ai.drawer.generateTitle", { defaultValue: "写作任务" });

  const sessionDisplay =
    activeLabelKind === "none"
      ? t("ai.chat.untitledTab", { defaultValue: "未命名对话" })
      : activeLabelText;

  const scopeLabel = loreScope
    ? [...concreteScopeCollections(loreScope), ...(scopeHas(loreScope, UNGROUPED) ? [t("lore.collections.ungrouped")] : [])].join(" · ")
    : t("lore.collections.all", { defaultValue: "全部知识库" });

  const hasMultiOrBusy = chatOrderLength > 1 || runningCount > 0 || queuedCount > 0;

  return (
    <aside
      className={isWide ? styles.wide : styles.docked}
      data-ai-surface
      data-ai-companion
      data-wide={isWide ? "1" : undefined}
      aria-label={headerTitle}
    >
      {/* Row 1: Session picker + 4 compact icon actions */}
      <div className={styles.header}>
        <div className={styles.sessionMenuWrap} ref={sessionsRef}>
          <button
            ref={sessionTriggerRef}
            type="button"
            className={styles.sessionPicker}
            data-session-menu-trigger
            aria-haspopup="menu"
            aria-expanded={showSessions}
            onClick={() => setShowSessions((v) => !v)}
            title={t("ai.chat.history", { defaultValue: "会话历史与切换" })}
          >
            <Sparkles size={13} strokeWidth={1.8} className={styles.accentIcon} />
            <span className={styles.sessionTitle}>{sessionDisplay}</span>
            <ChevronDown size={12} strokeWidth={1.7} className={styles.mutedIcon} />
          </button>
          {showSessions && (
            <SessionMenu
              anchorRef={sessionTriggerRef}
              onPicked={() => {
                setShowTasks(false);
                if (useAppStore.getState().aiDrawerMode !== "chat") {
                  useAppStore.getState().setShowAiDrawer(true, "chat");
                }
              }}
              onClose={() => setShowSessions(false)}
            />
          )}
        </div>

        <div className={styles.headerActions}>
          <button
            type="button"
            className={`${styles.iconBtn} ${showTasks ? styles.iconBtnActive : ""}`}
            aria-pressed={showTasks}
            onClick={() => { setShowSessions(false); setShowTasks((v) => !v); }}
            title={t("ai.taskWorkspace.title", { defaultValue: "任务工作区" })}
            aria-label={t("ai.taskWorkspace.title", { defaultValue: "任务工作区" })}
          >
            <ListChecks size={14} strokeWidth={1.7} />
            {activeTaskId && <span className={styles.tinyDot} aria-hidden />}
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={openNewChat}
            title={`${t("ai.chat.newSession")} (${comboLabel(NEW_CHAT_COMBO)})`}
            aria-label={t("ai.chat.newSession")}
          >
            <FilePlus size={14} strokeWidth={1.7} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => { setShowSessions(false); setAiCompanionMode(isWide ? "docked" : "wide"); }}
            title={t(isWide ? "ai.drawer.dockMode" : "ai.drawer.wideMode")}
            aria-label={t(isWide ? "ai.drawer.dockMode" : "ai.drawer.wideMode")}
          >
            {isWide ? <Minimize2 size={14} strokeWidth={1.7} /> : <Maximize2 size={14} strokeWidth={1.7} />}
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={close}
            title={t("ai.drawer.collapse")}
            aria-label={t("ai.drawer.collapse")}
          >
            <X size={15} strokeWidth={1.7} />
          </button>
        </div>
      </div>

      {/* Row 2: Borderless mode tabs (对话 · 写作任务 · 核对) */}
      {!showTasks && (
        <div className={styles.modeRow}>
          <div className={styles.modeTabs} role="tablist" aria-label={t("topBar.aiCompanion")}>
            <button
              type="button"
              role="tab"
              aria-selected={aiDrawerMode === "chat"}
              className={`${styles.modeTab} ${aiDrawerMode === "chat" ? styles.modeTabActive : ""}`}
              onClick={() => setMode("chat")}
            >
              <span>{t("ai.chat.title")}</span>
              {chatMark && (
                <span className={styles.modeTabMark}>
                  <ChatMark state={chatMark} size="mode" />
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={aiDrawerMode === "generate"}
              className={`${styles.modeTab} ${aiDrawerMode === "generate" ? styles.modeTabActive : ""}`}
              onClick={() => setMode("generate")}
            >
              <span>{t("ai.drawer.tabGenerate", { defaultValue: "写作任务" })}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={aiDrawerMode === "consistency"}
              className={`${styles.modeTab} ${aiDrawerMode === "consistency" ? styles.modeTabActive : ""}`}
              onClick={() => setMode("consistency")}
            >
              <span>{t("ai.drawer.tabConsistency", { defaultValue: "核对" })}</span>
              {openFindingCount > 0 && (
                <span className={styles.tabPill}>{openFindingCount}</span>
              )}
            </button>
          </div>

          <div className={styles.modeRight}>
            {aiDrawerMode === "chat" ? (
              !isWide && hasMultiOrBusy && (
                <button
                  type="button"
                  data-session-menu-trigger
                  className={styles.tabsSummaryBtn}
                  onClick={() => setShowSessions((v) => !v)}
                  title={t("ai.chat.history", { defaultValue: "历史会话" })}
                >
                  {runningCount > 0 && (
                    <span className={styles.concurrencyBadge}>
                      {runningCount}/{MAX_CONCURRENT_RUNS}
                    </span>
                  )}
                  <span>
                    {t("ai.chat.openCount", {
                      n: chatOrderLength,
                      defaultValue: "{{n}} 个会话",
                    })}
                  </span>
                </button>
              )
            ) : (
              <ModelSelector compactPill />
            )}
          </div>
        </div>
      )}

      <div className={styles.body}>
        {showTasks ? (
          <div className={styles.mainPane}>
            <TaskWorkspaceView onClose={() => setShowTasks(false)} />
          </div>
        ) : (
          <>
            {isWide && aiDrawerMode === "chat" && (
              <aside className={styles.wideRail} aria-label={t("ai.chat.wideOverview", { defaultValue: "上下文与会话概览" })}>
                <div className={styles.wideSection}>
                  <SessionTabs flash={flash} onOverflow={() => setShowSessions(true)} />
                </div>
                <div className={styles.wideSection}>
                  <div className={styles.wideLabel}>
                    {t("ai.chat.wideTitleEdit", { defaultValue: "当前会话名称" })}
                  </div>
                  <div className={styles.wideSessionTitle}>
                    <SessionTitle />
                  </div>
                </div>
                <div className={styles.wideSection}>
                  <div className={styles.wideLabel}>
                    {t("ai.chat.wideContext", { defaultValue: "上下文与围栏" })}
                  </div>
                  <p className={styles.wideNote}>
                    {projectPath
                      ? editorFilePath
                        ? t("ai.chat.wideDoc", {
                            name: baseName(editorFilePath),
                            defaultValue: `当前文稿：《${baseName(editorFilePath)}》`,
                          })
                        : t("ai.chat.wideNoDoc", { defaultValue: "未打开文稿" })
                      : t("ai.chat.wideNoProject", { defaultValue: "未打开项目" })}
                    <br />
                    {t("ai.chat.wideScope", {
                      scope: scopeLabel,
                      defaultValue: `知识库取材范围：${scopeLabel}`,
                    })}
                    <br />
                    {t("ai.chat.wideModel", {
                      model: activeModel?.name ?? t("ai.panel.selectModel"),
                      defaultValue: `模型：${activeModel?.name ?? "未选择"}`,
                    })}
                  </p>
                </div>
              </aside>
            )}

            <div className={styles.mainPane}>
              {aiDrawerMode === "generate" ? (
                <AiPanel />
              ) : aiDrawerMode === "chat" ? (
                <AgentChat key={activeChatKey} />
              ) : (
                <ConsistencyCheck />
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}