import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2, ChevronRight, CircleDot, Clapperboard, GitBranch, Plus } from "lucide-react";
import { useImeGuard } from "../../../lib/ime";
import type { TimelineFile, TimelineNode } from "../../../lib/roleplay/story/model";
import { scenesForNode } from "../../../lib/roleplay/story/timeline";
import styles from "./StoryTimelineRail.module.css";

function InsertNodeInline({
  placeholder,
  disabled,
  onSubmit,
  onCancel,
}: {
  placeholder: string;
  disabled?: boolean;
  onSubmit: (label: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const [label, setLabel] = useState("");
  return (
    <div className={styles.inlineAdd}>
      <input
        className={styles.inlineInput}
        autoFocus
        disabled={disabled}
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        aria-label={placeholder}
        placeholder={placeholder}
        {...ime.imeProps}
        onKeyDown={(e) => {
          if (ime.isComposing(e)) return;
          if (e.key === "Enter" && label.trim() && !disabled) onSubmit(label.trim());
          else if (e.key === "Escape") onCancel();
        }}
      />
      <button
        type="button"
        className={styles.inlineOk}
        disabled={disabled || !label.trim()}
        onClick={() => onSubmit(label.trim())}
      >
        {t("roleplay.story.confirm", { defaultValue: "确定" })}
      </button>
      <button type="button" className={styles.inlineCancel} disabled={disabled} onClick={onCancel}>
        {t("common.cancel")}
      </button>
    </div>
  );
}

export function StoryTimelineRail({
  timeline,
  cursorNodeId,
  activeSceneId,
  disabled = false,
  canDirectorTransition = false,
  onSelectScene,
  onInsertNode,
  onCreateScene,
  onAdvanceCursor,
  onDirectorTransition,
}: {
  timeline: TimelineFile;
  cursorNodeId: string | null;
  activeSceneId: string | null;
  disabled?: boolean;
  canDirectorTransition?: boolean;
  onSelectScene: (sceneId: string) => void;
  onInsertNode: (index: number, label: string) => Promise<void>;
  onCreateScene: (nodeId: string, title: string) => Promise<boolean | void>;
  onAdvanceCursor: () => Promise<void>;
  onDirectorTransition?: () => void;
}) {
  const { t } = useTranslation();
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const [addingSceneNodeId, setAddingSceneNodeId] = useState<string | null>(null);
  const [advanceMenuOpen, setAdvanceMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isLocked = busy || disabled;

  useEffect(() => {
    setAdvanceMenuOpen(false);
  }, [activeSceneId, disabled]);

  const cursorIdx = cursorNodeId ? timeline.nodes.findIndex((n) => n.id === cursorNodeId) : -1;
  const canAdvance = timeline.nodes.length > 1 && cursorIdx >= 0 && cursorIdx < timeline.nodes.length - 1;
  const showAdvanceControl = canAdvance || (canDirectorTransition && Boolean(onDirectorTransition));

  const sceneStatusLabel = (status: string) => {
    if (status === "settled") return t("roleplay.story.scene.settled", { defaultValue: "已结算" });
    if (status === "discarded") return t("roleplay.story.scene.discarded", { defaultValue: "已作废" });
    if (status === "active") return t("roleplay.story.scene.active", { defaultValue: "演进中" });
    return t("roleplay.story.scene.draft", { defaultValue: "草稿" });
  };

  const runAction = async (fn: () => Promise<boolean | void>, onDone?: () => void) => {
    if (isLocked) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await fn();
      if (ok !== false) onDone?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.section} aria-label={t("roleplay.story.timeline.title", { defaultValue: "时间线" })}>
      <header className={styles.head}>
        <span className={styles.headTitle}>
          {t("roleplay.story.timeline.title", { defaultValue: "时间线" })}
        </span>
        <div className={styles.spacer} />
        {showAdvanceControl && (
          <button
            type="button"
            className={styles.advanceBtn}
            disabled={isLocked}
            aria-expanded={canDirectorTransition && onDirectorTransition ? advanceMenuOpen : undefined}
            onClick={() => {
              if (canDirectorTransition && onDirectorTransition) {
                setAdvanceMenuOpen((v) => !v);
              } else {
                void runAction(onAdvanceCursor);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && advanceMenuOpen) setAdvanceMenuOpen(false);
            }}
            title={t("roleplay.story.timeline.advanceHint", { defaultValue: "推进故事游标到下一节点或由导演衔接转场" })}
          >
            {t("roleplay.story.timeline.advance", { defaultValue: "推进" })}
            <ChevronRight size={11} />
          </button>
        )}
        <button
          type="button"
          className={styles.addBtn}
          disabled={isLocked}
          onClick={() => setInsertAt(timeline.nodes.length)}
          aria-label={t("roleplay.story.timeline.appendNode", { defaultValue: "追加时间线节点" })}
          title={t("roleplay.story.timeline.appendNode", { defaultValue: "追加时间线节点" })}
        >
          <Plus size={12} />
        </button>
      </header>

      {advanceMenuOpen && (
        <div
          className={styles.advanceMenu}
          role="menu"
          onKeyDown={(e) => {
            if (e.key === "Escape") setAdvanceMenuOpen(false);
          }}
        >
          {canDirectorTransition && onDirectorTransition && (
            <button
              type="button"
              role="menuitem"
              className={styles.advanceMenuItem}
              disabled={isLocked}
              onClick={() => {
                setAdvanceMenuOpen(false);
                onDirectorTransition();
              }}
            >
              <Clapperboard size={11} />
              <span>{t("roleplay.story.timeline.advanceDirector", { defaultValue: "由导演撰写转场衔接" })}</span>
            </button>
          )}
          {canAdvance && (
            <button
              type="button"
              role="menuitem"
              className={styles.advanceMenuItem}
              disabled={isLocked}
              onClick={() => {
                setAdvanceMenuOpen(false);
                void runAction(onAdvanceCursor);
              }}
            >
              <ChevronRight size={11} />
              <span>{t("roleplay.story.timeline.advanceDirect", { defaultValue: "直接切到下一节点" })}</span>
            </button>
          )}
        </div>
      )}

      <div className={styles.rail}>
        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}
        {insertAt === 0 && (
          <InsertNodeInline
            placeholder={t("roleplay.story.timeline.nodePlaceholder", { defaultValue: "节点标签，如：三日前 · 雾港" })}
            disabled={isLocked}
            onSubmit={(label) => {
              void runAction(() => onInsertNode(0, label), () => setInsertAt(null));
            }}
            onCancel={() => setInsertAt(null)}
          />
        )}
        {timeline.nodes.length > 0 && insertAt === null && (
          <button
            type="button"
            className={styles.insertGapBtn}
            disabled={isLocked}
            onClick={() => setInsertAt(0)}
          >
            <Plus size={10} />
            {t("roleplay.story.timeline.insertBefore", { defaultValue: "在最前插入节点" })}
          </button>
        )}

        {timeline.nodes.map((node: TimelineNode, idx: number) => {
          const isCursor = node.id === cursorNodeId;
          const nodeScenes = scenesForNode(timeline, node.id);
          return (
            <div key={node.id} className={styles.nodeBlock}>
              <div className={`${styles.nodeHead} ${isCursor ? styles.nodeCursor : ""}`}>
                <span className={styles.nodeOrder}>T{idx + 1}</span>
                {node.status === "settled"
                  ? <CheckCircle2 size={12} className={styles.nodeIconDone} />
                  : <CircleDot size={12} className={isCursor ? styles.nodeIconActive : styles.nodeIcon} />}
                <span className={styles.nodeLabel}>{node.label}</span>
                <button
                  type="button"
                  className={styles.addSceneBtn}
                  disabled={isLocked}
                  onClick={() => setAddingSceneNodeId(node.id)}
                  aria-label={t("roleplay.story.timeline.addParallelScene", { defaultValue: "在此节点添加场景" })}
                  title={t("roleplay.story.timeline.addParallelScene", { defaultValue: "在此节点添加场景" })}
                >
                  <Plus size={11} />
                </button>
              </div>

              <div className={styles.scenes}>
                {nodeScenes.map((scene) => {
                  const selected = scene.id === activeSceneId;
                  return (
                    <button
                      key={scene.id}
                      type="button"
                      disabled={isLocked}
                      aria-current={selected ? "true" : undefined}
                      className={`${styles.sceneRow} ${selected ? styles.sceneRowSelected : ""} ${scene.status === "discarded" ? styles.sceneRowDiscarded : ""}`}
                      onClick={() => onSelectScene(scene.id)}
                    >
                      {nodeScenes.length > 1 && <GitBranch size={11} className={styles.branchIcon} />}
                      <span className={styles.sceneTitle}>{scene.title}</span>
                      {scene.staleUpstream && (
                        <AlertTriangle
                          size={11}
                          className={styles.staleIcon}
                          aria-label={t("roleplay.story.scene.staleUpstream", { defaultValue: "上游前置已变更" })}
                        />
                      )}
                      <span className={styles.sceneStatus}>{sceneStatusLabel(scene.status)}</span>
                    </button>
                  );
                })}
                {addingSceneNodeId === node.id && (
                  <InsertNodeInline
                    placeholder={t("roleplay.story.timeline.scenePlaceholder", { defaultValue: "场景名称，如：码头暗巷" })}
                    disabled={isLocked}
                    onSubmit={(title) => {
                      void runAction(() => onCreateScene(node.id, title), () => setAddingSceneNodeId(null));
                    }}
                    onCancel={() => setAddingSceneNodeId(null)}
                  />
                )}
              </div>

              {insertAt === idx + 1 ? (
                <InsertNodeInline
                  placeholder={t("roleplay.story.timeline.nodePlaceholder", { defaultValue: "节点标签，如：三日前 · 雾港" })}
                  disabled={isLocked}
                  onSubmit={(label) => {
                    void runAction(() => onInsertNode(idx + 1, label), () => setInsertAt(null));
                  }}
                  onCancel={() => setInsertAt(null)}
                />
              ) : (
                <button
                  type="button"
                  className={styles.insertGapBtn}
                  disabled={isLocked}
                  onClick={() => setInsertAt(idx + 1)}
                >
                  <Plus size={10} />
                  {t("roleplay.story.timeline.insertHere", { defaultValue: "在此插入节点" })}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
