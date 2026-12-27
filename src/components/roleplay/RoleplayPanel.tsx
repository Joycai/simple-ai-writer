/**
 * 扮演面板的外壳（设计稿 04a 屏 1a / 1g）：花名册 + 对话区，没有 agent 时是空态。
 *
 * 空态是作者第一次看见这个功能的地方，所以它不是一句「暂无内容」：标题说清
 * 这功能是什么，中间给一段真的对话长什么样，底下直接列出知识库里现成的人物
 * ——从「有兴趣」到「开始」之间不该再隔一层菜单。
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useProjectStore } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import { useRoleplayStore, type AgentDraft } from "../../stores/roleplayStore";
import { useStoryRoleplayStore } from "../../stores/storyRoleplayStore";
import { useAgentStore } from "../../stores/agentStore";
import { readPref, writePref } from "../../lib/prefs";
import { RoleplayRoster } from "./RoleplayRoster";
import { RoleplayChat } from "./RoleplayChat";
import { AgentComposer } from "./AgentComposer";
import { ScriptText } from "./ScriptText";
import { StoryTheaterPanel } from "./story/StoryTheaterPanel";
import { avatarGlyph, type RoleplayAgent } from "../../lib/roleplay/model";
import styles from "./RoleplayPanel.module.css";

type RoleplayMode = "solo" | "story";

const PAGE_ENTER_ANIMATIONS = new Set([
  "roleplayConversationEnter", "roleplayPageReducedEnter",
]);

const SAMPLE = "*推开门，屋里没有点灯。*\n「你还在等？」";

export function RoleplayPanel() {
  const projectPath = useProjectStore((s) => s.projectPath);
  return <ProjectRoleplayPanel key={projectPath} projectPath={projectPath} />;
}

function ProjectRoleplayPanel({ projectPath }: { projectPath: string | null }) {
  const { t } = useTranslation();
  const loreIndex = useLoreStore((s) => s.index);
  const loaded = useRoleplayStore((s) => s.loaded);
  const rosterError = useRoleplayStore((s) => s.rosterError);
  const order = useRoleplayStore((s) => s.order);
  const agents = useRoleplayStore((s) => s.agents);
  const activeAgentId = useRoleplayStore((s) => s.activeAgentId);
  const load = useRoleplayStore((s) => s.load);
  const reset = useRoleplayStore((s) => s.reset);
  const checkBindings = useRoleplayStore((s) => s.checkBindings);
  const createAgent = useRoleplayStore((s) => s.createAgent);
  const select = useRoleplayStore((s) => s.select);

  const [mode, setMode] = useState<RoleplayMode>(() =>
    readPref("app:roleplayMode") === "story" ? "story" : "solo",
  );
  const [editing, setEditing] = useState<RoleplayAgent | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);
  const [pageMotion, setPageMotion] = useState<"return-to-chat" | null>(null);
  const [initialPage, setInitialPage] = useState<"notebook" | "bindings" | "settings">();
  const editorTrigger = useRef<HTMLElement | null>(null);
  const canLeaveEditor = useRef<((proceed?: () => void) => boolean) | null>(null);
  const canLeaveStory = useRef<(() => boolean) | null>(null);
  const jumpFromNotebook = useRef<((turn: number) => void) | null>(null);

  useEffect(() => {
    if (projectPath) {
      void load(projectPath);
    } else {
      reset();
      useStoryRoleplayStore.getState().reset();
    }
  }, [projectPath, load, reset]);

  // 知识库重扫过就重新比对绑定内容——「设定已更新」那条提示靠它出现。
  // 依赖 index 的**对象身份**而不是条目数：改一段特征不会改变条目数，用计数
  // 当信号的话，最常见的一种「设定变了」恰好是它看不见的那一种。
  useEffect(() => {
    if (loaded) void checkBindings();
  }, [loreIndex, loaded, checkBindings]);

  const active = activeAgentId ? agents[activeAgentId] : null;
  const characters = Object.values(loreIndex).flat();

  const switchMode = (next: RoleplayMode) => {
    if (next === mode) return;
    const go = () => {
      if (composerOpen) closeEditor(false);
      setMode(next);
      writePref("app:roleplayMode", next);
    };
    if (mode === "story" && next === "solo") {
      if (canLeaveStory.current && !canLeaveStory.current()) return;
      const { pending, pendingRoundLimits, pendingTruncations } = useAgentStore.getState();
      const hasPending =
        pending.some((p) => p.surface?.startsWith("story-narrator:"))
        || pendingRoundLimits.some((p) => p.surface?.startsWith("story-narrator:"))
        || pendingTruncations.some((p) => p.surface?.startsWith("story-narrator:"));
      const hasRunning = Object.values(useStoryRoleplayStore.getState().narratorRuns).some((r) => r.running);
      if (hasPending || hasRunning) {
        if (!window.confirm(t("roleplay.story.narrator.pendingSwitchConfirm", {
          defaultValue: "故事旁白正在生成或有待确认的审批卡，切换会取消当前生成，确定继续？",
        }))) {
          return;
        }
        useStoryRoleplayStore.getState().stopNarrator();
      }
    }
    if (mode === "solo" && composerOpen && canLeaveEditor.current) {
      canLeaveEditor.current(go);
      return;
    }
    go();
  };

  if (!projectPath) {
    return (
      <div className={styles.blank}>
        {t("roleplay.noProject", { defaultValue: "先打开一个项目。" })}
      </div>
    );
  }

  const modeBar = (
    <div className={styles.modeBar}>
      <div
        className={styles.modeSwitch}
        role="tablist"
        aria-label={t("roleplay.mode.label", { defaultValue: "剧场模式" })}
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === "solo"}
          className={`${styles.modeTab} ${mode === "solo" ? styles.modeTabOn : ""}`}
          onClick={() => switchMode("solo")}
        >
          {t("roleplay.mode.solo", { defaultValue: "自由扮演" })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "story"}
          className={`${styles.modeTab} ${mode === "story" ? styles.modeTabOn : ""}`}
          onClick={() => switchMode("story")}
        >
          {t("roleplay.mode.story", { defaultValue: "故事" })}
        </button>
      </div>
    </div>
  );

  if (mode === "story") {
    return (
      <div className={styles.root}>
        {modeBar}
        <StoryTheaterPanel key={projectPath} projectPath={projectPath} canLeaveRef={canLeaveStory} />
      </div>
    );
  }

  if (!loaded) {
    return (
      <div className={styles.root}>
        {modeBar}
        <div className={styles.blank} />
      </div>
    );
  }

  async function quickCreate(draft: AgentDraft) {
    if (creating) return;
    setCreating(true);
    setCreateError("");
    try { await createAgent(draft); }
    catch (cause) { setCreateError(t("roleplay.editor.saveFailed", { error: String(cause) })); }
    finally { setCreating(false); }
  }

  const closeEditor = (restoreFocus = true, animateReturn = false) => {
    setPageMotion(animateReturn && editing && activeAgentId === editing.id ? "return-to-chat" : null);
    setComposerOpen(false);
    setEditing(null);
    const trigger = editorTrigger.current;
    editorTrigger.current = null;
    if (restoreFocus) requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  };
  const rememberEditorTrigger = () => {
    editorTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  const openNew = () => {
    if (composerOpen && !editing) return;
    const go = () => {
      rememberEditorTrigger();
      setPageMotion(null);
      setInitialPage("settings");
      setEditing(null);
      setComposerOpen(true);
    };
    if (composerOpen && canLeaveEditor.current) {
      canLeaveEditor.current(go);
      return;
    }
    go();
  };
  const openEdit = (
    target: RoleplayAgent,
    page: "notebook" | "bindings" | "settings" = "settings",
    _animateEntry = false,
  ) => {
    const go = () => {
      rememberEditorTrigger();
      setPageMotion(null);
      setInitialPage(page);
      setEditing(target);
      setComposerOpen(true);
    };
    if (composerOpen && canLeaveEditor.current) {
      canLeaveEditor.current(go);
      return;
    }
    go();
  };
  const selectRole = (id: string) => {
    const go = () => {
      if (composerOpen) closeEditor(false);
      else setPageMotion(null);
      void select(id);
    };
    if (composerOpen && canLeaveEditor.current) {
      canLeaveEditor.current(go);
      return;
    }
    go();
  };

  return (
    <div className={styles.root}>
      {modeBar}
      {createError && <div role="alert" className={styles.rosterError}>{createError}</div>}
      {rosterError && <div className={styles.rosterError}>{rosterError}</div>}
      {order.length === 0 && !composerOpen ? (
        <div className={styles.empty}>
          <div className={styles.emptyInner}>
            <div className={styles.emptyTitle}>
              {t("roleplay.empty.title", { defaultValue: "和你写的人对话，用第一人称。" })}
            </div>
            <div className={styles.emptyBody}>
              {t("roleplay.empty.body", {
                defaultValue: "挑一个人物条目，AI 就演他。你说台词、写动作、描述环境，他按自己的设定回你。每个角色的记忆完全独立，互相不知道对方存在。",
              })}
            </div>

            <div className={styles.sample}>
              <div className={styles.sampleLabel}>
                {t("roleplay.empty.sampleLabel", { defaultValue: "看起来像这样" })}
              </div>
              <div className={styles.sampleBody}>
                <ScriptText text={SAMPLE} />
              </div>
            </div>

            <div className={styles.emptyActions}>
              <button type="button" className={styles.primaryBtn} onClick={openNew}>
                {t("roleplay.empty.pickCharacter", { defaultValue: "选一个人物开始" })}
              </button>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={creating} onClick={() => void quickCreate({
                  kind: "narrator",
                  name: t("roleplay.kind.narrator", { defaultValue: "旁白" }),
                  primaryDirPath: null,
                  boundPaths: [],
                  modelId: null,
                  instruction: "",
                })}
              >
                {t("roleplay.empty.newNarrator", { defaultValue: "建一个旁白" })}
              </button>
              <div className={styles.spacer} />
              <span className={styles.emptyNote}>
                {t("roleplay.empty.narratorNote", { defaultValue: "旁白不演人，帮你把互动写进正文" })}
              </span>
            </div>

            {characters.length > 0 && (
              <div className={styles.readyList}>
                <div className={styles.readyLabel}>
                  {t("roleplay.empty.ready", { n: characters.length, defaultValue: `知识库里现成的条目 · ${characters.length}` })}
                </div>
                <div className={styles.readyChips}>
                  {characters.slice(0, 6).map((e) => (
                    <button
                      key={e.dirPath}
                      type="button"
                      className={styles.readyChip}
                      disabled={creating} onClick={() => void quickCreate({
                        kind: "character",
                        name: e.name,
                        primaryDirPath: e.dirPath,
                        boundPaths: [],
                        modelId: null,
                        instruction: "",
                      })}
                    >
                      <span className={styles.readyAvatar}>{avatarGlyph(e.name)}</span>
                      {e.name}
                    </button>
                  ))}
                  {characters.length > 6 && (
                    <span className={styles.readyMore}>
                      {t("roleplay.empty.more", { n: characters.length - 6, defaultValue: `还有 ${characters.length - 6} 个…` })}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className={styles.split}>
          {order.length > 0 && <div className={styles.roster}>
            <RoleplayRoster
              onNew={openNew}
              onSelect={selectRole}
              onEdit={(target) => openEdit(target, "settings", false)}
              canRemove={!composerOpen}
            />
          </div>}
          <div
            className={pageMotion ? `${styles.workspace} ${styles.workspaceAnimating}` : styles.workspace}
            onPointerDownCapture={() => setPageMotion(null)}
            onKeyDownCapture={() => setPageMotion(null)}
            onAnimationEnd={event => {
              if (event.target instanceof Element && event.target.parentElement === event.currentTarget &&
                  PAGE_ENTER_ANIMATIONS.has(event.animationName)) setPageMotion(null);
            }}
          >
            {active ? (
              <div className={!composerOpen && pageMotion === "return-to-chat"
                ? `${styles.conversation} ${styles.conversationEnter}` : styles.conversation} inert={composerOpen}>
                <RoleplayChat
                  key={active.id}
                  agent={active}
                  jumpRef={jumpFromNotebook}
                  onEdit={(jump, page, animateEntry) => {
                    jumpFromNotebook.current = jump;
                    openEdit(active, page ?? "settings", animateEntry);
                  }}
                />
              </div>
            ) : !composerOpen && (
              <div className={styles.pickPrompt}>
                {t("roleplay.pickAgent", { defaultValue: "从左边挑一个 agent 开始说话。" })}
              </div>
            )}
            {composerOpen && (
              <AgentComposer
                key={editing?.id ?? "new"}
                editing={editing}
                initialPage={initialPage}
                canLeaveRef={canLeaveEditor}
                onClose={animateReturn => closeEditor(true, animateReturn)}
                onJump={editing && activeAgentId === editing.id ? (turn) => {
                  closeEditor();
                  jumpFromNotebook.current?.(turn);
                } : undefined}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
