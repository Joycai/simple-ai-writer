import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ListChecks, Minus, Plus, RefreshCw, SkipForward, Trash2, X } from "lucide-react";
import { useImeGuard } from "../../../lib/ime";
import {
  clampAutoTurnLimit,
  MAX_AUTO_TURNS,
  MAX_DIRECTOR_BEATS,
  type DirectorBeat,
  type DirectorBeatKind,
  type StoryCastMember,
  type StoryDirectorPlan,
} from "../../../lib/roleplay/story/model";
import { Select } from "../../common/Select";
import styles from "./StoryDirectorPlanCard.module.css";

function kindBadgeLabel(kind: DirectorBeatKind, t: ReturnType<typeof useTranslation>["t"]): string {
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

export function StoryDirectorPlanCard({
  plan,
  cast,
  busy = false,
  onUpdatePlan,
  onReplan,
  onApprove,
  onCancel,
}: {
  plan: StoryDirectorPlan;
  cast: readonly StoryCastMember[];
  busy?: boolean;
  onUpdatePlan: (updater: (cur: StoryDirectorPlan) => StoryDirectorPlan) => Promise<void>;
  onReplan: (revisionFeedback: string) => Promise<void>;
  onApprove: (opts?: { singleStep?: boolean }) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const [feedback, setFeedback] = useState("");
  const [newBeatKind, setNewBeatKind] = useState<DirectorBeatKind>("narration");

  const castNameById = new Map(cast.map((c) => [c.id, c.name] as const));
  const activeCount = plan.beats.filter((b) => b.status !== "skipped").length;

  const updateBeat = (idx: number, patch: Partial<DirectorBeat>) => {
    void onUpdatePlan((cur) => ({
      ...cur,
      beats: cur.beats.map((b, i) => (i === idx ? { ...b, ...patch } : b)),
    }));
  };

  const moveBeat = (idx: number, dir: -1 | 1) => {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= plan.beats.length) return;
    void onUpdatePlan((cur) => {
      const next = [...cur.beats];
      const [item] = next.splice(idx, 1);
      next.splice(nextIdx, 0, item);
      return { ...cur, beats: next };
    });
  };

  const deleteBeat = (idx: number) => {
    void onUpdatePlan((cur) => ({
      ...cur,
      beats: cur.beats.filter((_, i) => i !== idx),
    }));
  };

  const addBeat = () => {
    if (plan.beats.length >= MAX_DIRECTOR_BEATS) return;
    const label = kindBadgeLabel(newBeatKind, t);
    const created: DirectorBeat = {
      id: `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: newBeatKind,
      title: label,
      detail: "",
      status: "pending",
      ...(newBeatKind === "interact" ? { maxTurns: 2 } : {}),
    };
    void onUpdatePlan((cur) => ({
      ...cur,
      beats: [...cur.beats, created],
    }));
  };

  const formatCastChips = (ids?: readonly string[]) =>
    (ids ?? []).map((id) => castNameById.get(id)).filter((name): name is string => Boolean(name));

  return (
    <section className={styles.card} aria-label={t("roleplay.story.director.planCardTitle", { defaultValue: "推进方案审批" })}>
      <header className={styles.header}>
        <ListChecks size={13} className={styles.headerIcon} />
        <span className={styles.headerTitle}>
          {t("roleplay.story.director.planCardTitle", { defaultValue: "推进方案" })}
        </span>
        <span className={styles.headerTag}>
          {t("roleplay.story.director.planDraftTag", { defaultValue: "待确认" })}
        </span>
        <span className={styles.headerCount}>
          {t("roleplay.story.director.beatCount", {
            n: activeCount,
            defaultValue: `${activeCount} 步`,
          })}
        </span>
      </header>

      <div className={styles.body}>
        <label className={styles.approachBlock}>
          <span className={styles.approachLabel}>
            {t("roleplay.story.director.approachLabel", { defaultValue: "导演总体思路" })}
          </span>
          <textarea
            className={styles.approachInput}
            rows={2}
            value={plan.approach}
            disabled={busy}
            onChange={(e) => {
              const value = e.target.value;
              void onUpdatePlan((cur) => ({ ...cur, approach: value }));
            }}
          />
        </label>

        <ol className={styles.beats}>
          {plan.beats.map((beat, idx) => {
            const isSkipped = beat.status === "skipped";
            const targets = formatCastChips(beat.targetCastIds);
            const enters = formatCastChips(beat.enterCastIds);
            const leaves = formatCastChips(beat.leaveCastIds);

            return (
              <li key={beat.id} className={`${styles.beat} ${isSkipped ? styles.beatSkipped : ""}`}>
                <div className={styles.beatTop}>
                  <span className={styles.beatIndex}>{idx + 1}.</span>
                  <span className={`${styles.kindBadge} ${styles[`kind_${beat.kind}`] ?? ""}`}>
                    {kindBadgeLabel(beat.kind, t)}
                  </span>
                  <input
                    type="text"
                    className={styles.beatTitleInput}
                    value={beat.title}
                    disabled={busy}
                    aria-label={t("roleplay.story.director.beatTitleLabel", { defaultValue: "步骤标题" })}
                    onChange={(e) => updateBeat(idx, { title: e.target.value })}
                  />
                  <div className={styles.beatOps}>
                    <button
                      type="button"
                      className={styles.opBtn}
                      disabled={busy || idx === 0}
                      onClick={() => moveBeat(idx, -1)}
                      aria-label={t("roleplay.story.director.moveUp", { defaultValue: "上移" })}
                      title={t("roleplay.story.director.moveUp", { defaultValue: "上移" })}
                    >
                      <ArrowUp size={11} />
                    </button>
                    <button
                      type="button"
                      className={styles.opBtn}
                      disabled={busy || idx === plan.beats.length - 1}
                      onClick={() => moveBeat(idx, 1)}
                      aria-label={t("roleplay.story.director.moveDown", { defaultValue: "下移" })}
                      title={t("roleplay.story.director.moveDown", { defaultValue: "下移" })}
                    >
                      <ArrowDown size={11} />
                    </button>
                    <button
                      type="button"
                      className={`${styles.opBtn} ${isSkipped ? styles.opBtnOn : ""}`}
                      disabled={busy}
                      aria-pressed={isSkipped}
                      onClick={() => updateBeat(idx, { status: isSkipped ? "pending" : "skipped" })}
                      aria-label={t("roleplay.story.director.toggleSkip", { defaultValue: "跳过/启用此步" })}
                      title={t("roleplay.story.director.toggleSkip", { defaultValue: "跳过/启用此步" })}
                    >
                      <SkipForward size={11} />
                    </button>
                    <button
                      type="button"
                      className={styles.opBtn}
                      disabled={busy || plan.beats.length <= 1}
                      onClick={() => deleteBeat(idx)}
                      aria-label={t("roleplay.story.director.deleteBeat", { defaultValue: "删除步骤" })}
                      title={t("roleplay.story.director.deleteBeat", { defaultValue: "删除步骤" })}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>

                <textarea
                  className={styles.beatDetailInput}
                  rows={2}
                  value={beat.detail}
                  disabled={busy}
                  placeholder={
                    beat.kind === "interact"
                      ? t("roleplay.story.director.beatDetailInteractPlaceholder", {
                          defaultValue: "导演与作者视角的戏眼说明（不会直接发给角色）…",
                        })
                      : t("roleplay.story.director.beatDetailPlaceholder", {
                          defaultValue: "这一步的描写重点或调度说明…",
                        })
                  }
                  onChange={(e) => updateBeat(idx, { detail: e.target.value })}
                />

                {beat.kind === "interact" && (
                  <label className={styles.cueBlock}>
                    <span className={styles.cueLabel}>
                      {t("roleplay.story.director.beatCueLabel", {
                        defaultValue: "给角色的调度提示（无剧透，留空不注入）",
                      })}
                    </span>
                    <textarea
                      className={styles.beatCueInput}
                      rows={2}
                      value={beat.directorCue ?? ""}
                      disabled={busy}
                      placeholder={t("roleplay.story.director.beatCuePlaceholder", {
                        defaultValue: "发给在场 AI 角色的戏外焦点引导（切勿泄露他人秘密）…",
                      })}
                      onChange={(e) =>
                        updateBeat(idx, { directorCue: e.target.value ? e.target.value : undefined })
                      }
                    />
                  </label>
                )}

                {(beat.kind === "interact" || targets.length > 0 || enters.length > 0 || leaves.length > 0) && (
                  <div className={styles.beatMeta}>
                    {beat.kind === "interact" && (
                      <div className={styles.turnStepper}>
                        <span className={styles.metaLabel}>
                          {t("roleplay.story.director.maxTurnsLabel", { defaultValue: "互动上限" })}
                        </span>
                        <button
                          type="button"
                          className={styles.stepBtn}
                          disabled={busy || (beat.maxTurns ?? 2) <= 1}
                          onClick={() =>
                            updateBeat(idx, { maxTurns: clampAutoTurnLimit((beat.maxTurns ?? 2) - 1) })
                          }
                          aria-label={t("roleplay.story.composer.decreaseLimit", { defaultValue: "减少上限" })}
                        >
                          <Minus size={10} />
                        </button>
                        <span className={styles.stepVal}>{beat.maxTurns ?? 2}</span>
                        <button
                          type="button"
                          className={styles.stepBtn}
                          disabled={busy || (beat.maxTurns ?? 2) >= MAX_AUTO_TURNS}
                          onClick={() =>
                            updateBeat(idx, { maxTurns: clampAutoTurnLimit((beat.maxTurns ?? 2) + 1) })
                          }
                          aria-label={t("roleplay.story.composer.increaseLimit", { defaultValue: "增加上限" })}
                        >
                          <Plus size={10} />
                        </button>
                      </div>
                    )}
                    {targets.length > 0 && (
                      <span className={styles.metaChip}>
                        {t("roleplay.story.director.targetCastChip", {
                          names: targets.join("、"),
                          defaultValue: `焦点：${targets.join("、")}`,
                        })}
                      </span>
                    )}
                    {enters.length > 0 && (
                      <span className={styles.metaChip}>
                        {t("roleplay.story.director.enterCastChip", {
                          names: enters.join("、"),
                          defaultValue: `入场：${enters.join("、")}`,
                        })}
                      </span>
                    )}
                    {leaves.length > 0 && (
                      <span className={styles.metaChip}>
                        {t("roleplay.story.director.leaveCastChip", {
                          names: leaves.join("、"),
                          defaultValue: `离场：${leaves.join("、")}`,
                        })}
                      </span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>

        {plan.beats.length < MAX_DIRECTOR_BEATS && (
          <div className={styles.addRow}>
            <Select
              value={newBeatKind}
              onChange={(v) => setNewBeatKind(v as DirectorBeatKind)}
              disabled={busy}
              className={styles.addSelect}
              ariaLabel={t("roleplay.story.director.newBeatKind", { defaultValue: "新增步骤类型" })}
              options={[
                { value: "narration", label: kindBadgeLabel("narration", t) },
                { value: "cast-change", label: kindBadgeLabel("cast-change", t) },
                { value: "interact", label: kindBadgeLabel("interact", t) },
                { value: "transition", label: kindBadgeLabel("transition", t) },
              ]}
            />
            <button type="button" className={styles.addBtn} disabled={busy} onClick={addBeat}>
              <Plus size={11} />
              {t("roleplay.story.director.addBeat", { defaultValue: "添加步骤" })}
            </button>
          </div>
        )}
      </div>

      <footer className={styles.footer}>
        <div className={styles.replanRow}>
          <input
            type="text"
            className={styles.replanInput}
            value={feedback}
            disabled={busy}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder={t("roleplay.story.director.replanPlaceholder", {
              defaultValue: "可选修改意见（如：先铺垫环境再让沈砚进门）…",
            })}
            {...ime.imeProps}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !ime.isComposing(e) && !busy && feedback.trim()) {
                e.preventDefault();
                const note = feedback.trim();
                setFeedback("");
                void onReplan(note);
              }
            }}
          />
          <button
            type="button"
            className={styles.replanBtn}
            disabled={busy || !feedback.trim()}
            onClick={() => {
              const note = feedback.trim();
              if (!note) return;
              setFeedback("");
              void onReplan(note);
            }}
          >
            <RefreshCw size={11} />
            {t("roleplay.story.director.replanWithNote", { defaultValue: "按意见重规划" })}
          </button>
        </div>

        <div className={styles.actionsRow}>
          <button type="button" className={styles.cancelBtn} disabled={busy} onClick={() => void onCancel()}>
            <X size={11} />
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={styles.stepExecBtn}
            disabled={busy || activeCount === 0}
            onClick={() => void onApprove({ singleStep: true })}
          >
            {t("roleplay.story.director.stepApprove", { defaultValue: "单步执行" })}
          </button>
          <button
            type="button"
            className={styles.approveBtn}
            disabled={busy || activeCount === 0}
            onClick={() => void onApprove()}
          >
            {t("roleplay.story.director.approveRun", { defaultValue: "批准并执行" })}
          </button>
        </div>
      </footer>
    </section>
  );
}
