import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, Minus, Play, Plus, Send, Square, Undo2 } from "lucide-react";
import { useImeGuard } from "../../../lib/ime";
import {
  clampAutoTurnLimit,
  MAX_AUTO_TURNS,
  type DirectorPlanStatus,
  type PlayerStance,
  type SceneInteractionConfig,
  type StoryCastMember,
  type StoryScene,
  type TurnVisibility,
} from "../../../lib/roleplay/story/model";
import type { OrchestratorPauseReason } from "../../../lib/roleplay/story/orchestrator";
import { Select } from "../../common/Select";
import styles from "./StoryComposer.module.css";

export function StoryComposer({
  sceneStatus,
  cast,
  presentCastIds,
  stance,
  interaction,
  running,
  directorRunning = false,
  directorPlanStatus = null,
  blockedBeatTitle = null,
  burstCompleted,
  pauseReason,
  awaitingTargetName,
  onChangeStance,
  onUpdateInteraction,
  onContinueBurst,
  onResumeDirectorPlan,
  onSend,
  onStop,
  disabled = false,
  extraFooter,
}: {
  sceneStatus?: StoryScene["status"];
  cast: readonly StoryCastMember[];
  presentCastIds: readonly string[];
  stance: PlayerStance;
  interaction: SceneInteractionConfig;
  running: boolean;
  directorRunning?: boolean;
  directorPlanStatus?: DirectorPlanStatus | null;
  blockedBeatTitle?: string | null;
  burstCompleted: number;
  pauseReason: OrchestratorPauseReason;
  awaitingTargetName: string | null;
  onChangeStance: (next: PlayerStance) => void;
  onUpdateInteraction: (patch: Partial<SceneInteractionConfig>) => Promise<void>;
  onContinueBurst: () => Promise<void>;
  onResumeDirectorPlan?: () => Promise<void>;
  onSend: (text: string, opts: { visibility: TurnVisibility; targetActorIds?: string[] }) => Promise<void>;
  onStop: () => void;
  disabled?: boolean;
  extraFooter?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const [text, setText] = useState("");
  const [targetId, setTargetId] = useState("");
  const [privateActorId, setPrivateActorId] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const isDiscarded = sceneStatus === "discarded" || Boolean(disabled);
  const anyRunning = running || Boolean(directorRunning);

  const presentCast = useMemo(
    () => cast.filter((m) => presentCastIds.includes(m.id)),
    [cast, presentCastIds],
  );
  const presentAi = useMemo(
    () => presentCast.filter((m) => m.control === "agent"),
    [presentCast],
  );
  const playerRoles = useMemo(
    () => presentCast.filter((m) => m.control === "player"),
    [presentCast],
  );

  const takeoverMember = stance.mode === "takeover"
    ? presentCast.find((m) => m.id === stance.castId) ?? null
    : null;

  const placeholder = stance.mode === "director"
    ? t("roleplay.story.composer.directorPlaceholder", {
      defaultValue: "下达场面描写或剧情指令（可 @ 指定先由哪位角色回应）…",
    })
    : stance.mode === "takeover" && takeoverMember
      ? t("roleplay.story.composer.takeoverPlaceholder", {
        name: takeoverMember.name,
        defaultValue: `代「${takeoverMember.name}」说出下一句台词或动作…`,
      })
      : t("roleplay.composer.placeholder");

  const selectableTargets = useMemo(
    () => (stance.mode === "takeover" ? presentAi.filter((m) => m.id !== stance.castId) : presentAi),
    [presentAi, stance],
  );
  const effectivePrivateActorId =
    stance.mode === "director" && presentAi.some((m) => m.id === privateActorId) ? privateActorId : "";
  useEffect(() => {
    if (privateActorId && (stance.mode !== "director" || !presentAi.some((m) => m.id === privateActorId))) {
      setPrivateActorId("");
    }
  }, [privateActorId, stance.mode, presentAi]);
  useEffect(() => {
    if (targetId && !selectableTargets.some((m) => m.id === targetId)) {
      setTargetId("");
    }
  }, [targetId, selectableTargets]);
  const effectiveTargetId = effectivePrivateActorId
    ? effectivePrivateActorId
    : (selectableTargets.some((m) => m.id === targetId) ? targetId : "");

  const runAsyncControl = (fn: () => Promise<void>) => {
    setSendError(null);
    void fn().catch((e) => setSendError(e instanceof Error ? e.message : String(e)));
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending || isDiscarded) return;
    setSending(true);
    setSendError(null);
    const prevText = text;
    try {
      const visibility: TurnVisibility =
        stance.mode === "director" && effectivePrivateActorId ? { only: [effectivePrivateActorId] } : "public";
      const explicitTarget = effectivePrivateActorId ? effectivePrivateActorId : effectiveTargetId;
      setText("");
      await onSend(trimmed, {
        visibility,
        ...(explicitTarget ? { targetActorIds: [explicitTarget] } : {}),
      });
    } catch (e) {
      setText(prevText);
      setSendError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={styles.composer}>
      {takeoverMember && (
        <div className={styles.takeoverBar}>
          <span>
            {t("roleplay.story.composer.takeoverBanner", {
              name: takeoverMember.name,
              defaultValue: `正在代演：${takeoverMember.name}（此期间 AI 暂停接管，切换姿态零缓存损耗）`,
            })}
          </span>
          <button
            type="button"
            disabled={isDiscarded || sending}
            className={styles.handbackBtn}
            onClick={() => onChangeStance({ mode: "director", targetCastId: null })}
          >
            <Undo2 size={11} />
            {t("roleplay.story.composer.handback", { defaultValue: "交回 AI" })}
          </button>
        </div>
      )}

      <div className={styles.stanceRow}>
        <button
          type="button"
          disabled={isDiscarded}
          aria-pressed={stance.mode === "director"}
          className={`${styles.stanceBtn} ${stance.mode === "director" ? styles.stanceBtnOn : ""}`}
          onClick={() => onChangeStance({ mode: "director", targetCastId: null })}
        >
          {t("roleplay.persona.none")}
        </button>
        {playerRoles.map((pc) => (
          <button
            key={pc.id}
            type="button"
            disabled={isDiscarded}
            aria-pressed={stance.mode === "player-role" && stance.playerCastId === pc.id}
            className={`${styles.stanceBtn} ${stance.mode === "player-role" && stance.playerCastId === pc.id ? styles.stanceBtnOn : ""}`}
            onClick={() => onChangeStance({ mode: "player-role", playerCastId: pc.id })}
          >
            {t("roleplay.story.composer.playAs", { name: pc.name, defaultValue: `我扮演：${pc.name}` })}
          </button>
        ))}
        {presentAi.map((ai) => (
          <button
            key={ai.id}
            type="button"
            disabled={isDiscarded}
            aria-pressed={stance.mode === "takeover" && stance.castId === ai.id}
            className={`${styles.stanceBtn} ${stance.mode === "takeover" && stance.castId === ai.id ? styles.stanceBtnOn : ""}`}
            onClick={() => onChangeStance({ mode: "takeover", castId: ai.id })}
          >
            {t("roleplay.story.composer.takeoverRole", { name: ai.name, defaultValue: `接管：${ai.name}` })}
          </button>
        ))}
      </div>

      <div className={styles.inputBox}>
        <textarea
          className={styles.textarea}
          rows={2}
          value={text}
          disabled={isDiscarded}
          aria-label={placeholder}
          onChange={(e) => setText(e.target.value)}
          placeholder={placeholder}
          {...ime.imeProps}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !ime.isComposing(e)) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
      </div>

      {sendError && (
        <div className={styles.statusBanner} role="alert">
          <span>{sendError}</span>
        </div>
      )}

      {pauseReason === "awaiting-player" && !anyRunning && awaitingTargetName && (
        <div className={styles.statusBanner}>
          <span>
            {blockedBeatTitle
              ? t("roleplay.story.composer.awaitingPlayerBeat", {
                  name: awaitingTargetName,
                  beat: blockedBeatTitle,
                  defaultValue: `推进步骤「${blockedBeatTitle}」等待你回应：${awaitingTargetName}`,
                })
              : t("roleplay.story.composer.awaitingPlayer", {
                  name: awaitingTargetName,
                  defaultValue: `等待你回应：${awaitingTargetName}`,
                })}
          </span>
        </div>
      )}

      {!isDiscarded && directorPlanStatus === "paused" && !anyRunning && pauseReason !== "awaiting-player" && onResumeDirectorPlan && (
        <div className={styles.statusBanner}>
          <span>
            {t("roleplay.story.composer.directorPausedBanner", {
              defaultValue: "导演推进进度已暂停，可随时点击继续执行下一步。",
            })}
          </span>
          <button
            type="button"
            disabled={isDiscarded || sending}
            className={styles.handbackBtn}
            onClick={() => runAsyncControl(onResumeDirectorPlan)}
          >
            <Play size={11} />
            {t("roleplay.story.director.resumePlan", { defaultValue: "继续推进" })}
          </button>
        </div>
      )}

      {pauseReason === "limit" && !anyRunning && (
        <div className={styles.statusBanner}>
          <span>
            {t("roleplay.story.composer.limitReached", {
              done: burstCompleted,
              limit: interaction.autoTurnLimit,
              defaultValue: `本波互动已达上限（${burstCompleted}/${interaction.autoTurnLimit} 轮）`,
            })}
          </span>
          <button
            type="button"
            disabled={isDiscarded || sending}
            className={styles.handbackBtn}
            onClick={() => runAsyncControl(onContinueBurst)}
          >
            <Play size={11} />
            {t("roleplay.story.composer.continueBurst", { defaultValue: "继续" })}
          </button>
        </div>
      )}

      <div className={styles.footer}>
        <div className={styles.controlsLeft}>
          <Select
            value={effectiveTargetId}
            onChange={setTargetId}
            disabled={isDiscarded || Boolean(effectivePrivateActorId)}
            className={styles.compactSelect}
            ariaLabel={t("roleplay.story.composer.targetActor", { defaultValue: "指定回应角色" })}
            options={[
              { value: "", label: t("roleplay.story.composer.targetAuto", { defaultValue: "@ 点名对象（默认）" }) },
              ...selectableTargets.map((m) => ({ value: m.id, label: `@ ${m.name}` })),
            ]}
          />
          {stance.mode === "director" && presentAi.length > 0 && (
            <div className={styles.privateWrap}>
              <Eye size={12} />
              <Select
                value={effectivePrivateActorId}
                onChange={setPrivateActorId}
                disabled={isDiscarded}
                className={styles.compactSelect}
                ariaLabel={t("roleplay.story.composer.visibilityLabel", { defaultValue: "可见范围" })}
                options={[
                  { value: "", label: t("roleplay.story.composer.visiblePublic", { defaultValue: "全员可见" }) },
                  ...presentAi.map((m) => ({
                    value: m.id,
                    label: t("roleplay.story.composer.visibleOnly", { name: m.name, defaultValue: `仅 ${m.name} 可见` }),
                  })),
                ]}
              />
            </div>
          )}

          <div className={styles.liveControls}>
            <button
              type="button"
              role="switch"
              aria-checked={interaction.autoInteract}
              disabled={isDiscarded}
              className={`${styles.autoToggle} ${interaction.autoInteract ? styles.autoToggleOn : ""}`}
              onClick={() => runAsyncControl(() => onUpdateInteraction({ autoInteract: !interaction.autoInteract }))}
              title={t("roleplay.story.composer.autoInteractHint", {
                defaultValue: "角色间自主接力开关（互动中可随时调整）",
              })}
            >
              {t("roleplay.story.composer.autoInteract", { defaultValue: "自主互动" })}
            </button>
            <div className={styles.stepper} role="group" aria-label={t("roleplay.story.composer.autoLimitLabel", { defaultValue: "互动轮数上限" })}>
              <button
                type="button"
                className={styles.stepBtn}
                disabled={isDiscarded || interaction.autoTurnLimit <= 1}
                onClick={() =>
                  runAsyncControl(() =>
                    onUpdateInteraction({
                      autoTurnLimit: clampAutoTurnLimit(interaction.autoTurnLimit - 1),
                    }),
                  )
                }
                aria-label={t("roleplay.story.composer.decreaseLimit", { defaultValue: "减少上限" })}
              >
                <Minus size={10} />
              </button>
              <span className={styles.stepValue}>
                {running
                  ? `${burstCompleted}/${interaction.autoTurnLimit}`
                  : `${interaction.autoTurnLimit}`}
              </span>
              <button
                type="button"
                className={styles.stepBtn}
                disabled={isDiscarded || interaction.autoTurnLimit >= MAX_AUTO_TURNS}
                onClick={() =>
                  runAsyncControl(() =>
                    onUpdateInteraction({
                      autoTurnLimit: clampAutoTurnLimit(interaction.autoTurnLimit + 1),
                    }),
                  )
                }
                aria-label={t("roleplay.story.composer.increaseLimit", { defaultValue: "增加上限" })}
              >
                <Plus size={10} />
              </button>
            </div>
          </div>

          {extraFooter}
        </div>

        <div className={styles.actionsRight}>
          {anyRunning && (
            <button type="button" className={styles.stopBtn} onClick={onStop}>
              <Square size={11} />
              {t("roleplay.composer.stop")}
            </button>
          )}
          <button
            type="button"
            className={styles.sendBtn}
            disabled={isDiscarded || !text.trim() || sending}
            onClick={() => void handleSend()}
          >
            <Send size={12} />
            {t("roleplay.composer.send")}
          </button>
        </div>
      </div>
    </div>
  );
}
