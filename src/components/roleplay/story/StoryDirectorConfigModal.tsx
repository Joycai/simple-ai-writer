import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Clapperboard, X } from "lucide-react";
import { ModalShell } from "../../common/ModalShell";
import styles from "./StoryDirectorConfigModal.module.css";

export function StoryDirectorConfigModal({
  initialInstruction,
  onSave,
  onClose,
}: {
  initialInstruction: string;
  onSave: (instruction: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [instruction, setInstruction] = useState(initialInstruction);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const dirty = instruction !== initialInstruction;

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave(instruction.trim());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (dirty && !window.confirm(t("common.unsavedConfirm"))) return;
    onClose();
  };

  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={onClose}
      isDirty={dirty}
      closeOnBackdrop={!saving}
      closeOnEscape={!saving}
      focusScopeLabel={t("roleplay.story.director.configTitle", { defaultValue: "导演风格与调度指令" })}
    >
      <section className={styles.panel}>
        <header className={styles.head}>
          <Clapperboard size={16} />
          <div className={styles.headText}>
            <h2 className={styles.title}>
              {t("roleplay.story.director.configTitle", { defaultValue: "导演风格与调度指令" })}
            </h2>
            <p className={styles.sub}>
              {t("roleplay.story.director.configSub", {
                defaultValue: "设置内置导演在规划推进、撰写场面描写与衔接转场时的叙事基调与节奏偏好（对演员隐藏）。",
              })}
            </p>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={requestClose}
            disabled={saving}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>

        <div className={styles.body} inert={saving || undefined}>
          <label className={styles.field} htmlFor="story-director-instruction">
            <span className={styles.label}>
              {t("roleplay.story.director.instructionLabel", { defaultValue: "叙事基调与调度规则" })}
            </span>
            <textarea
              id="story-director-instruction"
              className={styles.textarea}
              rows={5}
              value={instruction}
              disabled={saving}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder={t("roleplay.story.director.instructionPlaceholder", {
                defaultValue: "例如：偏冷峻悬疑的第三人称描写，多用环境光影过渡，角色交锋保持克制留白，不替任何角色直接做决定…",
              })}
            />
          </label>
          {error && <p className={styles.error} role="alert">{error}</p>}
        </div>

        <footer className={styles.foot}>
          <button type="button" className={styles.ghostBtn} onClick={requestClose} disabled={saving}>
            {t("common.cancel")}
          </button>
          <button type="button" className={styles.primaryBtn} onClick={() => void submit()} disabled={saving}>
            {t("common.save")}
          </button>
        </footer>
      </section>
    </ModalShell>
  );
}
