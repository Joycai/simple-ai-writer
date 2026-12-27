import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, CheckSquare, Sparkles, X } from "lucide-react";
import type { StoryCastMember, StoryScene, TransitionSuggestion } from "../../../lib/roleplay/story/model";
import styles from "./StoryTransitionCard.module.css";

export function StoryTransitionCard({
  suggestion,
  cast,
  sceneStatus,
  busy = false,
  onSettleAndTransition,
  onTransitionDirect,
  onDismiss,
}: {
  suggestion: TransitionSuggestion;
  cast: readonly StoryCastMember[];
  sceneStatus: StoryScene["status"];
  busy?: boolean;
  onSettleAndTransition: (edited: TransitionSuggestion) => void;
  onTransitionDirect: (edited: TransitionSuggestion) => Promise<void>;
  onDismiss: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(suggestion.nextSceneTitle);
  const [premise, setPremise] = useState(suggestion.nextScenePremise);
  const [castIds, setCastIds] = useState<string[]>(suggestion.suggestedCastIds);

  const suggestionCastKey = suggestion.suggestedCastIds.join(",");
  useEffect(() => {
    setTitle(suggestion.nextSceneTitle);
    setPremise(suggestion.nextScenePremise);
    setCastIds(suggestion.suggestedCastIds);
  }, [suggestion.nextSceneTitle, suggestion.nextScenePremise, suggestionCastKey, suggestion.suggestSettleCurrent]);

  const toggleCast = (id: string) => {
    setCastIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const validCastSet = new Set(cast.map((m) => m.id));
  const edited: TransitionSuggestion = {
    nextSceneTitle: title.trim() || suggestion.nextSceneTitle,
    nextScenePremise: premise.trim(),
    suggestedCastIds: castIds.filter((id) => validCastSet.has(id)),
    suggestSettleCurrent: suggestion.suggestSettleCurrent,
  };

  return (
    <section className={styles.card} aria-label={t("roleplay.story.director.transitionCardTitle", { defaultValue: "转场入下场建议" })}>
      <header className={styles.head}>
        <Sparkles size={13} className={styles.icon} />
        <span className={styles.title}>
          {t("roleplay.story.director.transitionCardTitle", { defaultValue: "转场进入下一场" })}
        </span>
        <button
          type="button"
          className={styles.closeBtn}
          disabled={busy}
          onClick={() => void onDismiss()}
          aria-label={t("common.close")}
        >
          <X size={12} />
        </button>
      </header>

      <div className={styles.body}>
        <label className={styles.field}>
          <span className={styles.label}>
            {t("roleplay.story.director.nextSceneTitle", { defaultValue: "下一场标题" })}
          </span>
          <input
            type="text"
            className={styles.input}
            value={title}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className={styles.field}>
          <span className={styles.label}>
            {t("roleplay.story.director.nextScenePremise", { defaultValue: "承接前文的新场前提" })}
          </span>
          <textarea
            className={styles.textarea}
            rows={3}
            value={premise}
            disabled={busy}
            onChange={(e) => setPremise(e.target.value)}
          />
        </label>

        {cast.length > 0 && (
          <div className={styles.field}>
            <span className={styles.label}>
              {t("roleplay.story.director.nextSceneCast", { defaultValue: "默认入场角色" })}
            </span>
            <div className={styles.chips}>
              {cast.map((m) => {
                const selected = castIds.includes(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={busy}
                    aria-pressed={selected}
                    className={`${styles.chip} ${selected ? styles.chipOn : ""}`}
                    onClick={() => toggleCast(m.id)}
                  >
                    {m.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <footer className={styles.foot}>
        {sceneStatus !== "settled" && (
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={busy}
            onClick={() => onSettleAndTransition(edited)}
          >
            <CheckSquare size={12} />
            {t("roleplay.story.director.settleAndEnterNext", { defaultValue: "结算本场并进入下场" })}
          </button>
        )}
        <button
          type="button"
          className={sceneStatus === "settled" ? styles.primaryBtn : styles.secondaryBtn}
          disabled={busy}
          onClick={() => void onTransitionDirect(edited)}
        >
          <ArrowRight size={12} />
          {t("roleplay.story.director.createEnterNext", { defaultValue: "直接创建并进入下场" })}
        </button>
        <button
          type="button"
          className={styles.ghostBtn}
          disabled={busy}
          onClick={() => void onDismiss()}
        >
          {t("roleplay.story.director.keepNarrationOnly", { defaultValue: "仅保留描写" })}
        </button>
      </footer>
    </section>
  );
}
