import { SessionPermissionsBand } from "./SessionPermissionsMenu";
import { ExternalAgentBand } from "./ExternalAgentBand";
import { ExternalPermissionCard } from "./ExternalPermissionCard";
import { isCliEnabled } from "../../lib/cli/flag";
import { IS_TAURI } from "../../lib/platform";
import { isSamePath } from "../../lib/paths";
import { ChatError } from "./ChatError";
import { canRetryChat } from "../../stores/agent/selectors";
import { OutputRecoveryPanel } from "./OutputRecoveryPanel";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, ChevronsDown, Upload } from "lucide-react";
import { useStickToBottom } from "../common/useStickToBottom";
import { refsAhead } from "../../lib/agent/chatRefs";
import { subAgentModel } from "../../lib/agent/subagentModel";
import { activeChat, chatQueuePosition, chatSurface, useActiveChat, useAgentStore } from "../../stores/agentStore";
import { MAX_CONCURRENT_RUNS } from "../../lib/agent/scheduler";
import { liveLabel } from "../../lib/agent/chatLabel";
import { ChatMark } from "./ChatMark";
import { cardsForSurface } from "../../lib/agent/approvalRouting";
import { useAppStore } from "../../stores/appStore";
import { ApprovalCard } from "./ApprovalCard";
import { PlanCard } from "./PlanCard";
import { RoundLimitCard } from "./RoundLimitCard";
import { TruncationCard } from "./TruncationCard";
import { QuestionCard } from "./QuestionCard";
import { TaskPanel } from "./TaskPanel";
import { sumTokens, taskDocRevision } from "../../lib/agent/logModel";
import { foldBoundary } from "../../lib/agent/transcriptFold";
import { rewindableTurnIds } from "../../lib/agent/rewind";
import { findHandoff, type TurnHandoff } from "./WriterTurn";
import { markWriterIntroSeen, WriterIntro, WriterStrip, writerIntroSeen } from "./WriterStrip";
import { ScopeBand, ScopeMenu } from "../lore/collections/ScopePicker";
import styles from "./AgentChat.module.css";
import { ChatComposer } from "./ChatComposer";
import { useChatSession, useChatModels, useChatDraft } from "./useChatDraft";
import { UserTurn, AssistantTurn } from "./ChatTurns";

/**
 * 对话助手 — the stage-two conversational surface of the unified agent.
 *
 * One session at a time, backed by agentStore's persistent wire history: the
 * agent's tool calls and results from earlier turns stay in context, so
 * follow-ups like "把刚才那条也改了" work. Each assistant turn embeds its own
 * execution log; manuscript edits surface as approval cards right above the
 * input while the loop waits.
 *
 * The composer carries an attachment row: the editor selection can be pinned to
 * a message so "把这一段重写得更克制一些" has an explicit referent instead of
 * relying on the agent to guess which passage 这一段 means.
 */

