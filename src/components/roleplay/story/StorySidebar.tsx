import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Clapperboard, CopyPlus, Pencil, Plus, RotateCcw, Trash2, UserCheck, UserPlus } from "lucide-react";
import { useImeGuard } from "../../../lib/ime";
import { avatarGlyph, type RoleplayAgent } from "../../../lib/roleplay/model";
import { loadPersonaCard } from "../../../lib/roleplay/store";
import { isSceneEditable, type StoryCastMember, type StoryFile, type StorySummary, type TimelineFile } from "../../../lib/roleplay/story/model";
import { useProjectStore } from "../../../stores/projectStore";
import { useRoleplayStore } from "../../../stores/roleplayStore";
import { useStoryRoleplayStore } from "../../../stores/storyRoleplayStore";
import { ModelSelector } from "../../ai/ModelSelector";
import { Select } from "../../common/Select";
import { StoryTimelineRail } from "./StoryTimelineRail";
import styles from "./StorySidebar.module.css";

export function StorySidebar({
  story,
  timeline,
  activeSceneId,
  presentCastIds,
  runningCastIds,
  directorRunning = false,
  canDirectorTransition = false,
  storyIds,
  summaries,
  disabled = false,
  onSelectStory,
  onCreateStory,
  onDeleteStory,
  onOpenSharedKnowledge,
  onAddCast,
  onEditCast,
  onChangeCastModel,
  onChangeDirectorModel,
  onEditDirector,
  onResetAllCastModels,
  onImportSoloAgent,
  onToggleCastInScene,
  onSelectScene,
  onInsertNode,
  onCreateScene,
  onAdvanceCursor,
  onDirectorTransition,
}: {
  story: StoryFile;
  timeline: TimelineFile;
  activeSceneId: string | null;
  presentCastIds: readonly string[];
  runningCastIds?: readonly string[];
  directorRunning?: boolean;
  canDirectorTransition?: boolean;
  storyIds: readonly string[];
  summaries: Record<string, StorySummary>;
  disabled?: boolean;
  onSelectStory: (id: string) => void;
  onCreateStory: (title: string) => Promise<boolean | void>;
  onDeleteStory: (id: string) => Promise<void>;
  onOpenSharedKnowledge: () => void;
  onAddCast: () => void;
  onEditCast: (member: StoryCastMember) => void;
  onChangeCastModel: (castId: string, modelId: string | null) => Promise<void>;
  onChangeDirectorModel: (modelId: string | null) => Promise<void>;
  onEditDirector: () => void;
  onResetAllCastModels: () => Promise<void>;
  onImportSoloAgent: (agent: RoleplayAgent, instruction: string) => Promise<void>;
  onToggleCastInScene: (sceneId: string, castId: string) => Promise<void>;
  onSelectScene: (sceneId: string) => void;
  onInsertNode: (index: number, label: string) => Promise<void>;
  onCreateScene: (nodeId: string, title: string) => Promise<boolean | void>;
  onAdvanceCursor: () => Promise<void>;
  onDirectorTransition?: () => void;
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const projectPath = useProjectStore((s) => s.projectPath);
  const soloOrder = useRoleplayStore((s) => s.order);
  const soloAgents = useRoleplayStore((s) => s.agents);
  const [creatingStory, setCreatingStory] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [resettingModels, setResettingModels] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const soloCharacters = soloOrder
    .map((id) => soloAgents[id])
    .filter((a): a is RoleplayAgent => Boolean(a && a.kind === "character"));

  const activeScene = timeline.scenes.find((s) => s.id === activeSceneId) ?? null;
  const locked = busy || importing || disabled;
  const runningSet = new Set(runningCastIds ?? []);
  const directorModelId = story.meta.director?.modelId ?? null;
  const pinnedAiCast = story.cast.filter((c) => c.control === "agent" && c.modelId !== null);
  const pinnedCount = pinnedAiCast.length + (directorModelId !== null ? 1 : 0);
  const pinnedRunning = pinnedAiCast.some((c) => runningSet.has(c.id))
    || (directorModelId !== null && directorRunning);

  const withBusy = async <T,>(fn: () => Promise<T>): Promise<T> => {
    setBusy(true);
    try {
      return await fn();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const submitCreateStory = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed || locked) return;
    setBusy(true);
    setActionError(null);
    try {
      const ok = await onCreateStory(trimmed);
      if (ok !== false) {
        setNewTitle("");
        setCreatingStory(false);
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className={styles.sidebar}>
      <div className={styles.storyBar}>
        <Select
          value={story.meta.id}
          onChange={onSelectStory}
          disabled={locked}
          className={styles.storySelect}
          ariaLabel={t("roleplay.story.switcher", { defaultValue: "切换故事" })}
          options={storyIds.map((id) => ({
            value: id,
            label: summaries[id]?.title ?? (id === story.meta.id ? story.meta.title : id),
          }))}
        />
        <button
          type="button"
          className={styles.iconBtn}
          disabled={locked}
          aria-expanded={creatingStory}
          onClick={() => setCreatingStory((v) => !v)}
          aria-label={t("roleplay.story.newStory", { defaultValue: "新建故事" })}
          title={t("roleplay.story.newStory", { defaultValue: "新建故事" })}
        >
          <Plus size={14} />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          disabled={locked}
          onClick={() => {
            if (locked) return;
            if (window.confirm(t("roleplay.story.deleteConfirm", {
              title: story.meta.title,
              defaultValue: `确定删除故事「${story.meta.title}」？（将移入 .ai-writer/backups，可恢复）`,
            }))) {
              setBusy(true);
              setActionError(null);
              void onDeleteStory(story.meta.id)
                .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false));
            }
          }}
          aria-label={t("roleplay.story.deleteStory", { defaultValue: "删除当前故事" })}
          title={t("roleplay.story.deleteStory", { defaultValue: "删除当前故事" })}
        >
          <Trash2 size={13} />
        </button>
      </div>

      {creatingStory && (
        <div className={styles.newStoryRow}>
          <input
            className={styles.newStoryInput}
            autoFocus
            disabled={locked}
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            aria-label={t("roleplay.story.titlePlaceholder", { defaultValue: "输入故事标题，如：雾港暗潮" })}
            placeholder={t("roleplay.story.titlePlaceholder", { defaultValue: "输入故事标题，如：雾港暗潮" })}
            {...ime.imeProps}
            onKeyDown={(e) => {
              if (ime.isComposing(e)) return;
              if (e.key === "Enter" && newTitle.trim()) {
                void submitCreateStory();
              } else if (e.key === "Escape") {
                setCreatingStory(false);
              }
            }}
          />
          <button
            type="button"
            className={styles.confirmBtn}
            disabled={!newTitle.trim() || locked}
            onClick={() => void submitCreateStory()}
          >
            {t("roleplay.story.confirm", { defaultValue: "确定" })}
          </button>
        </div>
      )}

      {actionError && (
        <div className={styles.errorBanner} role="alert">
          {actionError}
        </div>
      )}

      <div className={styles.sharedBox}>
        <button type="button" className={styles.sharedBtn} disabled={locked} onClick={onOpenSharedKnowledge}>
          <BookOpen size={13} />
          <span className={styles.sharedLabel}>
            {t("roleplay.story.shared.button", { defaultValue: "公共背景与知识" })}
          </span>
          <span className={styles.sharedCount}>
            {story.meta.sharedKnowledge.pool.length}
          </span>
        </button>
      </div>

      <section className={styles.castSection} aria-label={t("roleplay.story.cast.title", { defaultValue: "故事角色" })}>
        <header className={styles.castHead}>
          <span className={styles.castTitle}>
            {t("roleplay.story.cast.title", { defaultValue: "故事角色" })} · {story.cast.length}
          </span>
          <div className={styles.spacer} />
          {pinnedCount > 0 && (
            <button
              type="button"
              className={styles.castResetBtn}
              disabled={locked || resettingModels || pinnedRunning}
              onClick={() => {
                if (locked || resettingModels || pinnedRunning) return;
                setResettingModels(true);
                setActionError(null);
                void onResetAllCastModels()
                  .catch((e) => {
                    if (mountedRef.current) setActionError(e instanceof Error ? e.message : String(e));
                  })
                  .finally(() => {
                    if (mountedRef.current) setResettingModels(false);
                  });
              }}
              title={pinnedRunning
                ? t("roleplay.story.cast.resetAllModelsBusy", { defaultValue: "导演或有角色正在生成，暂不可重置模型" })
                : t("roleplay.story.cast.resetAllModelsHint", {
                    n: pinnedCount,
                    defaultValue: "将 {{n}} 项独立指定的模型（含导演与 AI 角色）恢复为跟随全局",
                  })}
            >
              <RotateCcw size={10} />
              <span>{t("roleplay.story.cast.resetAllModels", { defaultValue: "恢复全局" })}</span>
            </button>
          )}
          {soloCharacters.length > 0 && (
            <button
              type="button"
              className={styles.smallBtn}
              disabled={locked}
              aria-expanded={showImport}
              onClick={() => setShowImport((v) => !v)}
              aria-label={t("roleplay.story.cast.importSolo", { defaultValue: "从单人剧场复制导入" })}
              title={t("roleplay.story.cast.importSolo", { defaultValue: "从单人剧场复制导入" })}
            >
              <CopyPlus size={12} />
            </button>
          )}
          <button
            type="button"
            className={styles.smallBtn}
            disabled={locked}
            onClick={onAddCast}
            aria-label={t("roleplay.story.cast.add", { defaultValue: "添加角色" })}
            title={t("roleplay.story.cast.add", { defaultValue: "添加角色" })}
          >
            <UserPlus size={12} />
          </button>
        </header>

        {showImport && soloCharacters.length > 0 && (
          <div className={styles.importBox}>
            <div className={styles.importTitle}>
              {t("roleplay.story.cast.importHint", { defaultValue: "复制独立副本入本故事：" })}
            </div>
            <div className={styles.importList}>
              {soloCharacters.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  disabled={locked}
                  className={styles.importChip}
                  onClick={async () => {
                    if (locked) return;
                    const startStoryId = story.meta.id;
                    const startProjectPath = projectPath;
                    setImporting(true);
                    setActionError(null);
                    try {
                      const card = startProjectPath ? await loadPersonaCard(startProjectPath, agent.id) : "";
                      if (
                        !mountedRef.current
                        || useProjectStore.getState().projectPath !== startProjectPath
                        || useStoryRoleplayStore.getState().activeStory?.meta.id !== startStoryId
                      ) {
                        return;
                      }
                      await onImportSoloAgent(agent, card);
                      if (mountedRef.current) setShowImport(false);
                    } catch (e) {
                      if (mountedRef.current) setActionError(e instanceof Error ? e.message : String(e));
                    } finally {
                      if (mountedRef.current) setImporting(false);
                    }
                  }}
                >
                  {agent.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className={styles.castList}>
          <div className={`${styles.castRow} ${styles.castRowAgent} ${styles.directorRow}`}>
            <span className={`${styles.avatar} ${styles.avatarAgent} ${styles.avatarDirector}`}>
              <Clapperboard size={12} />
            </span>
            <div className={styles.castInfo}>
              <div className={styles.castTopLine}>
                <span className={styles.castName}>{t("roleplay.persona.none")}</span>
                <span className={styles.directorBadge}>
                  {t("roleplay.story.director.builtinTag", { defaultValue: "内置" })}
                </span>
                <div className={styles.spacer} />
                <button
                  type="button"
                  className={styles.castEditBtn}
                  disabled={locked}
                  onClick={onEditDirector}
                  aria-label={t("roleplay.story.director.editConfig", { defaultValue: "编辑导演指令" })}
                  title={t("roleplay.story.director.editConfig", { defaultValue: "编辑导演指令" })}
                >
                  <Pencil size={11} />
                </button>
              </div>
              <div className={styles.castModelLine}>
                <ModelSelector
                  sidebarRow
                  disabled={locked || resettingModels || directorRunning}
                  value={directorModelId ?? ""}
                  onChange={(id) => {
                    setActionError(null);
                    void onChangeDirectorModel(id).catch((e) => {
                      if (mountedRef.current) setActionError(e instanceof Error ? e.message : String(e));
                    });
                  }}
                  onFollowGlobal={() => {
                    setActionError(null);
                    void onChangeDirectorModel(null).catch((e) => {
                      if (mountedRef.current) setActionError(e instanceof Error ? e.message : String(e));
                    });
                  }}
                />
              </div>
            </div>
          </div>
          {story.cast.length === 0 ? (
            <div className={styles.castEmpty}>
              {t("roleplay.story.cast.empty", { defaultValue: "还没有故事角色，点右上角添加。" })}
            </div>
          ) : (
            story.cast.map((member) => {
              const inScene = Boolean(activeScene && presentCastIds.includes(member.id));
              const toggleTitle = inScene
                ? t("roleplay.story.cast.inScene", { defaultValue: "在本场（点击离场）" })
                : t("roleplay.story.cast.notInScene", { defaultValue: "未入场（点击加入本场）" });
              const sceneToggleBtn = activeScene && (
                <button
                  type="button"
                  className={`${styles.sceneToggleBtn} ${inScene ? styles.sceneToggleBtnOn : ""}`}
                  aria-pressed={inScene}
                  aria-label={toggleTitle}
                  disabled={!isSceneEditable(activeScene.status) || locked}
                  onClick={() => {
                    setBusy(true);
                    setActionError(null);
                    void onToggleCastInScene(activeScene.id, member.id)
                      .catch((e) => setActionError(e instanceof Error ? e.message : String(e)))
                      .finally(() => setBusy(false));
                  }}
                  title={toggleTitle}
                >
                  <UserCheck size={12} />
                </button>
              );
              const editBtn = (
                <button
                  type="button"
                  className={styles.castEditBtn}
                  disabled={locked}
                  onClick={() => onEditCast(member)}
                  aria-label={t("roleplay.editAgent")}
                >
                  <Pencil size={11} />
                </button>
              );
              if (member.control === "agent") {
                const memberRunning = runningSet.has(member.id);
                return (
                  <div key={member.id} className={`${styles.castRow} ${styles.castRowAgent}`}>
                    <span className={`${styles.avatar} ${styles.avatarAgent}`}>
                      {avatarGlyph(member.name)}
                    </span>
                    <div className={styles.castInfo}>
                      <div className={styles.castTopLine}>
                        <span className={styles.castName} title={member.name}>{member.name}</span>
                        <div className={styles.spacer} />
                        {sceneToggleBtn}
                        {editBtn}
                      </div>
                      <div className={styles.castModelLine}>
                        <ModelSelector
                          sidebarRow
                          disabled={locked || resettingModels || memberRunning}
                          value={member.modelId ?? ""}
                          onChange={(id) => {
                            setActionError(null);
                            void onChangeCastModel(member.id, id).catch((e) => {
                              if (mountedRef.current) setActionError(e instanceof Error ? e.message : String(e));
                            });
                          }}
                          onFollowGlobal={() => {
                            setActionError(null);
                            void onChangeCastModel(member.id, null).catch((e) => {
                              if (mountedRef.current) setActionError(e instanceof Error ? e.message : String(e));
                            });
                          }}
                        />
                      </div>
                    </div>
                  </div>
                );
              }
              return (
                <div key={member.id} className={styles.castRow}>
                  <span className={`${styles.avatar} ${styles.avatarPlayer}`}>
                    {avatarGlyph(member.name)}
                  </span>
                  <div className={styles.castInfo}>
                    <div className={styles.castNameLine}>
                      <span className={styles.castName}>{member.name}</span>
                      <span className={styles.castKind}>
                        {t("roleplay.story.cast.playerShort", { defaultValue: "玩家" })}
                      </span>
                    </div>
                  </div>
                  {sceneToggleBtn}
                  {editBtn}
                </div>
              );
            })
          )}
        </div>
      </section>

      <div className={styles.timelineWrap}>
        <StoryTimelineRail
          timeline={timeline}
          cursorNodeId={story.meta.cursorNodeId}
          activeSceneId={activeSceneId}
          disabled={locked}
          canDirectorTransition={canDirectorTransition}
          onSelectScene={onSelectScene}
          onInsertNode={(index, label) => withBusy(() => onInsertNode(index, label))}
          onCreateScene={(nodeId, title) => withBusy(() => onCreateScene(nodeId, title))}
          onAdvanceCursor={() => withBusy(onAdvanceCursor)}
          onDirectorTransition={onDirectorTransition}
        />
      </div>
    </aside>
  );
}
