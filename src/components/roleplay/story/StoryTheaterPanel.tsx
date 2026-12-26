import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Sparkles, X } from "lucide-react";
import { avatarGlyph, type MemoryRecord } from "../../../lib/roleplay/model";
import type { StoryCastMember } from "../../../lib/roleplay/story/model";
import { storyAreasRoot } from "../../../lib/roleplay/story/store";
import { sceneOrderMap } from "../../../lib/roleplay/story/timeline";
import { currentPresentCastIds } from "../../../lib/roleplay/story/transcript";
import { useStoryRoleplayStore } from "../../../stores/storyRoleplayStore";
import { MemoryPanel, type MemoryNotebookAdapter } from "../MemoryPanel";
import { TraceBody } from "../TurnTrace";
import { StoryCastEditor } from "./StoryCastEditor";
import { StoryComposer } from "./StoryComposer";
import { StoryDirectorPane } from "./StoryDirectorPane";
import { StoryNarratorPane } from "./StoryNarratorPane";
import { StorySettlementModal } from "./StorySettlementModal";
import { StorySharedKnowledgeModal } from "./StorySharedKnowledgeModal";
import { StorySidebar } from "./StorySidebar";
import { StoryStage } from "./StoryStage";
import styles from "./StoryTheaterPanel.module.css";

