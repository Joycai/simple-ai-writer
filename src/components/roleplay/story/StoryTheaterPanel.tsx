import { useEffect, useMemo, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Sparkles, X } from "lucide-react";
import { useImeGuard } from "../../../lib/ime";
import { isSceneEditable, type StoryCastMember, type StoryTurn, type TransitionSuggestion } from "../../../lib/roleplay/story/model";
import { currentPresentCastIds } from "../../../lib/roleplay/story/transcript";
import { useLoreStore } from "../../../stores/loreStore";
import { useAgentStore } from "../../../stores/agentStore";
import { useStoryRoleplayStore } from "../../../stores/storyRoleplayStore";
import { TraceBody } from "../TurnTrace";
import { StoryCastEditor } from "./StoryCastEditor";
import { StoryComposer } from "./StoryComposer";
import { StoryDirectorConfigModal } from "./StoryDirectorConfigModal";
import { StoryDirectorPane } from "./StoryDirectorPane";
import { StoryNarratorPane } from "./StoryNarratorPane";
import { StorySettlementModal } from "./StorySettlementModal";
import { StorySharedKnowledgeModal } from "./StorySharedKnowledgeModal";
import { StorySidebar } from "./StorySidebar";
import { StoryStage } from "./StoryStage";
import { StoryNotebook, useStoryNotebook } from "./StoryNotebook";
import { useStoryStageActions } from "./useStoryStageActions";
import styles from "./StoryTheaterPanel.module.css";

const EMPTY_TURNS: StoryTurn[] = [];

