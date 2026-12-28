import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  SkipForward,
  StepForward,
  Trash2,
} from "lucide-react";
import type { DirectorBeatKind, StoryDirectorPlan } from "../../../lib/roleplay/story/model";
import styles from "./StoryDirectorProgressList.module.css";

function kindLabel(kind: DirectorBeatKind, t: ReturnType<typeof useTranslation>["t"]): string {
  switch (kind) {
    case "narration":
      return t("roleplay.story.director.beatKindNarration", { defaultValue: "场面描写" });
    case "cast-change":
      return t("roleplay.story.director.beatKindCast", { defaultValue: "角色调度" });
    case "interact":
      return t("roleplay.story.director.beatKindInteract", { defaultValue: "角色互动" });
    case "transition":
      return t("roleplay.story.director.beatKindTransition", { defaultValue: "转场衔接" });
  }
}

export function StoryDirectorProgressList({
  plan,
  busy = false,
  onPause,
  onResume,
  onSkipCurrent,
  onReplan,
  onClear,
  onJumpTurn,
}: {
  plan: StoryDirectorPlan;
  busy?: boolean;
  onPause: () => Promise<void>;
  onResume: (opts?: { singleStep?: boolean }) => Promise<void>;
  onSkipCurrent: () => Promise<void>;
  onReplan: () => Promise<void>;
  onClear: () => Promise<void>;
  onJumpTurn?: (turnIndex: number) => void;
}) {
  const { t } = useTranslation();
  const [showApproach, setShowApproach] = useState(false);

  const countable = plan.beats.filter((b) => b.status !== "skipped");
  const doneCount = countable.filter((b) => b.status === "done").length;
  const totalCount = countable.length;

  const statusText =
    plan.status === "running"
      ? t("roleplay.story.director.statusRunning", { defaultValue: "推进中" })
      : plan.status === "paused"
        ? t("roleplay.story.director.statusPaused", { defaultValue: "已暂停" })
        : t("roleplay.story.director.statusCompleted", { defaultValue: "已完成" });

  const hasNextActionable = plan.beats.some(
    (b) => b.status === "pending" || b.status === "blocked-player" || b.status === "active",
  );

  return (
    <section className={styles.ledger} aria-label={t("roleplay.story.director.progressTitle", { defaultValue: "推进进度表" })}>
      <header className={styles.head}>
        <span className={styles.title}>
          {t("roleplay.story.director.progressTitle", { defaultValue: "推进进度表" })}
        </span>
        <span className={styles.count}>
          {doneCount}/{totalCount}
        </span>
        <span className={`${styles.statusPill} ${styles[`status_${plan.status}`] ?? ""}`}>
          {statusText}
        </span>
      </header>

      {plan.approach.trim() && (
        <div className={styles.approachWrap}>
          <button
            type="button"
            className={styles.approachToggle}
            aria-expanded={showApproach}
            onClick={() => setShowApproach((v) => !v)}
          >
            {showApproach ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>{t("roleplay.story.director.approachLabel", { defaultValue: "导演总体思路" })}</span>
          </button>
          {showApproach && <p className={styles.approachText}>{plan.approach}</p>}
        </div>
      )}

      <ol className={styles.list}>
        {plan.beats.map((beat) => {
          const isRunning = beat.status === "active";
          const isDone = beat.status === "done";
          const isSkipped = beat.status === "skipped";
          const isBlocked = beat.status === "blocked-player";

          return (
            <li
              key={beat.id}
              className={[
                styles.item,
                isRunning ? styles.itemActive : "",
                isDone ? styles.itemDone : "",
                isSkipped ? styles.itemSkipped : "",
                isBlocked ? styles.itemBlocked : "",
              ].filter(Boolean).join(" ")}
            >
              <span className={styles.iconCol}>
                {isDone && <CheckCircle2 size={13} className={styles.iconDone} />}
                {isRunning && <Loader2 size={13} className={styles.iconActive} />}
                {isBlocked && <AlertCircle size={13} className={styles.iconBlocked} />}
                {isSkipped && <SkipForward size={13} className={styles.iconSkipped} />}
                {beat.status === "pending" && <Circle size={12} className={styles.iconPending} />}
              </span>
              <div className={styles.itemBody}>
                <div className={styles.itemHead}>
                  <span className={styles.kindTag}>{kindLabel(beat.kind, t)}</span>
                  <span className={styles.itemTitle}>{beat.title}</span>
                  {beat.kind === "interact" && (
                    <span className={styles.turnCounter}>
                      {beat.turnsExecuted ?? 0}/{beat.maxTurns ?? 2}
                    </span>
                  )}
                </div>
                {beat.detail && <p className={styles.itemDetail}>{beat.detail}</p>}
                {beat.kind === "interact" && beat.directorCue?.trim() && (
                  <p className={styles.itemCue}>
                    {t("roleplay.story.director.progressCue", {
                      cue: beat.directorCue.trim(),
                      defaultValue: `角色提示：${beat.directorCue.trim()}`,
                    })}
                  </p>
                )}
                {isBlocked && (
                  <span className={styles.blockedHint}>
                    {t("roleplay.story.director.blockedPlayerHint", {
                      defaultValue: "等待玩家发言后点「继续推进」",
                    })}
                  </span>
                )}
                {beat.producedTurnIndices && beat.producedTurnIndices.length > 0 && (
                  <div className={styles.receipts}>
                    {beat.producedTurnIndices.map((idx) => (
                      <button
                        key={idx}
                        type="button"
                        className={styles.receiptBtn}
                        onClick={() => onJumpTurn?.(idx)}
                      >
                        #{idx}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <footer className={styles.controls}>
        {plan.status === "running" && (
          <button type="button" className={styles.ctrlBtn} onClick={() => void onPause()}>
            <Pause size={11} />
            {t("roleplay.story.director.pausePlan", { defaultValue: "暂停" })}
          </button>
        )}

        {plan.status === "paused" && (
          <>
            <button
              type="button"
              className={`${styles.ctrlBtn} ${styles.ctrlPrimary}`}
              disabled={busy || !hasNextActionable}
              onClick={() => void onResume()}
            >
              <Play size={11} />
              {t("roleplay.story.director.resumePlan", { defaultValue: "继续推进" })}
            </button>
            <button
              type="button"
              className={styles.ctrlBtn}
              disabled={busy || !hasNextActionable}
              onClick={() => void onResume({ singleStep: true })}
            >
              <StepForward size={11} />
              {t("roleplay.story.director.stepNextBeat", { defaultValue: "执行下一步" })}
            </button>
            <button
              type="button"
              className={styles.ctrlBtn}
              disabled={busy || !hasNextActionable}
              onClick={() => void onSkipCurrent()}
            >
              <SkipForward size={11} />
              {t("roleplay.story.director.skipBeat", { defaultValue: "跳过当前" })}
            </button>
          </>
        )}

        {plan.status !== "running" && (
          <>
            <button
              type="button"
              className={styles.ctrlBtn}
              disabled={busy}
              onClick={() => void onReplan()}
            >
              <RefreshCw size={11} />
              {plan.status === "completed"
                ? t("roleplay.story.director.planNext", { defaultValue: "规划下一段" })
                : t("roleplay.story.director.replan", { defaultValue: "重新规划" })}
            </button>
            <button
              type="button"
              className={styles.ctrlBtn}
              disabled={busy}
              onClick={() => void onClear()}
              title={t("roleplay.story.director.clearPlan", { defaultValue: "清空进度" })}
            >
              <Trash2 size={11} />
              {t("roleplay.story.director.clearPlan", { defaultValue: "清空" })}
            </button>
          </>
        )}
      </footer>
    </section>
  );
}