export function StoryTheaterPanel({ projectPath }: { projectPath: string }) {
  const { t } = useTranslation();
  const loaded = useStoryRoleplayStore((s) => s.loaded);
  const loadError = useStoryRoleplayStore((s) => s.loadError);
  const storiesIndex = useStoryRoleplayStore((s) => s.storiesIndex);
  const storySummaries = useStoryRoleplayStore((s) => s.storySummaries);
  const activeStory = useStoryRoleplayStore((s) => s.activeStory);
  const activeTimeline = useStoryRoleplayStore((s) => s.activeTimeline);
  const activeSceneId = useStoryRoleplayStore((s) => s.activeSceneId);
  const stance = useStoryRoleplayStore((s) => s.stance);
  const sceneRuns = useStoryRoleplayStore((s) => s.sceneRuns);
  const actorContexts = useStoryRoleplayStore((s) => s.actorContexts);
  const narratorRuns = useStoryRoleplayStore((s) => s.narratorRuns);

  const loadStories = useStoryRoleplayStore((s) => s.loadStories);
  const reset = useStoryRoleplayStore((s) => s.reset);
  const createStory = useStoryRoleplayStore((s) => s.createStory);
  const selectStory = useStoryRoleplayStore((s) => s.selectStory);
  const deleteStory = useStoryRoleplayStore((s) => s.deleteStory);
  const updateSharedKnowledge = useStoryRoleplayStore((s) => s.updateSharedKnowledge);
  const upsertCastMember = useStoryRoleplayStore((s) => s.upsertCastMember);
  const importCastFromSoloAgent = useStoryRoleplayStore((s) => s.importCastFromSoloAgent);
  const removeCastMember = useStoryRoleplayStore((s) => s.removeCastMember);
  const toggleCastInScene = useStoryRoleplayStore((s) => s.toggleCastInScene);
  const selectScene = useStoryRoleplayStore((s) => s.selectScene);
  const updateSceneMeta = useStoryRoleplayStore((s) => s.updateSceneMeta);
  const insertTimelineNode = useStoryRoleplayStore((s) => s.insertTimelineNode);
  const createScene = useStoryRoleplayStore((s) => s.createScene);
  const advanceCursor = useStoryRoleplayStore((s) => s.advanceCursor);
  const setStance = useStoryRoleplayStore((s) => s.setStance);
  const setLiveInteractionConfig = useStoryRoleplayStore((s) => s.setLiveInteractionConfig);
  const requestDirectorChimeIn = useStoryRoleplayStore((s) => s.requestDirectorChimeIn);
  const pullCastAndSpeak = useStoryRoleplayStore((s) => s.pullCastAndSpeak);
  const stepAutoInteract = useStoryRoleplayStore((s) => s.stepAutoInteract);
  const continueBurst = useStoryRoleplayStore((s) => s.continueBurst);
  const sendAuthorTurn = useStoryRoleplayStore((s) => s.sendAuthorTurn);
  const stopSceneRun = useStoryRoleplayStore((s) => s.stopSceneRun);
  const addCastMemory = useStoryRoleplayStore((s) => s.addCastMemory);
  const reviseCastMemory = useStoryRoleplayStore((s) => s.reviseCastMemory);
  const refreshCastMemory = useStoryRoleplayStore((s) => s.refreshCastMemory);
  const refreshActorContext = useStoryRoleplayStore((s) => s.refreshActorContext);
  const previewSettlement = useStoryRoleplayStore((s) => s.previewSettlement);
  const commitSettlement = useStoryRoleplayStore((s) => s.commitSettlement);
  const discardScene = useStoryRoleplayStore((s) => s.discardScene);
  const rewindScene = useStoryRoleplayStore((s) => s.rewindScene);
  const dismissStaleUpstream = useStoryRoleplayStore((s) => s.dismissStaleUpstream);
  const sendNarratorTurn = useStoryRoleplayStore((s) => s.sendNarratorTurn);
  const stopNarrator = useStoryRoleplayStore((s) => s.stopNarrator);
  const clearNarrator = useStoryRoleplayStore((s) => s.clearNarrator);
  const setNarratorModelId = useStoryRoleplayStore((s) => s.setNarratorModelId);

  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [sharedModalOpen, setSharedModalOpen] = useState(false);
  const [castEditorOpen, setCastEditorOpen] = useState(false);
  const [settlementOpen, setSettlementOpen] = useState(false);
  const [editingCast, setEditingCast] = useState<StoryCastMember | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"director" | "notebook" | "trace" | "narrator">("director");
  const [notebookCastId, setNotebookCastId] = useState<string | null>(null);
  const [activeTraceKey, setActiveTraceKey] = useState<{ castId: string; turnIndex: number } | null>(null);
  const [highlightTurn, setHighlightTurn] = useState<number | null>(null);

  useEffect(() => {
    void loadStories(projectPath);
    return () => reset();
  }, [projectPath, loadStories, reset]);

  const activeScene = useMemo(
    () => (activeTimeline && activeSceneId
      ? activeTimeline.scenes.find((s) => s.id === activeSceneId) ?? null
      : null),
    [activeTimeline, activeSceneId],
  );
  const sceneRun = activeScene ? sceneRuns[activeScene.id] : undefined;
  const turns = sceneRun?.turns ?? [];
  const presentCastIds = useMemo(
    () => (activeScene ? currentPresentCastIds(activeScene.castIds, turns) : []),
    [activeScene, turns],
  );

  const aiCast = useMemo(
    () => (activeStory?.cast ?? []).filter((c) => c.control === "agent"),
    [activeStory],
  );
  const selectedNotebookCast = useMemo(
    () => aiCast.find((c) => c.id === notebookCastId) ?? aiCast[0] ?? null,
    [aiCast, notebookCastId],
  );

  const tracesByActor = useMemo(() => {
    const out: Record<string, typeof actorContexts[string]["contextTraceByTurn"]> = {};
    for (const [id, ctx] of Object.entries(actorContexts)) {
      out[id] = ctx.contextTraceByTurn;
    }
    return out;
  }, [actorContexts]);

  const staleCastIds = useMemo(
    () => presentCastIds.filter((id) => actorContexts[id]?.contextStale),
    [presentCastIds, actorContexts],
  );

  const sceneOrder = useMemo(
    () => (activeTimeline ? sceneOrderMap(activeTimeline) : null),
    [activeTimeline],
  );

  const notebookAdapter = useMemo<MemoryNotebookAdapter | undefined>(() => {
    if (!activeStory || !selectedNotebookCast || !activeTimeline) return undefined;
    const ctx = actorContexts[selectedNotebookCast.id];
    const currentOrder = activeScene && sceneOrder
      ? (sceneOrder.sceneOrder.get(activeScene.id) ?? 0)
      : 0;
    const sceneById = new Map(activeTimeline.scenes.map((s) => [s.id, s] as const));
    const nodeById = new Map(activeTimeline.nodes.map((n) => [n.id, n] as const));

    return {
      scopeKey: `${activeStory.meta.id}:${selectedNotebookCast.id}`,
      title: selectedNotebookCast.name,
      records: ctx?.memory ?? [],
      memoryStale: Boolean(ctx?.memoryStale),
      compacting: Boolean(ctx?.compacting),
      areaId: selectedNotebookCast.areaId,
      areaRootDir: storyAreasRoot(projectPath, activeStory.meta.id),
      describeRecord: (rec: MemoryRecord) => {
        if (!rec.storySceneId) {
          return {
            sourceLabel: t("roleplay.areaBrowser.handwritten"),
            futureLocked: false,
            canJumpTurn: false,
          };
        }
        if (activeScene && rec.storySceneId === activeScene.id) {
          return {
            sourceLabel: rec.turn > 0
              ? t("roleplay.memory.jumpToTurn", { n: rec.turn })
              : activeScene.title,
            futureLocked: false,
            canJumpTurn: rec.turn > 0,
          };
        }
        const originScene = sceneById.get(rec.storySceneId);
        const originNode = originScene ? nodeById.get(originScene.timelineNodeId) : undefined;
        const originOrder = sceneOrder?.sceneOrder.get(rec.storySceneId);
        const isDiscarded = Boolean(sceneOrder?.discarded.has(rec.storySceneId));
        const futureLocked =
          isDiscarded || originOrder === undefined || originOrder >= currentOrder;
        const sourceLabel = originNode && originScene
          ? `${originNode.label} · ${originScene.title}`
          : (originScene?.title ?? rec.storySceneId);
        return { sourceLabel, futureLocked, canJumpTurn: false };
      },
      onAdd: async (draft) => addCastMemory(selectedNotebookCast.id, draft),
      onRevise: async (id, patch) => reviseCastMemory(selectedNotebookCast.id, id, patch),
      onRefresh: async () => refreshCastMemory(selectedNotebookCast.id),
      onJump: (turn) => setHighlightTurn(turn),
      onAreaMutated: async () => refreshCastMemory(selectedNotebookCast.id),
    };
  }, [
    activeStory,
    selectedNotebookCast,
    activeTimeline,
    activeScene,
    actorContexts,
    projectPath,
    sceneOrder,
    addCastMemory,
    reviseCastMemory,
    refreshCastMemory,
    t,
  ]);

  if (!loaded) {
    return <div className={styles.blank}>{t("common.loading")}</div>;
  }

  if (loadError) {
    return (
      <div className={styles.errorBanner} role="alert">
        {loadError}
      </div>
    );
  }

  if (!activeStory || !activeTimeline) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyCard}>
          <Sparkles size={20} className={styles.emptyIcon} />
          <h2 className={styles.emptyTitle}>
            {t("roleplay.story.empty.title", { defaultValue: "在独立故事线里，让多个角色同场对手。" })}
          </h2>
          <p className={styles.emptyDesc}>
            {t("roleplay.story.empty.desc", {
              defaultValue: "每个故事都有独立的公共背景、角色档案、私有记忆与可插拔时间线。不同故事之间互不知情。",
            })}
          </p>
          <div className={styles.emptyForm}>
            <input
              className={styles.emptyInput}
              value={newTitle}
              disabled={creating}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder={t("roleplay.story.titlePlaceholder", { defaultValue: "输入第一个故事标题，如：雾港暗潮" })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newTitle.trim() && !creating) {
                  setCreating(true);
                  void createStory(newTitle.trim()).finally(() => {
                    setNewTitle("");
                    setCreating(false);
                  });
                }
              }}
            />
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={creating || !newTitle.trim()}
              onClick={() => {
                if (!newTitle.trim() || creating) return;
                setCreating(true);
                void createStory(newTitle.trim()).finally(() => {
                  setNewTitle("");
                  setCreating(false);
                });
              }}
            >
              <Plus size={14} />
              {t("roleplay.story.createFirst", { defaultValue: "创建故事" })}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeNode = activeScene
    ? activeTimeline.nodes.find((n) => n.id === activeScene.timelineNodeId) ?? null
    : null;
  const activeTrace = activeTraceKey
    ? actorContexts[activeTraceKey.castId]?.contextTraceByTurn[activeTraceKey.turnIndex]
    : undefined;

  return (
    <div className={styles.shell}>
      <StorySidebar
        story={activeStory}
        timeline={activeTimeline}
        activeSceneId={activeSceneId}
        presentCastIds={presentCastIds}
        storyIds={storiesIndex.order}
        summaries={storySummaries}
        onSelectStory={(id) => void selectStory(id)}
        onCreateStory={async (title) => {
          await createStory(title);
        }}
        onDeleteStory={async (id) => {
          await deleteStory(id);
        }}
        onOpenSharedKnowledge={() => setSharedModalOpen(true)}
        onAddCast={() => {
          setEditingCast(null);
          setCastEditorOpen(true);
        }}
        onEditCast={(member) => {
          setEditingCast(member);
          setCastEditorOpen(true);
        }}
        onImportSoloAgent={async (agent, instruction) => {
          await importCastFromSoloAgent(agent, instruction);
        }}
        onToggleCastInScene={toggleCastInScene}
        onSelectScene={(id) => {
          setActiveTraceKey(null);
          setHighlightTurn(null);
          void selectScene(id);
        }}
        onInsertNode={async (index, label) => {
          await insertTimelineNode(index, label);
        }}
        onCreateScene={async (nodeId, title) => {
          await createScene(nodeId, title);
        }}
        onAdvanceCursor={advanceCursor}
      />

      {activeScene ? (
        <StoryStage
          scene={activeScene}
          node={activeNode}
          cast={activeStory.cast}
          turns={turns}
          runningActorId={sceneRun?.runningActorId ?? null}
          streamingText={sceneRun?.streamingText ?? ""}
          error={sceneRun?.error ?? null}
          staleCastIds={staleCastIds}
          tracesByActor={tracesByActor}
          activeTraceKey={activeTraceKey}
          drawerOpen={drawerOpen}
          drawerTab={drawerTab}
          highlightTurn={highlightTurn}
          onSelectTrace={(castId, turnIndex) => {
            setActiveTraceKey({ castId, turnIndex });
            setDrawerTab("trace");
            setDrawerOpen(true);
          }}
          onRefreshActorContext={(castId) => void refreshActorContext(castId)}
          onRewindTurn={(turnIndex) => {
            if (window.confirm(t("roleplay.story.stage.rewindConfirm", { n: turnIndex, defaultValue: `确认将本场回退到第 ${turnIndex} 轮之前？此操作会先自动备份。` }))) {
              void rewindScene(activeScene.id, turnIndex);
            }
          }}
          onDismissStaleUpstream={() => void dismissStaleUpstream(activeScene.id)}
          onOpenDrawer={(tab) => {
            if (drawerOpen && drawerTab === tab) setDrawerOpen(false);
            else {
              setDrawerTab(tab);
              setDrawerOpen(true);
            }
          }}
          composer={
            <StoryComposer
              cast={activeStory.cast}
              presentCastIds={presentCastIds}
              stance={stance}
              interaction={activeScene.interaction}
              running={Boolean(sceneRun?.runningActorId)}
              burstCompleted={sceneRun?.burstCompleted ?? 0}
              pauseReason={sceneRun?.pauseReason ?? "idle"}
              awaitingTargetName={sceneRun?.awaitingTargetName ?? null}
              onChangeStance={setStance}
              onUpdateInteraction={(patch) => setLiveInteractionConfig(activeScene.id, patch)}
              onContinueBurst={() => continueBurst(activeScene.id)}
              onSend={async (text, opts) => {
                await sendAuthorTurn(activeScene.id, text, opts);
              }}
              onStop={() => stopSceneRun(activeScene.id)}
            />
          }
        />
      ) : (
        <main className={styles.stage}>
          <div className={styles.blank}>
            {t("roleplay.story.stage.pickScene", { defaultValue: "从左侧时间线选择或创建一个场景。" })}
          </div>
        </main>
      )}

      {drawerOpen && (
        <aside className={styles.drawer}>
          <header className={styles.drawerHead}>
            <div className={styles.drawerTabs} role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === "director"}
                className={`${styles.drawerTabBtn} ${drawerTab === "director" ? styles.drawerTabBtnOn : ""}`}
                onClick={() => setDrawerTab("director")}
              >
                {t("roleplay.story.drawer.director", { defaultValue: "导演与进度" })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === "notebook"}
                className={`${styles.drawerTabBtn} ${drawerTab === "notebook" ? styles.drawerTabBtnOn : ""}`}
                onClick={() => setDrawerTab("notebook")}
              >
                {t("roleplay.memory.open")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === "trace"}
                className={`${styles.drawerTabBtn} ${drawerTab === "trace" ? styles.drawerTabBtnOn : ""}`}
                onClick={() => setDrawerTab("trace")}
              >
                {t("roleplay.story.drawer.trace", { defaultValue: "取材追溯" })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === "narrator"}
                className={`${styles.drawerTabBtn} ${drawerTab === "narrator" ? styles.drawerTabBtnOn : ""}`}
                onClick={() => setDrawerTab("narrator")}
              >
                {t("roleplay.story.drawer.narrator", { defaultValue: "故事旁白" })}
              </button>
            </div>
            <button
              type="button"
              className={styles.drawerClose}
              onClick={() => setDrawerOpen(false)}
              aria-label={t("common.close")}
            >
              <X size={13} />
            </button>
          </header>

          {drawerTab === "director" ? (
            activeScene ? (
              <div className={styles.drawerBody}>
                <StoryDirectorPane
                  scene={activeScene}
                  cast={activeStory.cast}
                  presentCastIds={presentCastIds}
                  runningActorId={sceneRun?.runningActorId ?? null}
                  burstCompleted={sceneRun?.burstCompleted ?? 0}
                  onUpdateSceneMeta={(patch) => updateSceneMeta(activeScene.id, patch)}
                  onUpdateInteraction={(patch) => setLiveInteractionConfig(activeScene.id, patch)}
                  onStepAutoInteract={(limit) => stepAutoInteract(activeScene.id, limit)}
                  onToggleCast={(castId) => toggleCastInScene(activeScene.id, castId)}
                  onChimeIn={(castId, note) => requestDirectorChimeIn(activeScene.id, castId, note)}
                  onPullAndSpeak={(castId, note) => pullCastAndSpeak(activeScene.id, castId, note)}
                  onOpenSettlement={() => setSettlementOpen(true)}
                  onDiscardScene={() => {
                    if (window.confirm(t("roleplay.story.director.discardConfirm", { defaultValue: "作废本场将移除本场写入的角色记忆并隐藏本场时间线记录（会提前备份），确认继续？" }))) {
                      void discardScene(activeScene.id);
                    }
                  }}
                />
              </div>
            ) : (
              <div className={styles.drawerEmpty}>
                {t("roleplay.story.stage.pickScene", { defaultValue: "从左侧时间线选择或创建一个场景。" })}
              </div>
            )
          ) : drawerTab === "notebook" ? (
            <div className={styles.drawerBody}>
              {aiCast.length === 0 ? (
                <div className={styles.drawerEmpty}>
                  {t("roleplay.story.cast.empty", { defaultValue: "还没有故事角色，点左侧添加。" })}
                </div>
              ) : (
                <>
                  <div className={styles.castPills}>
                    {aiCast.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={`${styles.castPill} ${selectedNotebookCast?.id === c.id ? styles.castPillOn : ""}`}
                        onClick={() => setNotebookCastId(c.id)}
                      >
                        <span className={styles.pillAvatar}>{avatarGlyph(c.name)}</span>
                        {c.name}
                      </button>
                    ))}
                  </div>
                  {selectedNotebookCast && notebookAdapter && (
                    <div className={styles.notebookWrap}>
                      <MemoryPanel agentId={selectedNotebookCast.id} adapter={notebookAdapter} />
                    </div>
                  )}
                </>
              )}
            </div>
          ) : drawerTab === "narrator" ? (
            <div className={styles.drawerBody}>
              <StoryNarratorPane
                storyId={activeStory.meta.id}
                turns={narratorRuns[activeStory.meta.id]?.turns ?? []}
                running={Boolean(narratorRuns[activeStory.meta.id]?.running)}
                streaming={narratorRuns[activeStory.meta.id]?.streaming ?? ""}
                error={narratorRuns[activeStory.meta.id]?.error ?? null}
                modelId={narratorRuns[activeStory.meta.id]?.modelId ?? null}
                onSelectModel={setNarratorModelId}
                onSend={sendNarratorTurn}
                onStop={stopNarrator}
                onClear={clearNarrator}
              />
            </div>
          ) : (
            <div className={styles.drawerBody}>
              {activeTrace ? (
                <div className={styles.traceWrap}>
                  <TraceBody trace={activeTrace} />
                </div>
              ) : (
                <div className={styles.drawerEmpty}>
                  {t("roleplay.story.drawer.traceEmpty", {
                    defaultValue: "点击角色台词下方的「取材」查看该角色当时看见的公共知识、私有知识与因果记忆。",
                  })}
                </div>
              )}
            </div>
          )}
        </aside>
      )}

      {sharedModalOpen && (
        <StorySharedKnowledgeModal
          initial={activeStory.meta.sharedKnowledge}
          onSave={updateSharedKnowledge}
          onClose={() => setSharedModalOpen(false)}
        />
      )}

      {castEditorOpen && (
        <StoryCastEditor
          editing={editingCast}
          onSave={async (draft) => {
            await upsertCastMember(draft);
          }}
          onDelete={removeCastMember}
          onClose={() => setCastEditorOpen(false)}
        />
      )}

      {settlementOpen && activeScene && (
        <StorySettlementModal
          sceneTitle={activeScene.title}
          onGeneratePreview={(brief) => previewSettlement(activeScene.id, brief)}
          onCommit={(drafts, summaryText) => commitSettlement(activeScene.id, drafts, summaryText)}
          onClose={() => setSettlementOpen(false)}
        />
      )}
    </div>
  );
}