export function StoryTheaterPanel({
  projectPath,
  canLeaveRef,
}: {
  projectPath: string;
  canLeaveRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const loreIndex = useLoreStore((s) => s.index);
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
  const createStory = useStoryRoleplayStore((s) => s.createStory);
  const selectStory = useStoryRoleplayStore((s) => s.selectStory);
  const deleteStory = useStoryRoleplayStore((s) => s.deleteStory);
  const updateSharedKnowledge = useStoryRoleplayStore((s) => s.updateSharedKnowledge);
  const upsertCastMember = useStoryRoleplayStore((s) => s.upsertCastMember);
  const setCastModel = useStoryRoleplayStore((s) => s.setCastModel);
  const setDirectorModel = useStoryRoleplayStore((s) => s.setDirectorModel);
  const setDirectorInstruction = useStoryRoleplayStore((s) => s.setDirectorInstruction);
  const resetAllCastModels = useStoryRoleplayStore((s) => s.resetAllCastModels);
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
  const refreshActorContext = useStoryRoleplayStore((s) => s.refreshActorContext);
  const recheckActorContexts = useStoryRoleplayStore((s) => s.recheckActorContexts);
  const previewSettlement = useStoryRoleplayStore((s) => s.previewSettlement);
  const commitSettlement = useStoryRoleplayStore((s) => s.commitSettlement);
  const discardScene = useStoryRoleplayStore((s) => s.discardScene);
  const rewindScene = useStoryRoleplayStore((s) => s.rewindScene);
  const dismissStaleUpstream = useStoryRoleplayStore((s) => s.dismissStaleUpstream);
  const sendNarratorTurn = useStoryRoleplayStore((s) => s.sendNarratorTurn);
  const stopNarrator = useStoryRoleplayStore((s) => s.stopNarrator);
  const clearNarrator = useStoryRoleplayStore((s) => s.clearNarrator);
  const setNarratorModelId = useStoryRoleplayStore((s) => s.setNarratorModelId);
  const planDirectorProgression = useStoryRoleplayStore((s) => s.planDirectorProgression);
  const updateDirectorPlanDraft = useStoryRoleplayStore((s) => s.updateDirectorPlanDraft);
  const approveAndRunDirectorPlan = useStoryRoleplayStore((s) => s.approveAndRunDirectorPlan);
  const resumeDirectorPlan = useStoryRoleplayStore((s) => s.resumeDirectorPlan);
  const pauseDirectorPlan = useStoryRoleplayStore((s) => s.pauseDirectorPlan);
  const skipCurrentDirectorBeat = useStoryRoleplayStore((s) => s.skipCurrentDirectorBeat);
  const clearDirectorPlan = useStoryRoleplayStore((s) => s.clearDirectorPlan);
  const writeDirectorNarration = useStoryRoleplayStore((s) => s.writeDirectorNarration);
  const draftSceneTransition = useStoryRoleplayStore((s) => s.draftSceneTransition);
  const applyTransitionSuggestion = useStoryRoleplayStore((s) => s.applyTransitionSuggestion);
  const dismissTransitionSuggestion = useStoryRoleplayStore((s) => s.dismissTransitionSuggestion);

  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [sharedModalOpen, setSharedModalOpen] = useState(false);
  const [directorConfigOpen, setDirectorConfigOpen] = useState(false);
  const [castEditorOpen, setCastEditorOpen] = useState(false);
  const [settlementOpen, setSettlementOpen] = useState(false);
  const [pendingTransition, setPendingTransition] = useState<{
    sceneId: string;
    suggestion: TransitionSuggestion;
  } | null>(null);
  const [editingCast, setEditingCast] = useState<StoryCastMember | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"director" | "notebook" | "trace" | "narrator">("director");

  const narratorSurface = activeStory ? `story-narrator:${activeStory.meta.id}` : "";
  const narratorPendingCount = useAgentStore((s) =>
    narratorSurface
      ? s.pending.filter((p) => p.surface === narratorSurface).length
        + s.pendingRoundLimits.filter((p) => p.surface === narratorSurface).length
        + s.pendingTruncations.filter((p) => p.surface === narratorSurface).length
      : 0,
  );

  useEffect(() => {
    void loadStories(projectPath);
  }, [projectPath, loadStories]);

  useEffect(() => {
    if (loaded && activeStory && activeSceneId) {
      void recheckActorContexts();
    }
  }, [loreIndex, loaded, activeStory?.meta.id, activeSceneId, recheckActorContexts]);

  useEffect(() => {
    if (narratorPendingCount > 0) {
      setDrawerTab("narrator");
      setDrawerOpen(true);
    }
  }, [narratorPendingCount]);

  const activeScene = useMemo(
    () => (activeTimeline && activeSceneId
      ? activeTimeline.scenes.find((s) => s.id === activeSceneId) ?? null
      : null),
    [activeTimeline, activeSceneId],
  );
  const sceneRun = activeScene ? sceneRuns[activeScene.id] : undefined;
  const turns = sceneRun?.turns ?? EMPTY_TURNS;
  const presentCastIds = useMemo(
    () => (activeScene ? currentPresentCastIds(activeScene.castIds, turns) : []),
    [activeScene, turns],
  );
  const runningCastIds = useMemo(
    () => Object.values(sceneRuns).map((r) => r.runningActorId).filter((id): id is string => Boolean(id)),
    [sceneRuns],
  );
  const directorRunning = useMemo(
    () =>
      Object.values(sceneRuns).some(
        (r) => r.directorBusy !== "idle" || r.directorPlan?.status === "running",
      ),
    [sceneRuns],
  );
  const activeDirectorRunning = Boolean(
    sceneRun && (sceneRun.directorBusy !== "idle" || sceneRun.directorPlan?.status === "running"),
  );
  const blockedBeatTitle = useMemo(
    () => sceneRun?.directorPlan?.beats.find((b) => b.status === "blocked-player")?.title ?? null,
    [sceneRun?.directorPlan],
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

  const {
    stageBusy, actionError, activeTraceKey, setActiveTraceKey, highlightTurn, clearSelection, jumpToTurn, runAction,
  } = useStoryStageActions(projectPath, activeStory?.meta.id, activeSceneId);
  const notebook = useStoryNotebook(projectPath, activeScene, jumpToTurn, canLeaveRef);
  const {
    selectedNotebookCast, setNotebookCastId, confirmLeaveNotebook, resetNotebook, canLeaveNotebook,
  } = notebook;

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

  const submitEmptyStory = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      await createStory(trimmed);
      setNewTitle("");
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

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
              aria-label={t("roleplay.story.titlePlaceholder", { defaultValue: "输入故事标题，如：雾港暗潮" })}
              placeholder={t("roleplay.story.titlePlaceholder", { defaultValue: "输入故事标题，如：雾港暗潮" })}
              {...ime.imeProps}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newTitle.trim() && !creating && !ime.isComposing(e)) {
                  void submitEmptyStory();
                }
              }}
            />
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={creating || !newTitle.trim()}
              onClick={() => void submitEmptyStory()}
            >
              <Plus size={14} />
              {t("roleplay.story.createFirst", { defaultValue: "创建故事" })}
            </button>
          </div>
          {createError && (
            <div className={styles.errorBanner} role="alert">
              {createError}
            </div>
          )}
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
  const narratorActive = narratorPendingCount > 0 || Boolean(narratorRuns[activeStory.meta.id]?.running);
  const canLeaveStoryRun = () =>
    !narratorActive
    || window.confirm(t("roleplay.story.narrator.pendingSwitchConfirm", {
      defaultValue: "故事旁白正在生成或有待确认的审批卡，切换会取消当前生成，确定继续？",
    }));
  const closeDrawer = () => {
    if (drawerOpen && drawerTab === "notebook" && !canLeaveNotebook()) return;
    setDrawerOpen(false);
  };
  const switchDrawerTab = (next: "director" | "notebook" | "trace" | "narrator") => {
    if (drawerTab === next) {
      if (!drawerOpen) setDrawerOpen(true);
      return;
    }
    if (drawerOpen && drawerTab === "notebook" && !canLeaveNotebook()) return;
    setDrawerTab(next);
    setDrawerOpen(true);
  };

  return (
    <div className={styles.shell}>
      <StorySidebar
        key={activeStory.meta.id}
        story={activeStory}
        timeline={activeTimeline}
        activeSceneId={activeSceneId}
        presentCastIds={presentCastIds}
        runningCastIds={runningCastIds}
        directorRunning={directorRunning}
        canDirectorTransition={Boolean(
          activeScene
          && isSceneEditable(activeScene.status)
          && !activeDirectorRunning
          && !sceneRun?.runningActorId
        )}
        storyIds={storiesIndex.order}
        summaries={storySummaries}
        disabled={stageBusy}
        onSelectStory={(id) => {
          if (id === activeStory.meta.id) return;
          if (!confirmLeaveNotebook() || !canLeaveStoryRun()) return;
          resetNotebook();
          runAction(() => selectStory(id), "navigate");
        }}
        onCreateStory={async (title) => {
          if (!confirmLeaveNotebook() || !canLeaveStoryRun()) return false;
          resetNotebook();
          await createStory(title);
          return true;
        }}
        onDeleteStory={async (id) => {
          if (!confirmLeaveNotebook() || !canLeaveStoryRun()) return;
          resetNotebook();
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
        onChangeCastModel={setCastModel}
        onChangeDirectorModel={setDirectorModel}
        onEditDirector={() => setDirectorConfigOpen(true)}
        onResetAllCastModels={resetAllCastModels}
        onImportSoloAgent={async (agent, instruction) => {
          await importCastFromSoloAgent(agent, instruction);
        }}
        onToggleCastInScene={toggleCastInScene}
        onSelectScene={(id) => {
          if (id === activeSceneId) return;
          if (!canLeaveNotebook()) return;
          clearSelection();
          runAction(() => selectScene(id), "navigate");
        }}
        onInsertNode={async (index, label) => {
          await insertTimelineNode(index, label);
        }}
        onCreateScene={async (nodeId, title) => {
          if (!canLeaveNotebook()) return false;
          await createScene(nodeId, title);
          return true;
        }}
        onAdvanceCursor={async () => {
          if (!canLeaveNotebook()) return;
          await advanceCursor();
        }}
        onDirectorTransition={() => {
          if (!activeScene || !isSceneEditable(activeScene.status) || !canLeaveNotebook()) return;
          setDrawerTab("director");
          setDrawerOpen(true);
          void draftSceneTransition(activeScene.id).catch(() => {});
        }}
      />

      {activeScene ? (
        <StoryStage
          scene={activeScene}
          node={activeNode}
          cast={activeStory.cast}
          turns={turns}
          runningActorId={sceneRun?.runningActorId ?? null}
          streamingText={sceneRun?.streamingText ?? ""}
          directorBusy={sceneRun?.directorBusy ?? "idle"}
          directorStreamingText={sceneRun?.directorStreamingText ?? ""}
          directorPlan={sceneRun?.directorPlan ?? null}
          error={actionError ?? sceneRun?.error ?? null}
          busy={stageBusy}
          staleCastIds={staleCastIds}
          tracesByActor={tracesByActor}
          activeTraceKey={activeTraceKey}
          drawerOpen={drawerOpen}
          drawerTab={drawerTab}
          narratorPendingCount={narratorPendingCount}
          highlightTurn={highlightTurn}
          onSelectTrace={(castId, turnIndex) => {
            if (
              drawerOpen
              && drawerTab === "trace"
              && activeTraceKey?.castId === castId
              && activeTraceKey?.turnIndex === turnIndex
            ) {
              closeDrawer();
              return;
            }
            if (drawerOpen && drawerTab === "notebook" && !canLeaveNotebook()) return;
            setActiveTraceKey({ castId, turnIndex });
            setDrawerTab("trace");
            setDrawerOpen(true);
          }}
          onRefreshActorContext={(castId) => runAction(() => refreshActorContext(castId))}
          onRewindTurn={(turnIndex) => {
            if (stageBusy || !isSceneEditable(activeScene.status)) return;
            if (!window.confirm(t("roleplay.story.stage.rewindConfirm", { n: turnIndex, defaultValue: `确认将本场回退到第 ${turnIndex} 轮之前？此操作会先自动备份。` }))) return;
            runAction(() => rewindScene(activeScene.id, turnIndex), "exclusive");
          }}
          onDismissStaleUpstream={() => runAction(() => dismissStaleUpstream(activeScene.id))}
          onOpenDrawer={(tab) => {
            if (drawerOpen && drawerTab === tab) closeDrawer();
            else switchDrawerTab(tab);
          }}
          composer={
            <StoryComposer
              key={activeScene.id}
              sceneStatus={activeScene.status}
              disabled={stageBusy}
              cast={activeStory.cast}
              presentCastIds={presentCastIds}
              stance={stance}
              interaction={activeScene.interaction}
              running={Boolean(sceneRun?.runningActorId)}
              directorRunning={activeDirectorRunning}
              directorPlanStatus={sceneRun?.directorPlan?.status ?? null}
              blockedBeatTitle={blockedBeatTitle}
              burstCompleted={sceneRun?.burstCompleted ?? 0}
              pauseReason={sceneRun?.pauseReason ?? "idle"}
              awaitingTargetName={sceneRun?.awaitingTargetName ?? null}
              onChangeStance={setStance}
              onUpdateInteraction={(patch) => setLiveInteractionConfig(activeScene.id, patch)}
              onContinueBurst={() => continueBurst(activeScene.id)}
              onResumeDirectorPlan={() => resumeDirectorPlan(activeScene.id)}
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

      <aside className={styles.drawer} hidden={!drawerOpen}>
        <header className={styles.drawerHead}>
          <div className={styles.drawerTabs} role="tablist" aria-label={t("roleplay.story.drawer.director", { defaultValue: "导演与进度" })}>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "director"}
              className={`${styles.drawerTabBtn} ${drawerTab === "director" ? styles.drawerTabBtnOn : ""}`}
              onClick={() => switchDrawerTab("director")}
            >
              {t("roleplay.story.drawer.director", { defaultValue: "导演与进度" })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "notebook"}
              className={`${styles.drawerTabBtn} ${drawerTab === "notebook" ? styles.drawerTabBtnOn : ""}`}
              onClick={() => switchDrawerTab("notebook")}
            >
              {t("roleplay.memory.open")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "trace"}
              className={`${styles.drawerTabBtn} ${drawerTab === "trace" ? styles.drawerTabBtnOn : ""}`}
              onClick={() => switchDrawerTab("trace")}
            >
              {t("roleplay.story.drawer.trace", { defaultValue: "取材追溯" })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "narrator"}
              className={`${styles.drawerTabBtn} ${drawerTab === "narrator" ? styles.drawerTabBtnOn : ""}`}
              onClick={() => switchDrawerTab("narrator")}
            >
              {t("roleplay.story.drawer.narrator", { defaultValue: "故事旁白" })}
              {narratorPendingCount > 0 && <span className={styles.tabBadge}>{narratorPendingCount}</span>}
            </button>
          </div>
          <button
            type="button"
            className={styles.drawerClose}
            onClick={closeDrawer}
            aria-label={t("common.close")}
          >
            <X size={13} />
          </button>
        </header>

        {drawerTab === "director" && (
          activeScene ? (
            <div className={styles.drawerBody}>
              <StoryDirectorPane
                key={activeScene.id}
                scene={activeScene}
                cast={activeStory.cast}
                presentCastIds={presentCastIds}
                runningActorId={sceneRun?.runningActorId ?? null}
                burstCompleted={sceneRun?.burstCompleted ?? 0}
                directorPlan={sceneRun?.directorPlan ?? null}
                directorBusy={sceneRun?.directorBusy ?? "idle"}
                busy={stageBusy}
                onUpdateSceneMeta={(patch) => updateSceneMeta(activeScene.id, patch)}
                onUpdateInteraction={(patch) => setLiveInteractionConfig(activeScene.id, patch)}
                onStepAutoInteract={(limit) => stepAutoInteract(activeScene.id, limit)}
                onToggleCast={(castId) => toggleCastInScene(activeScene.id, castId)}
                onChimeIn={(castId, note) => requestDirectorChimeIn(activeScene.id, castId, note)}
                onPullAndSpeak={(castId, note) => pullCastAndSpeak(activeScene.id, castId, note)}
                onPlanProgression={(idea, rev) => planDirectorProgression(activeScene.id, idea, rev)}
                onUpdateDirectorPlan={(updater) => updateDirectorPlanDraft(activeScene.id, updater)}
                onApproveDirectorPlan={(opts) => approveAndRunDirectorPlan(activeScene.id, opts)}
                onResumeDirectorPlan={(opts) => resumeDirectorPlan(activeScene.id, opts)}
                onPauseDirectorPlan={() => pauseDirectorPlan(activeScene.id)}
                onSkipCurrentDirectorBeat={() => skipCurrentDirectorBeat(activeScene.id)}
                onClearDirectorPlan={() => clearDirectorPlan(activeScene.id)}
                onWriteNarration={(hint) => writeDirectorNarration(activeScene.id, hint)}
                onDraftTransition={(hint) => draftSceneTransition(activeScene.id, hint)}
                onSettleAndTransition={(edited) => {
                  setPendingTransition({ sceneId: activeScene.id, suggestion: edited });
                  setSettlementOpen(true);
                }}
                onApplyTransitionDirect={async (edited) => {
                  if (!canLeaveNotebook()) return;
                  await applyTransitionSuggestion(activeScene.id, edited);
                }}
                onDismissTransition={() => dismissTransitionSuggestion(activeScene.id)}
                onJumpTurn={jumpToTurn}
                onOpenSettlement={() => {
                  setPendingTransition(null);
                  setSettlementOpen(true);
                }}
                onDiscardScene={() => {
                  if (stageBusy) return;
                  if (!window.confirm(t("roleplay.story.director.discardConfirm", { defaultValue: "作废本场将移除本场写入的角色记忆并隐藏本场时间线记录（会提前备份），确认继续？" }))) return;
                  if (!confirmLeaveNotebook()) return;
                  resetNotebook();
                  runAction(() => discardScene(activeScene.id), "exclusive");
                }}
              />
            </div>
          ) : (
            <div className={styles.drawerEmpty}>
              {t("roleplay.story.stage.pickScene", { defaultValue: "从左侧时间线选择或创建一个场景。" })}
            </div>
          )
        )}

        <div className={styles.drawerBody} hidden={drawerTab !== "notebook"}>
          <StoryNotebook notebook={notebook} />
        </div>

        <div className={styles.drawerBody} hidden={drawerTab !== "narrator"}>
          <StoryNarratorPane
            key={activeStory.meta.id}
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

        {drawerTab === "trace" && (
          <div className={styles.drawerBody}>
            {activeTrace && activeTraceKey ? (
              <div className={styles.traceWrap}>
                <TraceBody
                  key={`${activeTraceKey.castId}:${activeTraceKey.turnIndex}`}
                  trace={activeTrace}
                  onOpenArea={() => {
                    if (activeTraceKey.castId !== selectedNotebookCast?.id && !canLeaveNotebook()) return;
                    setNotebookCastId(activeTraceKey.castId);
                    switchDrawerTab("notebook");
                  }}
                />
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
          onCommit={async (drafts, summaryText) => {
            const targetSceneId = activeScene.id;
            const pending = pendingTransition?.sceneId === targetSceneId ? pendingTransition : null;
            await commitSettlement(targetSceneId, drafts, summaryText);
            if (pending) {
              setPendingTransition(null);
              await applyTransitionSuggestion(pending.sceneId, pending.suggestion);
            }
          }}
          onClose={() => {
            setPendingTransition(null);
            setSettlementOpen(false);
          }}
        />
      )}

      {directorConfigOpen && (
        <StoryDirectorConfigModal
          initialInstruction={activeStory.meta.director?.instruction ?? ""}
          onSave={setDirectorInstruction}
          onClose={() => setDirectorConfigOpen(false)}
        />
      )}
    </div>
  );
}
