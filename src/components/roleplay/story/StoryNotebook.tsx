import { useLayoutEffect, useMemo, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { avatarGlyph, type MemoryRecord } from "../../../lib/roleplay/model";
import { isSceneEditable, type StoryScene } from "../../../lib/roleplay/story/model";
import { storyAreasRoot } from "../../../lib/roleplay/story/store";
import { sceneOrderMap } from "../../../lib/roleplay/story/timeline";
import { useStoryRoleplayStore } from "../../../stores/storyRoleplayStore";
import { MemoryPanel, type MemoryNotebookAdapter } from "../MemoryPanel";
import styles from "./StoryTheaterPanel.module.css";

export function useStoryNotebook(
  projectPath: string,
  activeScene: StoryScene | null,
  onJump: (turn: number) => void,
  canLeaveRef?: MutableRefObject<(() => boolean) | null>,
) {
  const { t } = useTranslation();
  const activeStory = useStoryRoleplayStore((s) => s.activeStory);
  const activeTimeline = useStoryRoleplayStore((s) => s.activeTimeline);
  const actorContexts = useStoryRoleplayStore((s) => s.actorContexts);
  const areaRevision = useStoryRoleplayStore((s) => s.areaRevision);
  const addCastMemory = useStoryRoleplayStore((s) => s.addCastMemory);
  const reviseCastMemory = useStoryRoleplayStore((s) => s.reviseCastMemory);
  const refreshCastMemory = useStoryRoleplayStore((s) => s.refreshCastMemory);
  const bumpAreaRevision = useStoryRoleplayStore((s) => s.bumpAreaRevision);
  const [notebookDirty, setNotebookDirty] = useState(false);
  const [notebookResetKey, setNotebookResetKey] = useState(0);
  const [notebookCastId, setNotebookCastId] = useState<string | null>(null);
  const aiCast = useMemo(
    () => (activeStory?.cast ?? []).filter((c) => c.control === "agent"),
    [activeStory],
  );
  const selectedNotebookCast = useMemo(
    () => aiCast.find((c) => c.id === notebookCastId) ?? aiCast[0] ?? null,
    [aiCast, notebookCastId],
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
      scopeKey: `${activeStory.meta.id}:${activeScene?.id ?? ""}:${selectedNotebookCast.id}`,
      title: selectedNotebookCast.name,
      records: ctx?.memory ?? [],
      memoryStale: Boolean(ctx?.memoryStale),
      compacting: Boolean(ctx?.compacting),
      areaId: selectedNotebookCast.areaId,
      areaRootDir: storyAreasRoot(projectPath, activeStory.meta.id),
      areaRevision,
      variant: "drawer",
      readOnly: Boolean(activeScene && !isSceneEditable(activeScene.status)),
      describeRecord: (rec: MemoryRecord) => {
        if (!rec.storySceneId) {
          return {
            sourceLabel: t("roleplay.areaBrowser.handwritten"),
            futureLocked: false,
            canJumpTurn: false,
          };
        }
        const originScene = sceneById.get(rec.storySceneId);
        const originNode = originScene ? nodeById.get(originScene.timelineNodeId) : undefined;
        const sourceLabel = originNode && originScene
          ? `${originNode.label} · ${originScene.title}`
          : (originScene?.title ?? rec.storySceneId);
        const isDiscarded = Boolean(sceneOrder?.discarded.has(rec.storySceneId));
        if (!activeScene) {
          return { sourceLabel, futureLocked: isDiscarded, canJumpTurn: false };
        }
        if (isDiscarded) {
          return { sourceLabel, futureLocked: true, canJumpTurn: false };
        }
        if (rec.storySceneId === activeScene.id) {
          return {
            sourceLabel: rec.turn > 0
              ? t("roleplay.memory.jumpToTurn", { n: rec.turn })
              : activeScene.title,
            futureLocked: false,
            canJumpTurn: rec.turn > 0,
          };
        }
        const originOrder = sceneOrder?.sceneOrder.get(rec.storySceneId);
        const futureLocked = originOrder === undefined || originOrder >= currentOrder;
        return { sourceLabel, futureLocked, canJumpTurn: false };
      },
      onAdd: async (draft) => addCastMemory(selectedNotebookCast.id, draft),
      onRevise: async (id, patch) => reviseCastMemory(selectedNotebookCast.id, id, patch),
      onRefresh: async () => refreshCastMemory(selectedNotebookCast.id),
      onJump,
      onAreaMutated: async () => {
        bumpAreaRevision();
        await refreshCastMemory(selectedNotebookCast.id);
      },
    };
  }, [
    activeStory,
    selectedNotebookCast,
    activeTimeline,
    activeScene,
    actorContexts,
    projectPath,
    areaRevision,
    sceneOrder,
    addCastMemory,
    reviseCastMemory,
    refreshCastMemory,
    bumpAreaRevision,
    onJump,
    t,
  ]);

  const confirmLeaveNotebook = () =>
    !notebookDirty || window.confirm(t("common.unsavedConfirm"));
  const resetNotebook = () => {
    if (!notebookDirty) return;
    setNotebookResetKey((k) => k + 1);
    setNotebookDirty(false);
  };
  const canLeaveNotebook = () => {
    if (!confirmLeaveNotebook()) return false;
    resetNotebook();
    return true;
  };
  useLayoutEffect(() => {
    if (!canLeaveRef) return;
    canLeaveRef.current = confirmLeaveNotebook;
    return () => {
      canLeaveRef.current = null;
    };
  });

  return {
    aiCast, selectedNotebookCast, setNotebookCastId, notebookAdapter, notebookResetKey,
    setNotebookDirty, confirmLeaveNotebook, resetNotebook, canLeaveNotebook,
  };
}

export function StoryNotebook({ notebook }: { notebook: ReturnType<typeof useStoryNotebook> }) {
  const { t } = useTranslation();
  const {
    aiCast, selectedNotebookCast, setNotebookCastId, notebookAdapter, notebookResetKey,
    setNotebookDirty, canLeaveNotebook,
  } = notebook;
  return (
    <>
      {aiCast.length === 0 ? (
        <div className={styles.drawerEmpty}>
          {t("roleplay.story.notebook.noAiCast", { defaultValue: "还没有 AI 角色，请在左侧花名册添加。" })}
        </div>
      ) : (
        <>
          <div className={styles.castPills}>
            {aiCast.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={selectedNotebookCast?.id === c.id}
                className={`${styles.castPill} ${selectedNotebookCast?.id === c.id ? styles.castPillOn : ""}`}
                onClick={() => {
                  if (selectedNotebookCast?.id === c.id) return;
                  if (!canLeaveNotebook()) return;
                  setNotebookCastId(c.id);
                }}
              >
                <span className={styles.pillAvatar}>{avatarGlyph(c.name)}</span>
                <span className={styles.pillName}>{c.name}</span>
              </button>
            ))}
          </div>
          {selectedNotebookCast && notebookAdapter && (
            <div className={styles.notebookWrap}>
              <MemoryPanel
                key={`${selectedNotebookCast.id}:${notebookResetKey}`}
                agentId={selectedNotebookCast.id}
                adapter={notebookAdapter}
                onDirtyChange={setNotebookDirty}
              />
            </div>
          )}
        </>
      )}
    </>
  );
}
