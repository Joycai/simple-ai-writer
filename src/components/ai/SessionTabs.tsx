/**
 * 会话清单 — vertical session list inside wide mode's 248px left rail,
 * preserving every multi-session state (live label, ChatMark, 2-step close
 * confirm on busy tabs, and concurrency slots).
 */
import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import {
  chatQueuePosition, chatStateOf, chatWaitingSince, isChatBusy, useAgentStore,
} from "../../stores/agentStore";
import { MAX_CONCURRENT_RUNS } from "../../lib/agent/scheduler";
import { elapsedClock, liveLabel, roundsOf } from "../../lib/agent/chatLabel";
import type { ChatState } from "../../lib/agent/chatState";
import { ChatMark } from "./ChatMark";
import styles from "./SessionTabs.module.css";

export function SessionTabs({ onOverflow, flash }: {
  /** Open history menu when the author wants saved/pinned sessions. */
  onOverflow: () => void;
  /** Bumped when 新会话 landed on a session that already existed — flashes it once. */
  flash: { key: string; seq: number } | null;
}) {
  const { t } = useTranslation();
  const chatOrder = useAgentStore((s) => s.chatOrder);
  const activeKey = useAgentStore((s) => s.activeChatKey);
  const runningCount = useAgentStore((s) => s.runningChats.length);
  const queuedCount = useAgentStore((s) => s.chatQueue.length);

  return (
    <div className={styles.rail}>
      <div className={styles.railHead}>
        <span className={styles.railLabel}>
          {t("ai.chat.wideSessions", { defaultValue: "当前会话清单" })}
        </span>
        <button
          type="button"
          className={styles.historyBtn}
          onClick={onOverflow}
          title={t("ai.chat.history", { defaultValue: "历史会话" })}
        >
          {t("ai.chat.history", { defaultValue: "历史会话" })}
        </button>
      </div>

      <div className={styles.list} role="tablist" aria-orientation="vertical">
        {chatOrder.map((key) => (
          <SessionTab
            key={key}
            chatKey={key}
            active={key === activeKey}
            flashSeq={flash?.key === key ? flash.seq : 0}
          />
        ))}
      </div>

      <div className={styles.readout} aria-label={t("ai.chat.concurrency", { defaultValue: "并发" })}>
        <span>{t("ai.chat.concurrency", { defaultValue: "并发" })}</span>
        <span className={styles.slots}>
          {Array.from({ length: MAX_CONCURRENT_RUNS }, (_, i) => (
            <span key={i} className={i < runningCount ? styles.slotOn : styles.slotOff} />
          ))}
        </span>
        <span className={styles.readoutValue}>{runningCount} / {MAX_CONCURRENT_RUNS}</span>
        {queuedCount > 0 && (
          <>
            <span className={styles.readoutDot}>·</span>
            <span>
              {t("ai.chat.queuedCountLabel", { defaultValue: "排队" })}{" "}
              <span className={styles.readoutValue}>{queuedCount}</span>
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function SessionTab({ chatKey, active, flashSeq }: {
  chatKey: string;
  active: boolean;
  flashSeq: number;
}) {
  const { t } = useTranslation();
  const labelKind = useAgentStore((s) => {
    const c = s.chats[chatKey];
    return c ? liveLabel(c).kind : "none";
  });
  const labelText = useAgentStore((s) => {
    const c = s.chats[chatKey];
    return c ? liveLabel(c).text : "";
  });
  const state = useAgentStore((s) => chatStateOf(s, chatKey));
  const busy = useAgentStore((s) => isChatBusy(s, chatKey));
  const queuePos = useAgentStore((s) => chatQueuePosition(s, chatKey));
  const rounds = useAgentStore((s) => {
    const c = s.chats[chatKey];
    const last = c ? [...c.turns].reverse().find((tn) => tn.role === "assistant") : null;
    return last ? roundsOf(last.log) : 0;
  });
  const waitingSince = useAgentStore((s) => chatWaitingSince(s, chatKey));
  const activateChat = useAgentStore((s) => s.activateChat);
  const closeChat = useAgentStore((s) => s.closeChat);
  const stopChat = useAgentStore((s) => s.stopChat);

  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setAsking(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [asking]);
  useEffect(() => { if (!busy) setAsking(false); }, [busy]);

  const now = useNow(state === "waiting" ? 1000 : 0);
  const title = describe(t, state, {
    rounds, queuePos, waiting: waitingSince ? elapsedClock(waitingSince, now) : null, active,
  });

  const flashRef = useRef(0);
  const flashing = flashSeq > 0 && flashSeq !== flashRef.current;
  useEffect(() => { if (flashSeq) flashRef.current = flashSeq; }, [flashSeq]);

  const onClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) { setAsking(true); return; }
    void closeChat(chatKey);
  };

  if (asking) {
    return (
      <div className={`${styles.item} ${styles.itemAsking}`} role="presentation">
        <div className={styles.askRow}>
          <ChatMark state={state} />
          <span className={styles.askText}>
            {t("ai.chat.closeRunningAsk", { defaultValue: "还在生成。停止并关闭？" })}
          </span>
        </div>
        <div className={styles.askBtns}>
          <button
            type="button"
            className={styles.askConfirm}
            onClick={() => { stopChat(chatKey); void closeChat(chatKey); }}
          >
            {t("ai.chat.stopAndClose", { defaultValue: "停止并关闭" })}
          </button>
          <button type="button" className={styles.askKeep} onClick={() => setAsking(false)}>
            {t("ai.chat.keepTab", { defaultValue: "留着" })}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`${styles.item} ${active ? styles.itemActive : ""} ${flashing ? styles.itemFlash : ""}`}
      key={flashSeq}
      role="tab"
      aria-selected={active}
      title={title}
      onClick={() => activateChat(chatKey)}
      onAuxClick={(e) => { if (e.button === 1) onClose(e); }}
    >
      <ChatMark state={active && (state === "unread" || state === "error") ? null : state} />
      <span className={`${styles.label} ${styles[`label_${labelKind}`]}`}>
        {labelKind === "preview" && <span className={styles.quote}>“</span>}
        {labelKind === "none"
          ? t("ai.chat.untitledTab", { defaultValue: "未命名" })
          : labelText}
      </span>
      <button
        type="button"
        className={styles.close}
        onClick={onClose}
        aria-label={t("ai.chat.closeTab", { defaultValue: "关闭标签 · 不删除" })}
        title={busy
          ? t("ai.chat.closeTabBusy", { defaultValue: "关闭会先停止" })
          : t("ai.chat.closeTab", { defaultValue: "关闭标签 · 不删除" })}
      >
        <X size={11} strokeWidth={2} />
      </button>
    </div>
  );
}

function describe(
  t: TFunction,
  state: ChatState | null,
  x: { rounds: number; queuePos: number; waiting: string | null; active: boolean },
): string {
  switch (state) {
    case "running":
      return t("ai.chat.tabRunning", { n: x.rounds, defaultValue: `正在生成 · 第 ${x.rounds} 轮 · 关闭会先停止` });
    case "queued":
      return t("ai.chat.tabQueued", { n: x.queuePos, defaultValue: `排队 · 前面还有 ${x.queuePos} 段 · 并发已满` });
    case "waiting":
      return t("ai.chat.tabWaiting", { t: x.waiting ?? "", defaultValue: `等你批准 · 停了 ${x.waiting ?? ""}` });
    case "unread":
      return t("ai.chat.tabUnread", { defaultValue: "跑完了，有新回复" });
    case "error":
      return t("ai.chat.tabError", { defaultValue: "出错了" });
    default:
      return x.active ? t("ai.chat.tabCurrent", { defaultValue: "当前" }) : "";
  }
}

/** A ticking clock, only while something on screen counts. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!intervalMs) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}