import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Feather, RotateCcw, Send, Square } from "lucide-react";
import { useImeGuard } from "../../../lib/ime";
import type { SceneTurn } from "../../../lib/roleplay/model";
import { useAgentStore } from "../../../stores/agentStore";
import { ModelSelector } from "../../ai/ModelSelector";
import { ApprovalCard } from "../../ai/ApprovalCard";
import { RoundLimitCard } from "../../ai/RoundLimitCard";
import { TruncationCard } from "../../ai/TruncationCard";
import { ScriptText } from "../ScriptText";
import styles from "./StoryNarratorPane.module.css";

export function StoryNarratorPane({
  storyId,
  turns,
  running,
  streaming,
  error,
  modelId,
  onSelectModel,
  onSend,
  onStop,
  onClear,
}: {
  storyId: string;
  turns: readonly SceneTurn[];
  running: boolean;
  streaming: string;
  error: string | null;
  modelId: string | null;
  onSelectModel: (id: string | null) => void;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const [text, setText] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [turns.length, running, streaming, error]);

  const surface = `story-narrator:${storyId}`;
  const pending = useAgentStore((s) => s.pending);
  const pendingRoundLimits = useAgentStore((s) => s.pendingRoundLimits);
  const pendingTruncations = useAgentStore((s) => s.pendingTruncations);

  const approvals = useMemo(
    () => pending.filter((p) => p.surface === surface),
    [pending, surface],
  );
  const roundLimits = useMemo(
    () => pendingRoundLimits.filter((p) => p.surface === surface),
    [pendingRoundLimits, surface],
  );
  const truncations = useMemo(
    () => pendingTruncations.filter((p) => p.surface === surface),
    [pendingTruncations, surface],
  );

  const sendingRef = useRef(false);
  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || running || sendingRef.current) return;
    sendingRef.current = true;
    const prev = text;
    setText("");
    try {
      const ok = await onSend(trimmed);
      if (!ok) setText(prev);
    } catch {
      setText(prev);
    } finally {
      sendingRef.current = false;
    }
  };

  return (
    <div className={styles.pane}>
      <header className={styles.top}>
        <div className={styles.titleRow}>
          <Feather size={13} className={styles.icon} />
          <span className={styles.title}>
            {t("roleplay.story.narrator.title", { defaultValue: "故事旁白" })}
          </span>
        </div>
        <div className={styles.topRight}>
          <ModelSelector
            compactPill
            disabled={running}
            value={modelId ?? ""}
            onChange={(v) => onSelectModel(v)}
            onFollowGlobal={() => onSelectModel(null)}
          />
          {turns.length > 0 && !running && (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => {
                if (window.confirm(t("roleplay.story.narrator.confirmClear", { defaultValue: "确定清空当前故事旁白记录？" }))) {
                  onClear();
                }
              }}
              aria-label={t("roleplay.story.narrator.clear", { defaultValue: "清空对话" })}
              title={t("roleplay.story.narrator.clear", { defaultValue: "清空对话" })}
            >
              <RotateCcw size={12} />
            </button>
          )}
        </div>
      </header>

      <div
        className={styles.scroll}
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
        }}
      >
        {turns.length === 0 && !running && (
          <div className={styles.empty}>
            <p className={styles.emptyTitle}>
              {t("roleplay.story.narrator.emptyTitle", { defaultValue: "站到故事之外，将各场整理成文。" })}
            </p>
            <p className={styles.emptyHint}>
              {t("roleplay.story.narrator.emptyHint", {
                defaultValue: "故事旁白可按时间线查阅全部非作废场景的场记，以及各角色以为的主观记忆，并通过审批卡写入项目正文。",
              })}
            </p>
          </div>
        )}

        {turns.map((turn) => (
          <article
            key={turn.index}
            className={`${styles.turn} ${turn.speaker === "author" ? styles.turnAuthor : styles.turnNarrator}`}
          >
            <div className={styles.turnSpeaker}>
              {turn.speaker === "author"
                ? t("roleplay.persona.none")
                : t("roleplay.story.narrator.title", { defaultValue: "故事旁白" })}
            </div>
            <div className={styles.turnBody}>
              <ScriptText text={turn.text} />
            </div>
          </article>
        ))}

        {running && (
          <article className={`${styles.turn} ${styles.turnNarrator}`}>
            <div className={styles.turnSpeaker}>
              {t("roleplay.story.narrator.title", { defaultValue: "故事旁白" })}
            </div>
            <div className={styles.turnBody}>
              {streaming ? <ScriptText text={streaming} caret /> : <span className={styles.pulse}>…</span>}
            </div>
          </article>
        )}

        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}
      </div>

      {(approvals.length > 0 || roundLimits.length > 0 || truncations.length > 0) && (
        <div className={styles.approvals}>
          {approvals.map((p) => <ApprovalCard key={p.proposal.id} item={p} />)}
          {roundLimits.map((p) => <RoundLimitCard key={p.id} item={p} />)}
          {truncations.map((p) => <TruncationCard key={p.id} item={p} />)}
        </div>
      )}

      <footer className={styles.composer}>
        <textarea
          className={styles.textarea}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label={t("roleplay.story.narrator.title", { defaultValue: "故事旁白" })}
          placeholder={t("roleplay.story.narrator.placeholder", {
            defaultValue: "让旁白对照时间线场记梳理冲突、对比角色记忆，或起草正文…",
          })}
          {...ime.imeProps}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !ime.isComposing(e)) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <div className={styles.actions}>
          {running && (
            <button type="button" className={styles.stopBtn} onClick={onStop}>
              <Square size={11} />
              {t("roleplay.composer.stop")}
            </button>
          )}
          <button
            type="button"
            className={styles.sendBtn}
            disabled={!text.trim() || running}
            onClick={() => void handleSend()}
          >
            <Send size={12} />
            {t("roleplay.composer.send")}
          </button>
        </div>
      </footer>
    </div>
  );
}
