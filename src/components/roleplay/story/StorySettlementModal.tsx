import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles, X } from "lucide-react";
import type { ActorSettlementDraft, StorySettlementPreview } from "../../../lib/roleplay/story/settlement";
import { ModalShell } from "../../common/ModalShell";
import styles from "./StorySettlementModal.module.css";

export function StorySettlementModal({
  sceneTitle,
  onGeneratePreview,
  onCommit,
  onClose,
}: {
  sceneTitle: string;
  onGeneratePreview: (brief?: string) => Promise<StorySettlementPreview | null>;
  onCommit: (drafts: ActorSettlementDraft[], summaryText: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const keySep = i18n.language.startsWith("zh") ? "、" : ", ";
  const [brief, setBrief] = useState("");
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<StorySettlementPreview | null>(null);
  const [drafts, setDrafts] = useState<ActorSettlementDraft[]>([]);
  const [keysTextByActor, setKeysTextByActor] = useState<Record<string, string>>({});
  const [summaryText, setSummaryText] = useState("");
  const busy = loading || committing;
  const hasIncompleteDraft = Boolean(
    preview && drafts.some((d) => !d.skipped && (!d.title.trim() || !d.body.trim())),
  );

  const requestClose = () => {
    if (busy) return;
    if (preview && !window.confirm(t("common.unsavedConfirm"))) return;
    onClose();
  };

  const handleGenerate = async () => {
    if (busy) return;
    setLoading(true);
    setError(null);
    try {
      const out = await onGeneratePreview(brief.trim() || undefined);
      if (out) {
        setPreview(out);
        setDrafts(out.drafts);
        const keyMap: Record<string, string> = {};
        for (const d of out.drafts) keyMap[d.castId] = d.keys.join(keySep);
        setKeysTextByActor(keyMap);
        setSummaryText(out.summaryDraft);
      } else {
        setError(t("roleplay.story.settlement.previewFailed", {
          defaultValue: "无法生成结算预览，请检查场景与模型配置。",
        }));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const updateDraft = (castId: string, patch: Partial<ActorSettlementDraft>) => {
    setDrafts((cur) => cur.map((d) => (d.castId === castId ? { ...d, ...patch } : d)));
  };

  const handleCommit = async () => {
    if (!preview || busy || hasIncompleteDraft) return;
    setCommitting(true);
    setError(null);
    try {
      const finalDrafts = drafts.map((d) => {
        const raw = keysTextByActor[d.castId];
        if (raw === undefined) return d;
        const keys = raw.split(/[,，、]+/).map((k) => k.trim()).filter(Boolean);
        return { ...d, keys };
      });
      await onCommit(finalDrafts, summaryText);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCommitting(false);
    }
  };

  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={onClose}
      isDirty={Boolean(preview)}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      focusScopeLabel={t("roleplay.story.settlement.title", { defaultValue: "结算本场" })}
    >
      <div className={styles.panel}>
        <header className={styles.head}>
          <div className={styles.headText}>
            <h3 className={styles.title}>
              {t("roleplay.story.settlement.heading", {
                title: sceneTitle,
                defaultValue: `结算场景 · ${sceneTitle}`,
              })}
            </h3>
            <p className={styles.sub}>
              {t("roleplay.story.settlement.subtitle", {
                defaultValue: "为本场发言过的角色各自生成第一人称记忆沉降进私有记忆区，并写入场景总结。",
              })}
            </p>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={busy}
            onClick={requestClose}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>

        <div className={styles.body}>
          <div className={styles.briefRow}>
            <input
              type="text"
              className={styles.briefInput}
              value={brief}
              disabled={busy}
              onChange={(e) => setBrief(e.target.value)}
              aria-label={t("roleplay.story.settlement.briefPlaceholder", {
                defaultValue: "可选侧重（如：重点记住谁拿走了钥匙、有哪些约定未了）…",
              })}
              placeholder={t("roleplay.story.settlement.briefPlaceholder", {
                defaultValue: "可选侧重（如：重点记住谁拿走了钥匙、有哪些约定未了）…",
              })}
            />
            <button
              type="button"
              className={styles.genBtn}
              disabled={busy}
              onClick={() => void handleGenerate()}
            >
              <Sparkles size={13} />
              {loading
                ? t("roleplay.story.settlement.generating", { defaultValue: "生成中…" })
                : preview
                  ? t("roleplay.story.settlement.regenerate", { defaultValue: "重新生成" })
                  : t("roleplay.story.settlement.generate", { defaultValue: "生成各角色前情" })}
            </button>
          </div>

          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}

          {preview && (
            <>
              <div className={styles.drafts}>
                {drafts.map((d) => (
                  <section key={d.castId} className={styles.actorCard}>
                    <header className={styles.actorHead}>
                      <span className={styles.actorName}>{d.actorName}</span>
                      <span className={styles.actorMeta}>
                        {d.spokenTurns === 0
                          ? t("roleplay.story.settlement.zeroTurns", { defaultValue: "本场 0 发言 · 自动跳过" })
                          : t("roleplay.story.settlement.turnAndSink", {
                              turns: d.spokenTurns,
                              sink: d.sinkableCount,
                              defaultValue: `${d.spokenTurns} 轮台词 · 将沉降 ${d.sinkableCount} 条旧记录`,
                            })}
                      </span>
                      {d.spokenTurns > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          aria-pressed={d.skipped}
                          className={`${styles.skipToggle} ${d.skipped ? styles.skipToggleOn : ""}`}
                          onClick={() =>
                            updateDraft(d.castId, {
                              skipped: !d.skipped,
                              skipReason: !d.skipped ? "author" : null,
                            })
                          }
                        >
                          {d.skipped
                            ? t("roleplay.story.settlement.skippedLabel", { defaultValue: "已跳过（点击恢复）" })
                            : t("roleplay.story.settlement.skipActor", { defaultValue: "跳过此角色" })}
                        </button>
                      )}
                    </header>

                    {!d.skipped && (
                      <div className={styles.actorFields}>
                        <input
                          type="text"
                          className={styles.fieldInput}
                          value={d.title}
                          disabled={busy}
                          onChange={(e) => updateDraft(d.castId, { title: e.target.value })}
                          aria-label={`${d.actorName} · ${t("roleplay.story.settlement.recapTitle", { defaultValue: "记忆标题" })}`}
                          placeholder={t("roleplay.story.settlement.recapTitle", { defaultValue: "记忆标题" })}
                        />
                        <textarea
                          className={styles.fieldTextarea}
                          rows={3}
                          value={d.body}
                          disabled={busy}
                          onChange={(e) => updateDraft(d.castId, { body: e.target.value })}
                          aria-label={`${d.actorName} · ${t("roleplay.story.settlement.recapBody", { defaultValue: "第一人称主观记忆内容…" })}`}
                          placeholder={t("roleplay.story.settlement.recapBody", { defaultValue: "第一人称主观记忆内容…" })}
                        />
                        <input
                          type="text"
                          className={styles.fieldInput}
                          value={keysTextByActor[d.castId] ?? d.keys.join(keySep)}
                          disabled={busy}
                          onChange={(e) =>
                            setKeysTextByActor((cur) => ({ ...cur, [d.castId]: e.target.value }))
                          }
                          aria-label={`${d.actorName} · ${t("roleplay.story.settlement.recapKeys", {
                            defaultValue: "回忆关键字（用逗号或顿号分隔，用于后续触发）",
                          })}`}
                          placeholder={t("roleplay.story.settlement.recapKeys", {
                            defaultValue: "回忆关键字（用逗号或顿号分隔，用于后续触发）",
                          })}
                        />
                      </div>
                    )}
                  </section>
                ))}
              </div>

              <label className={styles.summaryBlock}>
                <span className={styles.summaryLabel}>
                  {t("roleplay.story.settlement.summaryLabel", { defaultValue: "场景归档摘要（summary.md）" })}
                </span>
                <textarea
                  className={styles.fieldTextarea}
                  rows={4}
                  value={summaryText}
                  disabled={busy}
                  onChange={(e) => setSummaryText(e.target.value)}
                />
              </label>
            </>
          )}
        </div>

        <footer className={styles.foot}>
          {hasIncompleteDraft && (
            <span className={styles.incompleteHint}>
              {t("roleplay.story.settlement.incompleteDraft", {
                defaultValue: "请填写所有未跳过角色的记忆标题与内容。",
              })}
            </span>
          )}
          <button
            type="button"
            className={styles.cancelBtn}
            disabled={busy}
            onClick={requestClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={styles.commitBtn}
            disabled={!preview || busy || hasIncompleteDraft}
            onClick={() => void handleCommit()}
          >
            {committing
              ? t("roleplay.story.settlement.committing", { defaultValue: "落盘中…" })
              : t("roleplay.story.settlement.commit", { defaultValue: "确认结算并沉降" })}
          </button>
        </footer>
      </div>
    </ModalShell>
  );
}
