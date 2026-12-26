import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Play, FastForward, UserPlus, UserMinus, MessageSquarePlus, CheckSquare, Trash2 } from "lucide-react";
import { avatarGlyph } from "../../../lib/roleplay/model";
import {
  type SceneInteractionConfig,
  type StoryCastMember,
  type StoryScene,
} from "../../../lib/roleplay/story/model";
import { Select } from "../../common/Select";
import styles from "./StoryDirectorPane.module.css";

export function StoryDirectorPane({
  scene,
  cast,
  presentCastIds,
  runningActorId,
  burstCompleted,
  onUpdateSceneMeta,
  onUpdateInteraction,
  onStepAutoInteract,
  onToggleCast,
  onChimeIn,
  onPullAndSpeak,
  onOpenSettlement,
  onDiscardScene,
  busy,
}: {
  scene: StoryScene;
  cast: readonly StoryCastMember[];
  presentCastIds: readonly string[];
  runningActorId: string | null;
  burstCompleted: number;
  onUpdateSceneMeta: (patch: { premise?: string; goal?: string }) => Promise<void>;
  onUpdateInteraction: (patch: Partial<SceneInteractionConfig>) => Promise<void>;
  onStepAutoInteract: (requestedLimit?: number) => Promise<void>;
  onToggleCast: (castId: string) => Promise<void>;
  onChimeIn: (castId: string, directorNote?: string) => Promise<void>;
  onPullAndSpeak: (castId: string, directorNote?: string) => Promise<void>;
  onOpenSettlement?: () => void;
  onDiscardScene?: () => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const [premise, setPremise] = useState(scene.premise);
  const [goal, setGoal] = useState(scene.goal);
  const [cueByActor, setCueByActor] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setPremise(scene.premise);
  }, [scene.premise]);

  useEffect(() => {
    setGoal(scene.goal);
  }, [scene.goal]);

  const runOp = (p: Promise<unknown>) => {
    setError(null);
    void p.catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };

  const aiCast = useMemo(() => cast.filter((c) => c.control === "agent"), [cast]);
  const presentAi = useMemo(
    () => aiCast.filter((c) => presentCastIds.includes(c.id)),
    [aiCast, presentCastIds],
  );
  const offstageAi = useMemo(
    () => aiCast.filter((c) => !presentCastIds.includes(c.id)),
    [aiCast, presentCastIds],
  );

  const dirtyMeta = premise !== scene.premise || goal !== scene.goal;
  const isDiscarded = scene.status === "discarded";
  const locked = isDiscarded || Boolean(busy);
  const isRunning = Boolean(runningActorId) || Boolean(busy);

  return (
    <div className={styles.pane}>
      {error && (
        <div className={styles.errorBox} role="alert">
          {error}
        </div>
      )}
      <section className={styles.section}>
        <header className={styles.sectionHead}>
          <span className={styles.sectionTitle}>
            {t("roleplay.story.director.sceneMeta", { defaultValue: "场景背景与目标" })}
          </span>
          {dirtyMeta && !locked && (
            <button
              type="button"
              className={styles.saveBtn}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runOp(onUpdateSceneMeta({ premise, goal }))}
            >
              {t("common.save")}
            </button>
          )}
        </header>
        <label className={styles.fieldLabel}>
          <span>{t("roleplay.story.director.premiseLabel", { defaultValue: "本场前提" })}</span>
          <textarea
            className={styles.textarea}
            rows={2}
            value={premise}
            disabled={locked}
            onChange={(e) => setPremise(e.target.value)}
            onBlur={() => {
              if (!locked && premise !== scene.premise) runOp(onUpdateSceneMeta({ premise }));
            }}
            placeholder={t("roleplay.story.director.premisePlaceholder", {
              defaultValue: "地点、时间、氛围或开场状况…",
            })}
          />
        </label>
        <label className={styles.fieldLabel}>
          <span>{t("roleplay.story.director.goalLabel", { defaultValue: "推进意图（可选）" })}</span>
          <input
            type="text"
            className={styles.input}
            value={goal}
            disabled={locked}
            onChange={(e) => setGoal(e.target.value)}
            onBlur={() => {
              if (!locked && goal !== scene.goal) runOp(onUpdateSceneMeta({ goal }));
            }}
            placeholder={t("roleplay.story.director.goalPlaceholder", {
              defaultValue: "这场戏想推进到什么节点？",
            })}
          />
        </label>
      </section>

      <section className={styles.section}>
        <header className={styles.sectionHead}>
          <span className={styles.sectionTitle}>
            {t("roleplay.story.director.pacing", { defaultValue: "自主推进与兜底路由" })}
          </span>
          {runningActorId && (
            <span className={styles.liveBadge}>
              {t("roleplay.story.director.liveBurst", {
                done: burstCompleted,
                limit: scene.interaction.autoTurnLimit,
                defaultValue: `${burstCompleted}/${scene.interaction.autoTurnLimit} 轮`,
              })}
            </span>
          )}
        </header>

        <div className={styles.row}>
          <span className={styles.rowLabel}>
            {t("roleplay.story.director.fallbackMode", { defaultValue: "无人被点名时" })}
          </span>
          <Select
            value={scene.interaction.fallbackMode}
            disabled={locked}
            onChange={(v) =>
              runOp(onUpdateInteraction({ fallbackMode: v as SceneInteractionConfig["fallbackMode"] }))
            }
            className={styles.select}
            ariaLabel={t("roleplay.story.director.fallbackMode", { defaultValue: "无人被点名时" })}
            options={[
              {
                value: "pause",
                label: t("roleplay.story.director.fallbackPause", { defaultValue: "交回导演（默认暂停）" }),
              },
              {
                value: "heuristic",
                label: t("roleplay.story.director.fallbackHeuristic", { defaultValue: "按台词与轮次自动轮换" }),
              },
              {
                value: "director",
                label: t("roleplay.story.director.fallbackDirector", { defaultValue: "小模型裁决下一位" }),
              },
            ]}
          />
        </div>

        <div className={styles.actionRow}>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={locked || presentAi.length === 0}
            onClick={() => runOp(onStepAutoInteract(1))}
          >
            <Play size={12} />
            {t("roleplay.story.director.stepOne", { defaultValue: "推进 1 轮" })}
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={locked || presentAi.length === 0}
            onClick={() => runOp(onStepAutoInteract())}
          >
            <FastForward size={12} />
            {t("roleplay.story.director.stepN", {
              n: scene.interaction.autoTurnLimit,
              defaultValue: `推进 ${scene.interaction.autoTurnLimit} 轮`,
            })}
          </button>
        </div>
      </section>

      <section className={styles.section}>
        <header className={styles.sectionHead}>
          <span className={styles.sectionTitle}>
            {t("roleplay.story.director.presentCast", { defaultValue: "在场 AI 角色" })}
          </span>
        </header>
        {presentAi.length === 0 ? (
          <p className={styles.hint}>
            {t("roleplay.story.director.noPresentAi", { defaultValue: "本场还没有拉入 AI 角色。" })}
          </p>
        ) : (
          <div className={styles.castList}>
            {presentAi.map((member) => {
              const note = cueByActor[member.id] ?? "";
              return (
                <div key={member.id} className={styles.castCard}>
                  <div className={styles.castCardTop}>
                    <span className={styles.avatar}>{avatarGlyph(member.name)}</span>
                    <span className={styles.castName}>{member.name}</span>
                    {runningActorId === member.id && (
                      <span className={styles.speakingTag}>
                        {t("roleplay.roster.generating")}
                      </span>
                    )}
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={locked}
                      onClick={() => runOp(onToggleCast(member.id))}
                      title={t("roleplay.story.director.leaveScene", { defaultValue: "离场" })}
                    >
                      <UserMinus size={11} />
                      {t("roleplay.story.director.leaveScene", { defaultValue: "离场" })}
                    </button>
                  </div>
                  <div className={styles.cueRow}>
                    <input
                      type="text"
                      className={styles.cueInput}
                      value={note}
                      disabled={locked}
                      onChange={(e) =>
                        setCueByActor((cur) => ({ ...cur, [member.id]: e.target.value }))
                      }
                      aria-label={t("roleplay.story.director.cuePlaceholder", {
                        defaultValue: "可选短动机，如：突然打断并追问钥匙…",
                      })}
                      placeholder={t("roleplay.story.director.cuePlaceholder", {
                        defaultValue: "可选短动机，如：突然打断并追问钥匙…",
                      })}
                    />
                    <button
                      type="button"
                      className={styles.chimeBtn}
                      disabled={locked}
                      onClick={() => {
                        const trimmed = note.trim();
                        setCueByActor((cur) => ({ ...cur, [member.id]: "" }));
                        runOp(onChimeIn(member.id, trimmed || undefined));
                      }}
                    >
                      <MessageSquarePlus size={11} />
                      {t("roleplay.story.director.chimeIn", { defaultValue: "要求插话" })}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {offstageAi.length > 0 && (
        <section className={styles.section}>
          <header className={styles.sectionHead}>
            <span className={styles.sectionTitle}>
              {t("roleplay.story.director.offstageCast", { defaultValue: "场外待命角色" })}
            </span>
          </header>
          <div className={styles.castList}>
            {offstageAi.map((member) => {
              const note = cueByActor[member.id] ?? "";
              return (
                <div key={member.id} className={styles.castCard}>
                  <div className={styles.castCardTop}>
                    <span className={styles.avatar}>{avatarGlyph(member.name)}</span>
                    <span className={styles.castName}>{member.name}</span>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={locked}
                      onClick={() => runOp(onToggleCast(member.id))}
                    >
                      <UserPlus size={11} />
                      {t("roleplay.story.director.pullIn", { defaultValue: "拉入本场" })}
                    </button>
                  </div>
                  <div className={styles.cueRow}>
                    <input
                      type="text"
                      className={styles.cueInput}
                      value={note}
                      disabled={locked}
                      onChange={(e) =>
                        setCueByActor((cur) => ({ ...cur, [member.id]: e.target.value }))
                      }
                      aria-label={t("roleplay.story.director.entranceCuePlaceholder", {
                        defaultValue: "入场原因或第一句动机（可选）…",
                      })}
                      placeholder={t("roleplay.story.director.entranceCuePlaceholder", {
                        defaultValue: "入场原因或第一句动机（可选）…",
                      })}
                    />
                    <button
                      type="button"
                      className={styles.chimeBtn}
                      disabled={locked}
                      onClick={() => {
                        const trimmed = note.trim();
                        setCueByActor((cur) => ({ ...cur, [member.id]: "" }));
                        runOp(onPullAndSpeak(member.id, trimmed || undefined));
                      }}
                    >
                      <UserPlus size={11} />
                      {t("roleplay.story.director.pullAndSpeak", { defaultValue: "拉入并回应" })}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {!isDiscarded && scene.status !== "settled" && (onOpenSettlement || onDiscardScene) && (
        <section className={styles.section}>
          <header className={styles.sectionHead}>
            <span className={styles.sectionTitle}>
              {t("roleplay.story.director.lifecycle", { defaultValue: "场景收束与管理" })}
            </span>
          </header>
          <div className={styles.actionRow}>
            {onOpenSettlement && (
              <button
                type="button"
                className={styles.settleBtn}
                disabled={isRunning}
                onClick={onOpenSettlement}
              >
                <CheckSquare size={12} />
                {t("roleplay.story.director.settleScene", { defaultValue: "结算本场" })}
              </button>
            )}
            {onDiscardScene && (
              <button
                type="button"
                className={styles.discardBtn}
                disabled={isRunning}
                onClick={onDiscardScene}
              >
                <Trash2 size={12} />
                {t("roleplay.story.director.discardScene", { defaultValue: "作废本场" })}
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
