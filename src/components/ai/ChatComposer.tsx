import { SessionPermissionsMenu } from "./SessionPermissionsMenu";
import { ExternalAgentPicker } from "./ExternalAgentPicker";
import { isCliEnabled } from "../../lib/cli/flag";
import { getExternalAgent, readyExternalAgents } from "../../lib/extagent/registry";
import { IS_TAURI } from "../../lib/platform";
import { isSamePath, middleEllipsis } from "../../lib/paths";
import { isSettingsRequest } from "../../lib/agent/slashCommands";
import { routePlannedTools } from "../../lib/agent/routing";
import { useSlashCommands } from "./useSlashCommands";
import { RetrievalProgressText } from "./RetrievalProgressText";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUp,
  AudioLines,
  BookOpen,
  ChevronDown,
  FileText,
  Film,
  Image as ImageIcon,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { hasOpenModal } from "../common/ModalShell";
import { SnippetPicker } from "./SnippetPicker";
import { MentionPicker, mentionKeyDown } from "../common/MentionPicker";
import type { useStickToBottom } from "../common/useStickToBottom";
import { downscaleNote } from "../../lib/image/normalize";
import { attachedKey } from "../../lib/lore/aiTask";
import { hasMessage } from "../../lib/agent/chatRefs";
import { estimateVideoTokens } from "../../lib/ai/videoInput";
import { useActiveChat, useAgentStore } from "../../stores/agentStore";
import { ChatMark } from "./ChatMark";
import { useAppStore } from "../../stores/appStore";
import { imeOwnsKey, useImeGuard, type CompositionState } from "../../lib/ime";
import { computeContextBreakdown } from "../../lib/agent/contextBreakdown";
import { chatAgentPreset } from "../../lib/agent/packs";
import { plannedToolTokens } from "../../lib/agent/toolCost";
import { effectiveInputCeiling, inputCeilingFor } from "../../lib/context/budget";
import { ReasoningControls } from "./ReasoningControls";
import { CapabilityMenu } from "./CapabilityMenu";
import { ContextRing } from "./ContextRing";
import { isSkillStateDefaultOn, isSkillStateEnabled } from "../../lib/agent/stateFlag";
import { concreteScopeCollections, scopeHas, UNGROUPED } from "../../lib/lore";
import { ModelSelector } from "./ModelSelector";
import { PlanModeChip } from "./PlanModeChip";
import { AutoApproveChip } from "./AutoApproveChip";
import { chatAutoApproveKey } from "../../lib/agent/autoApprove";
import styles from "./AgentChat.module.css";
import type { useChatSession, useChatModels, useChatDraft } from "./useChatDraft";

interface Props {
  session: ReturnType<typeof useChatSession>;
  capabilities: ReturnType<typeof useChatModels>;
  input: ReturnType<typeof useChatDraft>["input"];
  scope: ReturnType<typeof useChatDraft>["scope"];
  waiting: boolean;
  stick: ReturnType<typeof useStickToBottom>;
}

/** The composer remains mounted when cards replace the textarea: queued send,
 * IME and menu state must have the same lifetime as this conversation. */