export function AgentChat() {
  const { t } = useTranslation();
  const session = useChatSession();
  const { activeKey, codeGrant, setCodeDevelopment, externalAgent, turns, chatRunning,
    chatQueued, chatCompacting, chatMeta, chatContextVersion } = session;
  const allExternalPermissions = useAgentStore((s) => s.externalPermissions);
  const queuePos = useAgentStore((s) => chatQueuePosition(s, s.activeChatKey));
  // Who holds the slots — names only, joined into one string so this is a
  // primitive subscription. The one place conversations "see" each other, and
  // what they see is a name (设计稿 02b 屏 1h).
  const runningLabels = useAgentStore((s) => s.runningChats
    .map((k) => { const c = s.chats[k]; return c ? liveLabel(c).text : ""; })
    .filter(Boolean)
    .join(" · "));
  const otherTabs = useAgentStore((s) => s.chatOrder.length - 1);
  const lastClosedLabel = useAgentStore((s) => s.lastClosedLabel);
  const hasHistory = useAgentStore((s) => s.chatSessions.length > 0);
  const dequeueChat = useAgentStore((s) => s.dequeueChat);
  const promoteChat = useAgentStore((s) => s.promoteChat);
  const chatError = useActiveChat((c) => c.error);
  const retryChat = useAgentStore((s) => s.retryChat);
  const retryAvailable = useAgentStore((s) => canRetryChat(s, s.activeChatKey));
  const retryHandler = useCallback(() => {
    void retryChat(activeKey);
  }, [retryChat, activeKey]);
  const allPending = useAgentStore((s) => s.pending);
  const allPlans = useAgentStore((s) => s.pendingPlans);
  const allRoundLimits = useAgentStore((s) => s.pendingRoundLimits);
  const allTruncations = useAgentStore((s) => s.pendingTruncations);
  const allQuestions = useAgentStore((s) => s.pendingQuestions);
  const toggleSubAgent = useAgentStore((s) => s.toggleSubAgent);
  const openSettings = useAppStore((s) => s.openSettings);
  const openModelPicker = useAppStore((s) => s.openModelPicker);
  const rewindChat = useAgentStore((s) => s.rewindChat);
  const chatSessionId = useActiveChat((c) => c.sessionId);
  // 只渲染标着**这一段对话**的卡片。别的对话（另一个标签）、扮演面板、任务面板
  // 的卡各归各处——一张出现在错误 tab 里的卡片，等于把那次运行永久挂在作者
  // 看不见的地方。规则与理由见 lib/agent/approvalRouting。
  const surface = chatSurface(activeKey);
  const pending = cardsForSurface(allPending, surface);
  const pendingPlans = cardsForSurface(allPlans, surface);
  const pendingRoundLimits = cardsForSurface(allRoundLimits, surface);
  const pendingTruncations = cardsForSurface(allTruncations, surface);
  const pendingQuestions = cardsForSurface(allQuestions, surface);
  const externalPermissions = useMemo(
    () => allExternalPermissions.filter((p) => p.chatKey === activeKey),
    [allExternalPermissions, activeKey],
  );
  // Stopped at a card (设计稿 02b 屏 1i): the transcript steps back, the card is
  // the one thing with a top line, and the composer becomes a sentence.
  const waiting = pending.length + pendingPlans.length + pendingRoundLimits.length
    + pendingTruncations.length + pendingQuestions.length + externalPermissions.length > 0;
  const capabilities = useChatModels();
  const { models, subAgents, providers, modelGroups } = capabilities;
  const { scope, input, dragging, dropProps } = useChatDraft(activeKey, waiting, capabilities);
  const { projectPath, loreIndex, loreScope, collections, scopeMenu, setScopeMenu, setLoreScope } = scope;
  const { terms, setDraft, setRefs, snippetSave, inputRef, placeSelection, restoreImages } = input;
  const messagesRef = useRef<HTMLDivElement>(null);
  // Auto-scroll is a mode, not a reflex — see useStickToBottom.
  const stick = useStickToBottom(messagesRef);


  // ── Transcript folding (display only — the wire history is untouched) ──
  // Older turns collapse behind a bar once the session is long; the boundary
  // tracks the conversation, so with the fold closed new turns keep pushing
  // old ones behind it. `showAll` is per-mount, like scroll position.
  const [showAll, setShowAll] = useState(false);
  const foldableAt = useMemo(() => foldBoundary(turns.map((t) => t.role)), [turns]);
  const foldAt = showAll ? 0 : foldableAt;
  const hiddenExchanges = useMemo(
    () => turns.slice(0, foldAt).filter((t) => t.role === "user").length,
    [turns, foldAt],
  );

  // ── 回到这里重说 (docs/feature/agent/chat-memory-plan.md §12) ──
  // Which questions can be rewound to is a property of the wire history (a
  // folded question cannot), and the meta is mutated in place — so this
  // recomputes on chatContextVersion, the store's "the history changed shape"
  // signal, not on the meta reference.
  const rewindable = useMemo(
    () => rewindableTurnIds(turns, chatMeta),
    [turns, chatMeta, chatContextVersion],
  );
  /** The question the author is about to rewind to, awaiting confirmation. */
  const [rewindTo, setRewindTo] = useState<string | null>(null);
  const rewindBarRef = useRef<HTMLDivElement>(null);
  // The question the author clicked may sit right at the viewport's bottom
  // edge, with the confirm bar growing below the fold — `nearest` scrolls only
  // when it is actually out of sight.
  useEffect(() => {
    if (rewindTo !== null) rewindBarRef.current?.scrollIntoView({ block: "nearest" });
  }, [rewindTo]);
  // A turn starting, or a switch to another session, withdraws the question:
  // the id it names may not even exist any more.
  useEffect(() => { setRewindTo(null); }, [chatRunning, chatSessionId]);
  const firstQuestionAt = turns.findIndex((tn) => tn.role === "user");
  const rewindIndex = rewindTo === null ? -1 : turns.findIndex((tn) => tn.id === rewindTo);
  const rewindExchanges = rewindIndex < 0
    ? 0
    : turns.slice(rewindIndex).filter((tn) => tn.role === "user").length;
  const canRewind = !externalAgent && !chatRunning && !chatCompacting && rewindTo === null;
  const askRewind = useCallback((id: string) => setRewindTo(id), []);
  const confirmRewind = () => {
    const id = rewindTo;
    if (id === null) return;
    setRewindTo(null);
    // Read before the cut: a pasted picture comes back under the number it
    // had, which is its place among *all* the session's pictures.
    const known = turns.flatMap((tn) => tn.images ?? []);
    void rewindChat(id).then((back) => {
      if (back === null) return;
      // The question comes back whole, not edited: the caret goes to its end,
      // not wherever it sat in the draft it replaced (useKeptSelection).
      placeSelection({ start: back.text.length, end: back.text.length, dir: "none" }, back.text);
      setDraft(back.text);
      restoreImages(back.images, known);
      inputRef.current?.focus();
    });
  };
  // Toggling the fold adds or removes content *above* the viewport, which
  // would visually teleport the transcript. Compensate by the height delta —
  // before paint, so the reader never sees the jump.
  const foldAdjust = useRef<{ height: number; top: number } | null>(null);
  const toggleFold = () => {
    const el = messagesRef.current;
    if (el) foldAdjust.current = { height: el.scrollHeight, top: el.scrollTop };
    setShowAll((v) => !v);
  };
  useLayoutEffect(() => {
    const el = messagesRef.current;
    const prev = foldAdjust.current;
    if (!el || !prev) return;
    foldAdjust.current = null;
    el.scrollTop = Math.max(0, prev.top + (el.scrollHeight - prev.height));
  }, [showAll]);

  // Land on the newest turn when the tab is opened. AiDrawer renders one mode
  // at a time, so switching away unmounts this and switching back remounts it
  // at scrollTop 0 — i.e. at the top of the transcript, which for a chat log is
  // the least useful end of it. Layout effect so the jump happens before paint
  // rather than as a visible scroll from the top.
  useLayoutEffect(() => {
    stick.toBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, []);

  // Follow the newest content while a turn is streaming — but only while the
  // reader is still at the live end. Scrolling up during a run (to re-read what
  // the question was, or what the agent did three tools ago) used to be undone
  // by the next chunk; now it disarms the follow and raises the jump button
  // instead. Layout effect so the transcript never paints a frame behind.
  useLayoutEffect(() => {
    if (chatRunning) stick.follow();
  }, [turns, chatRunning, stick]);

  // ── Task plan (band ④) ──
  // The handle's `taskId` is a getter on a stable object, so it is read through
  // a selector rather than off the object: the store's turns change on every
  // agent event, which is exactly when a workspace comes into being.
  const chatTaskId = useActiveChat((c) => c.taskWorkspace?.taskId ?? null);
  const turnLogs = useMemo(() => turns.map((tn) => tn.log), [turns]);
  const taskRevision = useMemo(() => taskDocRevision(turnLogs), [turnLogs]);
  const taskTokens = useMemo(() => sumTokens(turnLogs), [turnLogs]);

  /**
   * Everything the signature needs that a single turn cannot know on its own.
   *
   * Two of the three are session-scoped by design: the model name is spelled
   * out **once** (first turn) and afterwards only on hover — "名字退场，边界留下"
   * — and the degraded explanation collapses to one line from the third
   * occurrence, because by then it is a property of the model, not of the turn.
   *
   * The map holds the two **events**, not the `TurnHandoff` wrapper
   * `findHandoff` builds: `turns` is a fresh array on every streamed chunk, so
   * this memo re-runs per chunk and a wrapper allocated here would be a new
   * object identity every time — which is enough on its own to defeat
   * `AssistantTurn`'s memo for the whole transcript. The events themselves are
   * appended once and never replaced (lib/agent/events.appendAgentEventTo only
   * supersedes tool-step and reasoning), so they *are* stable, and the turn
   * reassembles the wrapper from them.
   */
  const handoffs = useMemo(() => {
    const byTurn = new Map<string, TurnHandoff>();
    const degradedOrdinal = new Map<string, number>();
    let firstTurnId: string | null = null;
    let degradedSoFar = 0;
    for (const turn of turns) {
      if (turn.role !== "assistant") continue;
      const h = findHandoff(turn.log);
      if (!h) continue;
      byTurn.set(turn.id, h);
      if (firstTurnId === null) firstTurnId = turn.id;
      if (h.open.degraded) degradedOrdinal.set(turn.id, ++degradedSoFar);
    }
    return { byTurn, firstTurnId, degradedOrdinal };
  }, [turns]);

  /**
   * When the live turn is in the writer's hands — the strip's "正在成文" state.
   * An open handoff with no close is exactly that window.
   */
  const composingSince = (() => {
    if (!chatRunning) return null;
    const last = turns[turns.length - 1];
    if (!last || last.role !== "assistant") return null;
    const h = findHandoff(last.log);
    return h && !h.done ? h.open.at : null;
  })();

  /**
   * The one-time explanation, armed the moment a usable writer first exists.
   *
   * State, not a bare pref read: dismissing it has to repaint this component,
   * and the settings pane's 再看一次说明 has to be able to bring it back — the
   * pref is where it persists, this is where it lives while the panel is open.
   */
  const writerLive = subAgentModel("writer", models, subAgents, providers, modelGroups) !== null;
  const [writerIntroDone, setWriterIntroDone] = useState(writerIntroSeen);
  useEffect(() => {
    if (writerLive && !writerIntroSeen()) setWriterIntroDone(false);
  }, [writerLive]);
  const showWriterIntro = writerLive && !writerIntroDone;
  const dismissWriterIntro = () => {
    markWriterIntroSeen(true);
    setWriterIntroDone(true);
  };

  // The three below are handed to every AssistantTurn, which is memo'd — and
  // this component re-renders on every streamed chunk. A fresh closure here is
  // a changed prop there, i.e. the whole transcript reconciling per chunk, so
  // these have to be stable even though each is a one-liner.
  const disableWriterForSession = useCallback(() => {
    if (!activeChat(useAgentStore.getState()).disabledSubAgents.includes("writer")) toggleSubAgent("writer");
  }, [toggleSubAgent]);
  const openSubAgentSettings = useCallback(() => openSettings("subagents"), [openSettings]);

  return (
    <div className={styles.chat} {...dropProps}>
      {externalAgent && <ExternalAgentBand agentId={externalAgent} />}
      {IS_TAURI && isCliEnabled() && projectPath && codeGrant && isSamePath(codeGrant.projectPath, projectPath) && (
        <SessionPermissionsBand onDisable={() => setCodeDevelopment(false, projectPath, activeKey)} />
      )}
      <OutputRecoveryPanel />
      {/* 取材范围的骑缝带（设计稿 03b 屏 26-B）。围栏在**运行发生的地方**必须看得见
          ——知识库墙上写着一遍不够，作者写作时看的是这一栏。同一个控件的窄栏形态：
          省掉分类分布，只留条目数。 */}
      {loreScope !== null && (
        <ScopeBand
          index={loreIndex}
          scope={loreScope}
          variant="narrow"
          onSwitch={(anchor) => setScopeMenu((cur) => (cur ? null : anchor))}
          onReset={() => setLoreScope(projectPath, null)}
        />
      )}
      {scopeMenu && (
        <ScopeMenu
          index={loreIndex}
          declared={collections}
          scope={loreScope}
          anchor={scopeMenu}
          variant="narrow"
          onPick={(next) => setLoreScope(projectPath, next)}
          onClose={() => setScopeMenu(null)}
        />
      )}

      {/* The transcript and its jump button share a positioning box: the button
          belongs to the bottom of the *scroller*, and the chrome below it
          (approval cards, task band, composer) changes height constantly. */}
      <div className={styles.viewport}>
        <div ref={messagesRef} className={`${styles.messages} with-scrollbar ${waiting ? styles.messagesDim : ""}`}>
          {turns.length === 0 && (
            // 设计稿 02b 屏 1g/1j: two lines, no sample prompts — the other tabs are
            // still working, this one need not be loud. The one exception is the
            // author's very first conversation, with nothing open or saved: then
            // the old guidance is the only thing that says what this is.
            otherTabs === 0 && !hasHistory && !lastClosedLabel ? (
              <div className={styles.emptyHint}>
                {t("ai.chat.emptyHint", { doc: terms.doc, docs: terms.docs, kb: terms.kb })}
              </div>
            ) : (
              <div className={styles.emptyState}>
                <div className={styles.emptyTitle}>{t("ai.chat.emptyTitle", { defaultValue: "新的一段。" })}</div>
                <div className={styles.emptyBody}>
                  {otherTabs > 0 && (
                    <>
                      {t("ai.chat.emptyOthers", { n: otherTabs, defaultValue: `其余 ${otherTabs} 段照跑，回来时字都在。` })}
                      <br />
                    </>
                  )}
                  {lastClosedLabel
                    ? t("ai.chat.emptyClosed", { name: lastClosedLabel, defaultValue: `刚关掉的「${lastClosedLabel}」在历史会话里。` })
                    : t("ai.chat.emptyUnsaved", { defaultValue: "这一段还没存过；起个名或发第一句，它就留下了。" })}
                </div>
              </div>
            )
          )}
          {foldableAt > 0 && (
            <button className={styles.foldBar} onClick={toggleFold} aria-expanded={showAll}>
              {showAll ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              {showAll
                ? t("ai.chat.collapseEarlier", { defaultValue: "收起早前对话" })
                : t("ai.chat.showEarlier", {
                    defaultValue: "更早的 {{n}} 轮对话",
                    n: hiddenExchanges,
                  })}
            </button>
          )}
          {turns.slice(foldAt).map((turn, i) =>
            turn.role === "user" ? (
              <UserTurn
                key={turn.id}
                turn={turn}
                onCtx={snippetSave.onMessageContextMenu}
                onRewind={canRewind && rewindable.has(turn.id) ? askRewind : undefined}
                doomed={rewindIndex >= 0 && foldAt + i > rewindIndex}
                /* The confirm grows under the question it is about, not at the
                   foot of the transcript: that question may be screens above,
                   and a question asked where nobody is looking goes unanswered
                   (the roleplay panel learned this the hard way). */
                confirm={rewindTo === turn.id ? (
                  <div className={styles.rewindBar} ref={rewindBarRef}>
                    <span className={styles.rewindText}>
                      {foldAt + i === firstQuestionAt
                        ? t("ai.chat.rewindConfirmFirst", {
                            defaultValue: "撤销整段对话，原文回到输入框；下一次发送会重新取材。已批准落盘的修改不会跟着撤销。",
                          })
                        : t("ai.chat.rewindConfirm", {
                            n: rewindExchanges,
                            defaultValue: `撤销这一问和它之后的对话（共 ${rewindExchanges} 轮），原文回到输入框。已批准落盘的修改不会跟着撤销。`,
                          })}
                    </span>
                    <button type="button" className={styles.rewindCancel} onClick={() => setRewindTo(null)}>
                      {t("common.cancel", { defaultValue: "取消" })}
                    </button>
                    <button type="button" className={styles.rewindGo} onClick={confirmRewind}>
                      {t("ai.chat.rewindGo", { defaultValue: "回退" })}
                    </button>
                  </div>
                ) : undefined}
              />
            ) : (
              <AssistantTurn
                key={turn.id}
                chatKey={activeKey}
                turnId={turn.id}
                text={turn.text}
                log={turn.log}
                images={turn.images}
                exports={turn.exports}
                doomed={rewindIndex >= 0 && foldAt + i > rewindIndex}
                isLive={chatRunning && turn.id === turns[turns.length - 1]?.id}
                onRetry={turn.id === turns[turns.length - 1]?.id && retryAvailable ? retryHandler : undefined}
                onCtx={snippetSave.onMessageContextMenu}
                handoffOpen={handoffs.byTurn.get(turn.id)?.open ?? null}
                handoffDone={handoffs.byTurn.get(turn.id)?.done ?? null}
                firstHandoff={handoffs.firstTurnId === turn.id}
                degradedOrdinal={handoffs.degradedOrdinal.get(turn.id) ?? 0}
                onDisableWriter={disableWriterForSession}
                onOpenSettings={openSubAgentSettings}
                onChangeModel={openModelPicker}
              />
            ),
          )}
        </div>

        {!stick.pinned && (
          <button
            type="button"
            className={styles.jumpLatest}
            onClick={stick.toBottom}
            title={t("ai.chat.jumpToLatest", { defaultValue: "回到最新" })}
          >
            <ChevronsDown size={13} />
            {t("ai.chat.jumpToLatest", { defaultValue: "回到最新" })}
          </button>
        )}
      </div>

      {/* 排队 (设计稿 02b 屏 1h): the same card as the roster's, in this
          conversation's words, plus who holds the slots. The readout stays on the
          tab strip — it is global, the card is this conversation's. */}
      {chatQueued && (
        <div className={styles.queueCard}>
          <div className={styles.queueGutter}><ChatMark state="queued" /></div>
          <div className={styles.queueBox}>
          <div className={styles.queueRow}>
            <span className={styles.queueSpinner} aria-hidden />
            <span className={styles.queueText}>
              {t("ai.chat.queueWaiting", { n: Math.max(0, queuePos), defaultValue: `排队中 · 前面还有 ${Math.max(0, queuePos)} 段` })}
            </span>
            <span className={styles.queueHint}>
              {t("ai.chat.queueHint", { max: MAX_CONCURRENT_RUNS, defaultValue: `同时最多 ${MAX_CONCURRENT_RUNS} 段会话生成` })}
            </span>
            <span className={styles.queueSpacer} />
            <button
              type="button"
              className={styles.queueBtn}
              onClick={() => {
                const back = dequeueChat(activeKey);
                if (!back) return;
                if (back.text) setDraft(back.text);
                if (back.refs.length) setRefs((prev) => refsAhead(back.refs, prev));
              }}
            >
              {t("ai.chat.queueCancel", { defaultValue: "取消排队" })}
            </button>
            <button type="button" className={styles.queueBtnAccent} onClick={() => promoteChat(activeKey)}>
              {t("ai.chat.queuePromote", { defaultValue: "插到最前" })}
            </button>
          </div>
          {runningLabels && (
            <div className={styles.queueRunning}>
              <span>{t("ai.chat.queueRunning", { defaultValue: "正在跑的：" })}</span>
              <span className={styles.queueRunningNames}>{runningLabels}</span>
            </div>
          )}
          </div>
        </div>
      )}

      {(() => {
        if (!chatError) return null;
        const lastTurn = turns[turns.length - 1];
        const errorShownInLog = Boolean(
          lastTurn?.role === "assistant" &&
          lastTurn.log.some((e) => e.kind === "run-error"),
        );
        if (errorShownInLog) return null;
        return (
          <ChatError
            key={`${activeKey}:${chatError}`}
            error={chatError}
            onRetry={retryAvailable ? () => { void retryChat(activeKey); } : undefined}
          />
        );
      })()}

      {/* Lore plans + manuscript edits + questions + round-cap cards — the loop is blocked on these */}
      {(pendingPlans.length > 0 || pending.length > 0 || pendingRoundLimits.length > 0
        || pendingTruncations.length > 0 || pendingQuestions.length > 0 || externalPermissions.length > 0) && (
        <div className={styles.approvals}>
          {externalPermissions.length > 0 && (
            <ExternalPermissionCard
              key={externalPermissions[0].id}
              item={externalPermissions[0]}
              queueCount={externalPermissions.length}
            />
          )}
          {pendingPlans.map((p) => (
            <PlanCard key={p.plan.id} item={p} />
          ))}
          {pending.map((p) => (
            <ApprovalCard key={p.proposal.id} item={p} />
          ))}
          {pendingQuestions.map((p) => (
            <QuestionCard key={p.id} item={p} />
          ))}
          {pendingRoundLimits.map((p) => (
            // Keyed by the run, like the other two lists are keyed by their
            // subject — an array index makes React reuse one blocked run's
            // card for another's the moment an earlier one resolves.
            <RoundLimitCard key={p.id} item={p} />
          ))}
          {pendingTruncations.map((p) => (
            <TruncationCard key={p.id} item={p} />
          ))}
        </div>
      )}

      {/* Band ④ — the task the agent split the work into. One per session, not
          one per turn: a plan written in turn 1 and ticked off in turn 4 is not
          a property of either. See TaskPanel.tsx. */}
      <div className={styles.taskBand}>
        <TaskPanel
          projectPath={projectPath}
          taskId={chatTaskId}
          revision={taskRevision}
          tokens={taskTokens}
        />
      </div>

      <div className={styles.writerBannerWrap}>
        {showWriterIntro && <WriterIntro onDismiss={dismissWriterIntro} />}
        <WriterStrip composingSince={composingSince} />
      </div>

      <ChatComposer session={session} capabilities={capabilities} input={input} scope={scope}
        waiting={waiting} stick={stick} />
      {dragging && (
        <div className={styles.dropOverlay} aria-hidden>
          <div className={styles.dropBadge}>
            <Upload size={18} strokeWidth={1.8} />
            <div className={styles.dropTitle}>
              {t("ai.chat.dropOverlayTitle", { defaultValue: "松开以附加文件" })}
            </div>
            <div className={styles.dropHint}>
              {t("ai.chat.dropOverlayHint", { defaultValue: "支持 PNG、JPEG、WebP、GIF 图片与 TXT 文本文件" })}
            </div>
          </div>
        </div>
      )}
      {/* The right-click menu / naming popover for every surface in this panel. */}
      {snippetSave.node}
    </div>
  );
}