export function ChatComposer({ session, capabilities, input, scope, waiting, stick }: Props) {
  const { t } = useTranslation();
  const { activeKey, codeGrant, setCodeDevelopment, externalAgent, turns, chatRunning, chatQueued,
    chatCompacting, chatMeta, chatContextVersion } = session;
  const { activeModel, contextWindow, googleSlidesEnabled, googleSlidesAccount, disabledSubAgents,
    models, modelGroups, providers, effectiveSubs, activeVideoFps } = capabilities;
  const { projectPath, loreScope, scopeMenu, setScopeMenu } = scope;
  const {
    selection, terms, draft, mention, setDraft, draftRef, detached, setDetached, refs, setRefs,
    clearComposer, snippetSave, focusEndOfInput, inputRef, refError, setRefError,
    handlePaste, pasting, reading, readFailure, takeReadFailure, isPresent,
    refThumbs, candidates, search, refKeys, openMentionFor, handleDraftChange, handlePickMention,
  } = input;
  const setExternalAgent = useAgentStore((s) => s.setExternalAgent);
  const retrievalProgress = useActiveChat((c) => c.retrievalProgress);
  const sendChat = useAgentStore((s) => s.sendChat);
  const stopChat = useAgentStore((s) => s.stopChat);
  const compactFeedback = useActiveChat((c) => c.compactFeedback);
  const compactChatNow = useAgentStore((s) => s.compactChatNow);
  const stateMemory = useActiveChat((c) => c.stateMemory);
  const attachedQuote = !detached && selection ? selection : undefined;
  // chatCompacting too: a manual compaction is swapping the history a send
  // would append onto, so the composer waits it out (agentStore guards as well).
  // Not while a paste is still becoming chips, nor while an `@` pick's file is
  // still reading: the message would leave without the picture the author
  // pasted or picked a moment before, and the chip would land in the emptied
  // composer.
  // hasMessage: words, or a picture on its own (chat-image-paste-plan §10).
  const canSend = hasMessage(draft, refs) && !chatRunning && !chatQueued && !chatCompacting && !pasting && !reading && (externalAgent ? getExternalAgent(externalAgent).isReady() : !!activeModel);

  const mcpSettings = isSettingsRequest(draft);
  const plannedTools = useMemo(
    () =>
      routePlannedTools(chatAgentPreset(), effectiveSubs, models, {
        handoff: true,
        packs: true,
        mcp: true,
        googleSlides: true,
        providers,
        modelGroups,
      }).tools,
    // Re-evaluate when Google Slides beta toggle or connected account changes.
    [effectiveSubs, models, providers, modelGroups, googleSlidesEnabled, googleSlidesAccount],
  );
  const slash = useSlashCommands(
    activeKey,
    draft,
    (text) => { setDraft(text); inputRef.current?.focus(); },
    plannedTools.includes("generate_image"),
    IS_TAURI && !!projectPath,
    plannedTools.includes("google_slides_read") && !!projectPath,
  );
  const handleSend = () => {
    const text = slash.prepare();
    if (text === null || !canSend) return;
    const sending = refs;
    setRefError(null);
    // References are per-message, like the typed text: the next question is
    // rarely about the same files, and the material stays in the conversation
    // history anyway.
    clearComposer();
    // A send Enter let through (an `@` nothing matched) leaves the mention
    // open otherwise — and the picker now stays on screen for an empty list,
    // so it would sit over an empty composer eating Tab and the arrows.
    mention.close();
    // Asking a question is an intent to watch the answer: re-arm the follow even
    // if the author had scrolled back into history to write it.
    stick.toBottom();
    void sendChat(text, attachedQuote, sending, { displayText: draft, mcpSettings });
  };

  // 2d: the composer stays typeable during a run, and Enter queues the draft
  // instead of sending — it goes on the wire the moment the run settles. A
  // manual stop (Esc or the ■ button) clears the queue: stopping is an
  // intervention, and auto-firing the held message would undo it. A paste
  // still becoming chips holds it too, as does an `@` pick still reading —
  // sending now would leave the picture behind (and `canSend` would refuse,
  // dropping the queue for nothing).
  // A read of this draft that failed — started here, or by the instance before
  // a switch away and back — drops the queue instead: the message was written
  // around the attachment, sent now it would go as a bare `@潮`, and
  // `handleSend` would clear the refusal before the author saw it. Checked in
  // this effect, first: the render that lets the queue through is the one that
  // brings the failure, and a separate effect's `setQueued(false)` would not
  // reach the `queued` this one closed over. The ref for the same reason one
  // render later: the count dropping re-renders at once, and whether that
  // render already carries the `setQueued(false)` made here depends on how
  // React batches an effect's update with a store's — the ref is written now.
  const [queued, setQueued] = useState(false);
  const queuedRef = useRef(false);
  const queue = (on: boolean) => { queuedRef.current = on; setQueued(on); };
  useEffect(() => {
    if (readFailure) {
      // On the way out: not taken, and nothing sent — the queue dies with us.
      if (!isPresent) return;
      takeReadFailure(readFailure);
      queue(false);
      setRefError(readFailure.message);
      return;
    }
    if (chatRunning || pasting || reading || !queued || !queuedRef.current) return;
    queue(false);
    handleSend();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- gate on the run
    // settling, not on every keystroke re-creating handleSend
  }, [chatRunning, pasting, reading, queued, readFailure, isPresent]);

  const handleStop = () => {
    queue(false);
    stopChat();
  };

  // 2d: 正在生成 · mm:ss — timed from when this run started.
  const [runSeconds, setRunSeconds] = useState(0);
  useEffect(() => {
    if (!chatRunning) return;
    setRunSeconds(0);
    const startedAt = Date.now();
    const id = window.setInterval(
      () => setRunSeconds(Math.floor((Date.now() - startedAt) / 1000)),
      1000,
    );
    return () => window.clearInterval(id);
  }, [chatRunning]);
  const runClock = `${String(Math.floor(runSeconds / 60)).padStart(2, "0")}:${String(runSeconds % 60).padStart(2, "0")}`;

  // Enter sends — unless a CJK IME is mid-word, where Enter commits the typed
  // letters and must not also fire off the message. See lib/ime.
  const ime = useImeGuard();
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // The picker's keys first, while it is on screen (empty scope included —
    // the chip row stays, so the author can Tab out of it or Esc the whole
    // thing). Esc there closes the picker rather than stopping the run; Enter
    // with nothing matching anywhere falls through to send. See mentionKeyDown.
    if (slash.keyDown(e, ime.isComposing(e))) return;
    if (mentionKeyDown(e, mention, search, ime.isComposing(e), (item) => void handlePickMention(item))) return;
    // 2d: Esc 同效 — while a run is live, Esc anywhere in the composer stops
    // it (the picker, when open, has already claimed Esc above).
    if (e.key === "Escape" && chatRunning) {
      e.preventDefault();
      handleStop();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !ime.isComposing(e)) {
      e.preventDefault();
      if (chatRunning) {
        if (hasMessage(draftRef.current, refs) && activeModel) queue(true);
        return;
      }
      handleSend();
    }
  };

  // What the *next* request will carry, not what the session has been billed.
  // `chatUsage.inputTokens` accumulates across turns and across every tool
  // round inside them, so after a few turns it read `400k / 128k` — the one
  // question this indicator answers is "how much room is left", and the
  // cumulative figure answers it backwards.
  //
  // Measured off the live history rather than the last `round-start` event: that
  // event is a mid-turn snapshot, zero before the first run and one turn stale
  // afterwards. See lib/agent/contextBreakdown.ts for the other two corrections
  // (the ceiling as denominator, and counting the tool schemas).
  const chatHistory = useActiveChat((c) => c.history);
  // chatMeta / chatContextVersion: selected up top, shared with the rewind.
  const contextUtilization = useAppStore((s) => s.contextUtilization);
  const autoCompact = useAppStore((s) => s.autoCompact);
  const compactTriggerTokens = useAppStore((s) => s.compactTriggerTokens);
  const compactTriggerRatio = useAppStore((s) => s.compactTriggerRatio);
  // Measured off the *routed* toolset — what sendChat actually puts on the wire
  // (agentStore routeTools with the session's sub-agent overrides), not the raw
  // preset: routing strips read_image/generate_image and appends delegate, and
  // a 系统+工具 segment that ignored the chips it sits next to drifted from the
  // request it claims to describe. lib/agent/toolCost does the routing and the
  // measuring, and is the same function agentStore budgets the run with — this
  // bar and that ceiling cannot disagree about what the tools cost.
  const toolTokens = useMemo(
    // `{ handoff: true, packs: true }` for the same reason agentStore passes
    // them: this bar reports what the *next* request will carry — on a writer
    // run that includes the handoff schema, and with a pack switch on, the
    // run_pack schema. `chatAgentPreset()` rather than the assist preset for
    // the same reason again: with the orchestrator Beta on, the next request
    // carries the thin tier, and this bar is where the作者 sees that saving.
    // (Flag flips don't re-render this memo — the number catches up on the
    // next deps change or remount, same read-once tolerance as the briefing.)
    () => plannedToolTokens(chatAgentPreset(), effectiveSubs, models, { handoff: true, packs: true, mcp: true, googleSlides: true, mcpSettings, providers, modelGroups }),
    [effectiveSubs, models, mcpSettings, providers, modelGroups, googleSlidesEnabled, googleSlidesAccount],
  );
  const context = useMemo(
    () =>
      computeContextBreakdown(
        chatHistory,
        chatMeta,
        toolTokens,
        // The ceiling the run actually trims to — raised when the tool schemas
        // crowd the author's share — with the author's own beside it, so the bar
        // can say when the two differ.
        effectiveInputCeiling(contextWindow, contextUtilization, toolTokens),
        contextWindow ?? 0,
        {
          autoCompact, triggerTokens: compactTriggerTokens, triggerRatio: compactTriggerRatio,
          // The mode as the *next* send will see it: the chip's value, gated on
          // the Beta the same way sendChat gates it.
          stateMode: stateMemory && isSkillStateEnabled(),
        },
        inputCeilingFor(contextWindow, contextUtilization),
      ),
    // `chatContextVersion` is the real trigger — the history array is mutated
    // in place, so its reference alone would never announce a change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatHistory, chatMeta, chatContextVersion, toolTokens, contextWindow, contextUtilization,
      autoCompact, compactTriggerTokens, compactTriggerRatio, stateMemory],
  );
  // Foldability comes from the same breakdown as the meter; the store rechecks it.
  const contextRing = <ContextRing key={activeKey} context={context} entryTerm={terms.entry}
    compacting={chatCompacting} busy={chatRunning || chatQueued}
    feedback={compactFeedback} contextVersion={chatContextVersion}
    showPct
    onCompact={() => void compactChatNow(activeKey)} />;

  // Composer toolbar popovers (`+` attach & `Tune` session controls)
  const planMode = useActiveChat((c) => c.planMode);
  const autoApproveGrant = useAgentStore((s) => s.autoApprove);
  const [attachOpen, setAttachOpen] = useState(false);
  const [tuneOpen, setTuneOpen] = useState(false);
  const agyLocked = Boolean(externalAgent) && turns.length > 0;
  useEffect(() => {
    if (agyLocked && tuneOpen) setTuneOpen(false);
  }, [agyLocked, tuneOpen]);
  const attachWrapRef = useRef<HTMLDivElement>(null);
  const tuneWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!attachOpen && !tuneOpen && !scopeMenu) return;
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onDown = (e: MouseEvent) => {
      if (hasOpenModal()) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-context-menu]')) return;
      if (attachOpen && !attachWrapRef.current?.contains(target)) setAttachOpen(false);
      if (tuneOpen && !tuneWrapRef.current?.contains(target)) setTuneOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const app = useAppStore.getState();
      if (hasOpenModal() || app.showCommandPalette || app.showSettings) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      if (scopeMenu) {
        e.stopPropagation();
        setScopeMenu(null);
        return;
      }
      if (attachOpen) { e.stopPropagation(); setAttachOpen(false); }
      if (tuneOpen) { e.stopPropagation(); setTuneOpen(false); }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [attachOpen, tuneOpen, scopeMenu]);

  const autoOwner = chatAutoApproveKey(activeKey);
  const hasAutoApprove = Boolean(
    autoApproveGrant &&
    autoApproveGrant.key === autoOwner &&
    (autoApproveGrant.proposals || autoApproveGrant.plans || autoApproveGrant.appendPaths.length > 0 ||
      autoApproveGrant.illustrateLeft > 0 || autoApproveGrant.commandLeft > 0 ||
      (autoApproveGrant.mcpServers?.length ?? 0) > 0 ||
      Boolean(autoApproveGrant.externalPermissions)),
  );
  const thinkingNonDefault = Boolean(
    (activeModel?.reasoningEffort && activeModel.reasoningEffort !== "default") ||
    activeModel?.thinkingBudget != null,
  );
  const stateMemoryNonDefault = isSkillStateEnabled() && stateMemory !== isSkillStateDefaultOn();
  const cliActive = Boolean(IS_TAURI && isCliEnabled() && projectPath && codeGrant && isSamePath(codeGrant.projectPath, projectPath));
  const scopeActive = loreScope !== null;
  const subagentStoppedCount = disabledSubAgents.length;
  const activeTuneCount = [
    thinkingNonDefault,
    planMode,
    hasAutoApprove,
    subagentStoppedCount > 0,
    stateMemoryNonDefault,
    scopeActive,
    cliActive,
  ].filter(Boolean).length;
  const scopeLabel = loreScope
    ? [...concreteScopeCollections(loreScope), ...(scopeHas(loreScope, UNGROUPED) ? [t("lore.collections.ungrouped")] : [])].join(" · ")
    : t("lore.collections.all", { defaultValue: "全部知识库" });

  return (
    <div className={`${styles.composerCard} ${waiting ? styles.composerCardWaiting : ""} ${chatRunning && !waiting ? styles.composerCardRunning : ""}`}>
      {(attachedQuote || refs.length > 0 || scopeActive || planMode || hasAutoApprove || subagentStoppedCount > 0 || stateMemoryNonDefault || cliActive) && (
        <div className={`${styles.composerPills} ${waiting ? styles.composerPillsWaiting : ""}`}>
          {attachedQuote && (
            <span className={styles.ctxPill}>
              <span>
                {t("ai.chat.selectionChip", {
                  defaultValue: "选区 {{n}} 字",
                  n: attachedQuote.length,
                })}
              </span>
              <button
                type="button"
                aria-label={t("ai.chat.detachSelection", { defaultValue: "不附带选区" })}
                title={t("ai.chat.detachSelection", { defaultValue: "不附带选区" })}
                onClick={() => setDetached(true)}
              >
                <X size={10} strokeWidth={2} />
              </button>
            </span>
          )}
          {refs.map((r) => {
            const key = attachedKey(r);
            const label = r.kind === "lore" ? r.entity.name : r.file.name;
            const shrunk = r.kind === "image" && r.downscaled
              ? t("ai.chat.imageDownscaled", {
                  defaultValue: "已缩小以适应发送上限（{{detail}}）",
                  detail: downscaleNote(r.downscaled),
                })
              : null;
            const videoTokens = r.kind === "video"
              ? estimateVideoTokens({ ...r, fps: activeVideoFps })
              : null;
            const videoCost = r.kind === "video"
              ? videoTokens !== null
                ? t("ai.chat.videoEstimate", { defaultValue: "≈ {{tokens}} token", tokens: videoTokens.toLocaleString() })
                : t("ai.chat.videoEstimateUnknown", {
                    defaultValue: "{{size}}MB · 时长未知，估不出 token",
                    size: (r.sizeBytes / 1_000_000).toFixed(1),
                  })
              : null;
            const videoNote = r.kind === "video" && videoTokens !== null
              ? t("ai.chat.videoEstimateTitle", {
                  defaultValue: "估算（按抽帧频率 {{fps}} 帧/秒）；每一轮工具调用都会重新计费，对话里只保留最新的一段",
                  fps: activeVideoFps ?? 2,
                })
              : null;
            return (
              <span
                key={key}
                className={styles.ctxPill}
                title={[label, shrunk, videoCost, videoNote].filter(Boolean).join(" · ")}
              >
                {r.kind === "image" && (refThumbs[r.file.path]
                  ? <img className={styles.attachThumb} src={refThumbs[r.file.path]} alt="" />
                  : <ImageIcon size={10} strokeWidth={2} />)}
                {r.kind === "text" && <FileText size={10} strokeWidth={2} />}
                {r.kind === "media" && <AudioLines size={10} strokeWidth={2} />}
                {r.kind === "video" && <Film size={10} strokeWidth={2} />}
                <span>@{middleEllipsis(label)}{videoCost ? ` · ${videoCost}` : ""}</span>
                <button
                  type="button"
                  aria-label={t("ai.chat.removeRef")}
                  title={t("ai.chat.removeRef")}
                  onClick={() => setRefs((prev) => prev.filter((x) => attachedKey(x) !== key))}
                >
                  <X size={10} strokeWidth={2} />
                </button>
              </span>
            );
          })}
          {scopeActive && (
            <span className={`${styles.ctxPill} ${styles.ctxPillAccent}`}>
              {t("lore.collections.scope.label")}：{scopeLabel}
            </span>
          )}
          {planMode && (
            <span className={styles.ctxPill}>{t("ai.chat.planMode", { defaultValue: "计划模式" })}</span>
          )}
          {hasAutoApprove && !externalAgent && (
            <span className={styles.ctxPill}>{t("ai.autoApprove.pill", { defaultValue: "自动批准" })}</span>
          )}
          {subagentStoppedCount > 0 && (
            <span className={styles.ctxPill}>
              {t("ai.chat.subagentsStoppedPill", { n: subagentStoppedCount, defaultValue: `${subagentStoppedCount} 项子代理已停` })}
            </span>
          )}
          {stateMemoryNonDefault && (
            <span className={styles.ctxPill}>
              {stateMemory
                ? t("ai.chat.stateMemoryPill", { defaultValue: "状态记忆" })
                : t("ai.chat.stateMemoryOffPill", { defaultValue: "关闭状态记忆" })}
            </span>
          )}
          {cliActive && (
            <span className={styles.ctxPill}>{t("sessionPermissions.active")}</span>
          )}
          {externalAgent && (
            <span className={`${styles.ctxPill} ${styles.ctxPillAccent}`}>
              {getExternalAgent(externalAgent).meta.displayName}
            </span>
          )}
        </div>
      )}

      {refError && <div className={styles.refError}>{refError}</div>}

      {waiting ? (
        <>
          <div className={styles.waitingLine}>
            <ChatMark state="waiting" />
            <span className={styles.waitingText}>
              {t("ai.chat.waitingLine", { defaultValue: "这段停在上面那张卡。批准或拒绝之后才能继续说话。" })}
            </span>
          </div>
          <div className={styles.composerBar}>
            <div className={styles.composerBarLeft}>
              {externalAgent ? (
                <ExternalAgentPicker agentId={externalAgent} chatKey={activeKey} disabled />
              ) : (
                <>
                  <ModelSelector openUp compactPill disabled />
                  {contextRing}
                </>
              )}
            </div>
            <div className={styles.composerBarRight}>
              <AutoApproveChip owner={autoOwner} absent variant="footer" />
              <span className={styles.inputHint}>
                {t("ai.chat.waitingClock", { defaultValue: "已停 {{clock}}", clock: runClock })}
              </span>
              <button type="button" className={`${styles.sendBtn} ${styles.stopBtn}`} onClick={handleStop} title={t("ai.chat.stop")}>
                <span className={styles.sendGlyph} aria-hidden />
              </button>
            </div>
          </div>
        </>
      ) : (
        <div className={styles.composerInputWrap}>
          <textarea
            ref={inputRef}
            className={styles.input}
            rows={2}
            value={draft}
            onChange={handleDraftChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onContextMenu={snippetSave.onTextareaContextMenu}
            {...ime.imeProps}
            {...slash.inputProps}
            placeholder={`${externalAgent ? t("acp.placeholder", { agent: getExternalAgent(externalAgent).meta.displayName }) : activeModel ? t("ai.chat.placeholder", { kb: terms.kb }) : t("ai.errors.noModel")} · ${t("slash.placeholder")}`}
          />
          {slash.panel}
          {search.open && (
            <MentionPicker
              anchorRef={inputRef}
              mention={mention}
              search={search}
              projectPath={projectPath}
              usedKeys={refKeys}
              preferAbove
              onPick={(item) => void handlePickMention(item)}
            />
          )}
          {chatRunning && retrievalProgress && (
            <div className={`${styles.runningNote} ${styles.retrievalNote}`}>
              <RetrievalProgressText progress={retrievalProgress} /> · {runClock}
            </div>
          )}
          <div className={styles.composerBar}>
            <div className={styles.composerBarLeft}>
              {externalAgent ? (
                <ExternalAgentPicker
                  agentId={externalAgent}
                  chatKey={activeKey}
                  disabled={waiting || chatRunning || chatQueued || !getExternalAgent(externalAgent).isReady()}
                />
              ) : (
                <>
                  <ModelSelector openUp compactPill />
                  {contextRing}
                </>
              )}
            </div>
            <div className={styles.composerBarRight}>
              {chatRunning && !retrievalProgress && (
                <span className={styles.runningNote}>
                  <span className={styles.runningDots} aria-hidden>
                    <span /><span /><span />
                  </span>
                  {queued
                    ? t("ai.chat.queuedHint", { defaultValue: "已排队" })
                    : t("ai.chat.generating", { defaultValue: "正在生成" })} · {runClock}
                </span>
              )}
              <div className={styles.popoverWrap} ref={attachWrapRef}>
                <button
                  type="button"
                  className={`${styles.barIconBtn} ${attachOpen ? styles.barIconBtnOpen : ""}`}
                  aria-haspopup="menu"
                  aria-expanded={attachOpen}
                  aria-label={t("ai.chat.attachMenuTitle", { defaultValue: "引用条目、文件或命令" })}
                  title={t("ai.chat.attachMenuTitle", { defaultValue: "引用条目、文件或命令" })}
                  onClick={() => { setAttachOpen((v) => !v); setTuneOpen(false); setScopeMenu(null); }}
                >
                  <Plus size={15} strokeWidth={1.9} />
                </button>
                {attachOpen && (
                  <div className={styles.attachPopover} role="menu" aria-label={t("ai.chat.attachMenuTitle", { defaultValue: "快捷插入" })}>
                    <div className={styles.popoverTitle}>{t("ai.chat.attachMenuTitle", { defaultValue: "快捷插入" })}</div>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.popoverItem}
                      disabled={candidates.length === 0}
                      onClick={() => { setAttachOpen(false); openMentionFor(); }}
                    >
                      <span>{t("ai.chat.addRef", { defaultValue: "引用条目或文件 (@)" })}</span>
                    </button>
                    {selection && detached && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.popoverItem}
                        onClick={() => { setDetached(false); setAttachOpen(false); }}
                      >
                        <span>
                          + {t("ai.chat.selectionChip", {
                            defaultValue: "选区 {{n}} 字",
                            n: selection.length,
                          })}
                        </span>
                      </button>
                    )}
                    {!draft.trim() && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.popoverItem}
                        onClick={() => {
                          setAttachOpen(false);
                          setDraft("/");
                          focusEndOfInput();
                        }}
                      >
                        <span>{t("ai.chat.insertSlashCmd", { defaultValue: "输入 / 斜杠命令" })}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              <SnippetPicker
                value={draft}
                onInsert={setDraft}
                onAfterInsert={focusEndOfInput}
                compact
                alignEnd
              />

              {!agyLocked && (
                <div className={styles.popoverWrap} ref={tuneWrapRef}>
                  <button
                    type="button"
                    className={`${styles.miniPillBtn} ${tuneOpen ? styles.miniPillBtnOpen : ""}`}
                    aria-label={t("ai.chat.tuneTitle", { defaultValue: "调谐" })}
                    title={t("ai.chat.tuneMenuHint", { defaultValue: "会话调谐（思考深度、计划门控、能力、取材范围）" })}
                    aria-haspopup="dialog"
                    aria-expanded={tuneOpen}
                    onClick={() => { setTuneOpen((v) => !v); setAttachOpen(false); setScopeMenu(null); }}
                  >
                    <SlidersHorizontal size={14} strokeWidth={1.85} />
                    {!externalAgent && activeTuneCount > 0 && <span className={styles.tuneBadge}>{activeTuneCount}</span>}
                  </button>
                  {tuneOpen && (
                    <div className={styles.tunePopover} role="dialog" aria-label={t("ai.chat.tuneTitle", { defaultValue: "会话调谐" })}>
                      <div className={styles.tuneHeadRow}>
                        <div className={styles.popoverTitle}>{t("ai.chat.tuneTitle", { defaultValue: "会话调谐" })}</div>
                        {externalAgent && (
                          <span className={styles.tuneNaBadge}>
                            {t("acp.tuneNotApplicable", { agent: getExternalAgent(externalAgent).meta.displayName })}
                          </span>
                        )}
                      </div>
                      <div
                        className={`${styles.tuneItems} ${externalAgent ? styles.tuneInapplicable : ""}`}
                        inert={Boolean(externalAgent)}
                      >
                        <div className={styles.tuneSection}>
                          <ReasoningControls variant="row" />
                        </div>
                        <div className={styles.tuneRow}>
                          <PlanModeChip />
                          <AutoApproveChip owner={autoOwner} absent variant="chip" />
                        </div>
                        <CapabilityMenu stateMemory variant="panel" />
                        {projectPath && (
                          <button
                            type="button"
                            data-lore-menu-trigger="true"
                            className={styles.tuneScopeBtn}
                            onClick={(e) => {
                              const rect = e.currentTarget.getBoundingClientRect();
                              setScopeMenu((cur) => (cur ? null : { x: rect.left, y: rect.top - 6, above: true }));
                            }}
                          >
                            <BookOpen size={13} strokeWidth={1.8} />
                            <span className={styles.tuneScopeName}>{t("lore.collections.scope.label")}</span>
                            <span className={styles.tuneScopeVal}>{scopeLabel}</span>
                            <ChevronDown size={11} />
                          </button>
                        )}
                        {IS_TAURI && isCliEnabled() && projectPath && (
                          <div className={styles.tuneCliWrap}>
                            <SessionPermissionsMenu
                              enabled={cliActive}
                              onChange={(on) => setCodeDevelopment(on, projectPath, activeKey)}
                            />
                          </div>
                        )}
                      </div>
                      {IS_TAURI && projectPath && (() => {
                        const readyAgents = readyExternalAgents();
                        if (readyAgents.length === 0) return null;
                        if (readyAgents.length === 1) {
                          const only = readyAgents[0];
                          const isOn = externalAgent === only.meta.id;
                          return (
                            <div className={styles.tuneCliWrap}>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={isOn}
                                disabled={turns.length > 0 || chatRunning}
                                className={styles.tuneAgySwitch}
                                onClick={() => setExternalAgent(isOn ? null : only.meta.id, activeKey)}
                              >
                                <span className={styles.tuneAgyText}>
                                  <span className={styles.tuneAgyTitleRow}>
                                    <span className={styles.tuneAgyTitle}>{t("acp.toggle", { agent: only.meta.displayName })}</span>
                                    <span className={styles.tuneAgyMeta}>{t("acp.emptyOnly")}</span>
                                  </span>
                                  <span className={styles.tuneAgyHint}>
                                    {turns.length > 0
                                      ? t("acp.needNewChat")
                                      : isOn
                                        ? t("acp.toggleOnHint", { agent: only.meta.displayName })
                                        : t("acp.toggleOffHint", { agent: only.meta.displayName })}
                                  </span>
                                </span>
                                <span className={`${styles.tuneSwitchTrack} ${isOn ? styles.tuneSwitchTrackOn : ""}`} aria-hidden>
                                  <i />
                                </span>
                              </button>
                            </div>
                          );
                        }
                        return (
                          <div className={styles.tuneCliWrap}>
                            <div className={styles.tuneAgyText}>
                              <span className={styles.tuneAgyTitleRow}>
                                <span className={styles.tuneAgyTitle}>{t("acp.runnerLabel")}</span>
                                <span className={styles.tuneAgyMeta}>{t("acp.emptyOnly")}</span>
                              </span>
                              <div className={styles.tuneRunnerRow} role="radiogroup" aria-label={t("acp.runnerLabel")}>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={externalAgent === null}
                                  disabled={turns.length > 0 || chatRunning}
                                  className={`${styles.tuneRunnerBtn} ${externalAgent === null ? styles.tuneRunnerBtnActive : ""}`}
                                  onClick={() => setExternalAgent(null, activeKey)}
                                >
                                  {t("acp.runnerBuiltin")}
                                </button>
                                {readyAgents.map((agent) => {
                                  const selected = externalAgent === agent.meta.id;
                                  return (
                                    <button
                                      key={agent.meta.id}
                                      type="button"
                                      role="radio"
                                      aria-checked={selected}
                                      disabled={turns.length > 0 || chatRunning}
                                      className={`${styles.tuneRunnerBtn} ${selected ? styles.tuneRunnerBtnActive : ""}`}
                                      onClick={() => setExternalAgent(agent.meta.id, activeKey)}
                                    >
                                      {agent.meta.displayName}
                                    </button>
                                  );
                                })}
                              </div>
                              <span className={styles.tuneAgyHint}>
                                {turns.length > 0
                                  ? t("acp.needNewChat")
                                  : externalAgent
                                    ? t("acp.toggleOnHint", { agent: getExternalAgent(externalAgent).meta.displayName })
                                    : t("acp.runnerHint")}
                              </span>
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              )}

              {externalAgent && hasAutoApprove && (
                <AutoApproveChip owner={autoOwner} variant="footer" />
              )}

              {chatRunning ? (
                <button type="button" className={`${styles.sendBtn} ${styles.stopBtn}`} onClick={handleStop} title={t("ai.chat.stop")}>
                  <span className={styles.sendGlyph} aria-hidden />
                </button>
              ) : (
                <button type="button" className={styles.sendBtn} onClick={handleSend} disabled={!canSend} title={t("ai.chat.send")}>
                  <ArrowUp size={14} strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
