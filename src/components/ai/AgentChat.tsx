import { useActiveChatModel } from "./useActiveChatModel";
import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { SessionPermissionsBand, SessionPermissionsMenu } from "./SessionPermissionsMenu";
import { ExternalAgentBand } from "./ExternalAgentBand";
import { ExternalPermissionCard } from "./ExternalPermissionCard";
import { ExternalAgentPicker } from "./ExternalAgentPicker";
import { isCliEnabled } from "../../lib/cli/flag";
import { getExternalAgent, readyExternalAgents } from "../../lib/extagent/registry";
import { IS_TAURI } from "../../lib/platform";
import { isSamePath } from "../../lib/paths";
import { isSettingsRequest } from "../../lib/agent/slashCommands";
import { routePlannedTools } from "../../lib/agent/routing";
import { useSlashCommands } from "./useSlashCommands";
import { RetrievalProgressText } from "./RetrievalProgressText";
import { ChatError } from "./ChatError";
import { canRetryChat } from "../../stores/agent/selectors";
import { OutputRecoveryPanel } from "./OutputRecoveryPanel";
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

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useIsPresent } from "motion/react";
import { ArrowUp, AudioLines, BookOpen, Check, ChevronDown, ChevronRight, ChevronsDown, FileText, Film, FolderOpen, Image as ImageIcon, Plus, SlidersHorizontal, Upload, X } from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ImageLightbox } from "../common/ImageLightbox";
import { hasOpenModal } from "../common/ModalShell";
import { SnippetPicker } from "./SnippetPicker";
import { useSnippetSave, type SnippetSave } from "./SnippetSaveMenu";
import {
  MentionPicker,
  mentionKey,
  mentionKeyDown,
  selectionOf,
  useKeptSelection,
  useMentionReads,
  useOwnDraft,
  useMentionSearch,
  useMentionState,
  type MentionItem,
} from "../common/MentionPicker";
import { useStickToBottom } from "../common/useStickToBottom";
import { renderMarkdown } from "../../lib/fs/markdown";
import { imageToThumbnailDataUrl } from "../../lib/fs/images";
import { chatImageSource } from "../../lib/agent/chatImages";
import { downscaleNote } from "../../lib/image/normalize";
import { attachProjectFile, attachedKey } from "../../lib/lore/aiTask";
import { hasMessage, refsAhead } from "../../lib/agent/chatRefs";
import { chainCanSeeImages, subAgentModel, withSessionOverrides } from "../../lib/agent/subagentModel";
import { isAsrEnabled } from "../../lib/asr/flag";
import { canReadVideo, estimateVideoTokens, sentVideoFps } from "../../lib/ai/videoInput";
import { videoMimeOf } from "../../lib/fs/video";
import { useImageThumbnails } from "../lore/useImageDataUrl";
import { useDropAttachments } from "./useDropAttachments";
import { usePasteImages } from "./usePasteImages";
import { usePlannedLimits } from "./usePlannedLimits";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectFiles, useProjectStore, useTerms } from "../../stores/projectStore";
import {
  activeChat, chatQueuePosition, chatSurface, useActiveChat, useAgentStore, type ChatTurn,
} from "../../stores/agentStore";
import { MAX_CONCURRENT_RUNS } from "../../lib/agent/scheduler";
import { liveLabel } from "../../lib/agent/chatLabel";
import { ChatMark } from "./ChatMark";
import { cardsForSurface } from "../../lib/agent/approvalRouting";
import { useAiStore } from "../../stores/aiStore";
import { useAppStore } from "../../stores/appStore";
import { useAiTaskStore } from "../../stores/aiTaskStore";
import { useGoogleSlidesStore } from "../../stores/googleSlidesStore";
import { chatComposerOf, useComposerStore } from "../../stores/composerStore";
import { AgentLog } from "./AgentLog";
import { ApprovalCard } from "./ApprovalCard";
import { PlanCard } from "./PlanCard";
import { RoundLimitCard } from "./RoundLimitCard";
import { TruncationCard } from "./TruncationCard";
import { QuestionCard } from "./QuestionCard";
import { TaskPanel } from "./TaskPanel";
import { sumTokens, taskDocRevision } from "../../lib/agent/logModel";
import { imeOwnsKey, useImeGuard, type CompositionState } from "../../lib/ime";
import type { AgentEvent } from "../../lib/agent/events";
import type { TurnExport } from "../../lib/agent/chatSession";
import { baseName, middleEllipsis, projectRelative as projectRel, toPosixPath } from "../../lib/paths";
import { foldBoundary } from "../../lib/agent/transcriptFold";
import { rewindableTurnIds } from "../../lib/agent/rewind";
import { ChatUserText } from "./ChatUserText";
import {
  computeContextBreakdown,
} from "../../lib/agent/contextBreakdown";
import { chatAgentPreset } from "../../lib/agent/packs";
import { plannedToolTokens } from "../../lib/agent/toolCost";
import { effectiveInputCeiling, inputCeilingFor } from "../../lib/context/budget";
import { ReasoningControls } from "./ReasoningControls";
import { CapabilityMenu } from "./CapabilityMenu";
import {
  findHandoff, handoffFailed, WorkOrder, WriterGutter, WriterUnavailable,
  type TurnHandoff,
} from "./WriterTurn";
import { markWriterIntroSeen, WriterIntro, WriterStrip, writerIntroSeen } from "./WriterStrip";
import writer from "./WriterTurn.module.css";
import { ContextRing } from "./ContextRing";
import { isSkillStateDefaultOn, isSkillStateEnabled } from "../../lib/agent/stateFlag";
import { concreteScopeCollections, scopeHas, UNGROUPED } from "../../lib/lore";
import { ModelSelector } from "./ModelSelector";
import { ScopeBand, ScopeMenu, type ScopeMenuAnchor } from "../lore/collections/ScopePicker";
import { PlanModeChip } from "./PlanModeChip";
import { AutoApproveChip } from "./AutoApproveChip";
import { chatAutoApproveKey } from "../../lib/agent/autoApprove";
import type { AttachedItem } from "../../lib/lore/aiTask";
import styles from "./AgentChat.module.css";
import { providerFor } from "../../lib/ai/routes";

function formatTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Compact token count: 200000 → "200k", 3244 → "3.2k". */

export function AgentChat() {
  const { t } = useTranslation();
  // Field selectors — the store is written on every streamed flush, and a
  // whole-store subscription would also re-render this on writes it never
  // reads (usage totals, other surfaces' bookkeeping).
  // The conversation on screen. Everything per-conversation is read through
  // useActiveChat — the seam that kept these per-field subscriptions when the
  // store went multi-session (docs/feature/agent/chat-sessions-plan.md §4.1).
  const activeKey = useAgentStore((s) => s.activeChatKey);
  const codeGrant = useAgentStore((s) => s.chats[s.activeChatKey]?.codeDevelopment);
  const setCodeDevelopment = useAgentStore((s) => s.setCodeDevelopment);
  const externalAgent = useActiveChat((c) => c.externalAgent);
  const setExternalAgent = useAgentStore((s) => s.setExternalAgent);
  const allExternalPermissions = useAgentStore((s) => s.externalPermissions);
  const turns = useActiveChat((c) => c.turns);
  const chatRunning = useAgentStore((s) => s.runningChats.includes(s.activeChatKey));
  // Waiting for a slot (three conversations already generating): busy like
  // running, drawn differently.
  const chatQueued = useAgentStore((s) => s.chatQueue.some((j) => j.key === s.activeChatKey));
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
  const retrievalProgress = useActiveChat((c) => c.retrievalProgress);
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
  const sendChat = useAgentStore((s) => s.sendChat);
  const stopChat = useAgentStore((s) => s.stopChat);
  const toggleSubAgent = useAgentStore((s) => s.toggleSubAgent);
  const openSettings = useAppStore((s) => s.openSettings);
  const openModelPicker = useAppStore((s) => s.openModelPicker);
  const chatCompacting = useAgentStore((s) => s.compactingChats.includes(s.activeChatKey));
  const compactFeedback = useActiveChat((c) => c.compactFeedback);
  const compactChatNow = useAgentStore((s) => s.compactChatNow);
  const rewindChat = useAgentStore((s) => s.rewindChat);
  const chatMeta = useActiveChat((c) => c.meta);
  const chatSessionId = useActiveChat((c) => c.sessionId);
  const chatContextVersion = useActiveChat((c) => c.contextVersion);
  const stateMemory = useActiveChat((c) => c.stateMemory);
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
  const activeModel = useActiveChatModel();
  const contextWindow = usePlannedLimits(activeModel).contextSize;
  const subAgents = useAiStore((s) => s.subAgents);
  const googleSlidesEnabled = useGoogleSlidesStore((s) => s.enabled);
  const googleSlidesAccount = useGoogleSlidesStore((s) => s.account);
  const disabledSubAgents = useActiveChat((c) => c.disabledSubAgents);
  const models = useAiStore((s) => s.models);
  const activeModelId = useAiStore((s) => s.activeModelId);
  const modelGroups = useAiStore((s) => s.modelGroups);
  const providers = useAiStore((s) => s.providers);
  const selectedModels = useMemo(
    () => resolveModelSelection(activeModelId, chatModels(models), modelGroups, (model) => !!providerFor(model, providers)),
    [activeModelId, models, modelGroups, providers],
  );
  const effectiveSubs = useMemo(
    () => withSessionOverrides(subAgents, disabledSubAgents),
    [subAgents, disabledSubAgents],
  );
  // Whether the model chain (either the active model directly or via vision subagent)
  // can consume pictures for the live session.
  const canSeeImages = selectedModels.some((model) => chainCanSeeImages(model, effectiveSubs, models, modelGroups))
    || chainCanSeeImages(undefined, effectiveSubs, models, modelGroups);
  // A recording can be @-mentioned only when the run will hold transcribe_audio
  // (Beta on + an `asr` binding, routing.ts's rule): offering it otherwise
  // attaches a file the message can neither carry nor hand to a tool.
  const canTranscribe = isAsrEnabled() && subAgentModel("asr", models, effectiveSubs, providers, modelGroups) !== null;
  // A clip travels as content only to the active model itself — declared
  // videoInput, on a wire the capability table gives `videoInput` (agentStore's
  // allowVideo is the same call). There is no video subagent to fall back on.
  // Derived outside the selector: providerFor may build a fresh object.
  const videoModel = selectedModels.find((model) => canReadVideo(model, providerFor(model, providers)));
  const videoProvider = videoModel ? providerFor(videoModel, providers) : undefined;
  const canVideo = !!videoModel;
  // The fps the clip will really carry (none where the wire ignores it), so
  // the chip's estimate follows the request rather than the declaration.
  const activeVideoFps = sentVideoFps(videoModel, videoProvider);
  const selection = useAiTaskStore((s) => s.selection);
  const terms = useTerms();

  // Held in composerStore, not useState: closing the drawer unmounts this
  // component, and a half-typed question must survive that.
  // Per conversation (keyed like roleplay's): a question half-written for one
  // tab must not appear under the next.
  const draft = useComposerStore((s) => chatComposerOf(s, activeKey).draft);
  const setChatDraft = useComposerStore((s) => s.setChatDraft);
  // This instance is one conversation's: AiDrawer remounts the chat per
  // conversation (`key={activeChatKey}`), so the mention state, like the
  // draft, never spans two.
  const mention = useMentionState();
  // An instance unmounted by a conversation switch can still land a `@`
  // reference into this draft once its file read finishes (handlePickMention);
  // every write of ours goes through `ownDraft`, so that one is told apart and the open
  // mention moved by it.
  const ownDraft = useOwnDraft(draft, () => chatComposerOf(useComposerStore.getState(), activeKey).draft, mention);
  // `caret`: where the caret is after this write, when the caller knows —
  // it places an insertion that repeats its neighbours (see moveClaims).
  const setDraft = useCallback(
    (update: string | ((prev: string) => string), caret?: number) =>
      ownDraft(() => setChatDraft(activeKey, update), { caret }),
    [setChatDraft, activeKey, ownDraft],
  );
  // A pick landing its reference: `accept` moves the other waiting picks itself.
  const landDraft = useCallback(
    (update: (prev: string) => string) => ownDraft(() => setChatDraft(activeKey, update), { landing: true }),
    [setChatDraft, activeKey, ownDraft],
  );
  // Mirrors `draft` for the synchronous handlers that read it in the same
  // tick they wrote it (openMentionFor) or from a keydown (the queue check):
  // the render that made them may hold an older value. Not for anything
  // after an await — see handlePickMention.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // The selection is attached by default when one exists — that is nearly always
  // why the author opened the assistant with text highlighted. Detaching is one
  // click; re-selecting in the editor re-attaches.
  const [detached, setDetached] = useState(false);
  const messagesRef = useRef<HTMLDivElement>(null);
  // Auto-scroll is a mode, not a reflex — see useStickToBottom.
  const stick = useStickToBottom(messagesRef);

  // ── @ references ──
  const projectPath = useProjectStore((s) => s.projectPath);
  const loreIndex = useLoreStore((s) => s.index);
  const loreScope = useLoreStore((s) => s.scope);
  const setLoreScope = useLoreStore((s) => s.setScope);
  const collections = useProjectStore((s) => s.collections);
  const [scopeMenu, setScopeMenu] = useState<ScopeMenuAnchor | null>(null);
  // From the sidebar's tree, so a file that appeared after the project opened
  // is pickable as soon as the tree knows about it — no separate snapshot.
  const projectFiles = useProjectFiles();
  const refs = useComposerStore((s) => chatComposerOf(s, activeKey).refs);
  const setChatRefs = useComposerStore((s) => s.setChatRefs);
  const setRefs = useCallback(
    (update: AttachedItem[] | ((prev: AttachedItem[]) => AttachedItem[])) =>
      setChatRefs(activeKey, update),
    [setChatRefs, activeKey],
  );
  const clearChatComposer = useComposerStore((s) => s.clearChatComposer);
  const clearComposer = useCallback(
    () => ownDraft(() => clearChatComposer(activeKey)),
    [clearChatComposer, activeKey, ownDraft],
  );
  // Right-click → 存为片段, shared by the composer and every turn on screen.
  const snippetSave = useSnippetSave();
  /* After an insert the caret belongs at the very end and the box scrolled to
     it. Deferred a frame because the value React just received has not been
     written to the DOM yet — measuring before that lands puts the caret at the
     end of the *old* text. */
  const focusEndOfInput = () => {
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.scrollTop = el.scrollHeight;
    });
  };
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const placeSelection = useKeptSelection(inputRef, draft);
  /** Rejected attachment (too large, unreadable) — cleared by the next pick. */
  const [refError, setRefError] = useState<string | null>(null);
  // ⌘V a picture: it lands as a chip like an `@` one, refusals on refError.
  const { onPaste: handlePaste, restore: restoreImages, pasting } = usePasteImages(activeKey, setRefs, setRefError);
  const { dragging, dropProps } = useDropAttachments({
    enabled: !waiting && !!projectPath,
    target: { kind: "chat", chatKey: activeKey },
    getCurrentRefs: () => chatComposerOf(useComposerStore.getState(), activeKey).refs,
    setRefs,
    setError: setRefError,
    onAttached: () => inputRef.current?.focus(),
  });
  // An `@` pick's file still reading into this draft — possibly started by the
  // instance before a switch away and back — and a read of it that failed,
  // likewise (handled with the queue, below).
  const { reading, failure: readFailure, track: trackRead, fail: failRead, take: takeReadFailure } =
    useMentionReads(`chat:${activeKey}`);
  // False while the drawer's exit animation still has this mounted: a failure
  // taken then would be shown to no one — left for the next instance instead.
  const isPresent = useIsPresent();
  // The chips' own previews — every picture chip, `@` and pasted alike, since
  // a row where half the pictures show and half don't reads as two mechanisms.
  // 48 = the 16px tile at 3×; a rendering read, never the model-bound one.
  const refThumbs = useImageThumbnails(
    refs.flatMap((r) => (r.kind === "image" ? [r.file.path] : [])),
    48,
  );

  const candidates: MentionItem[] = useMemo(() => [
    ...Object.values(loreIndex).flat().map((entity): MentionItem => ({ type: "lore", entity })),
    // Pictures only for a model that can read them. Offering them to a
    // text-only model would attach something the message physically cannot
    // carry — the author would see a chip and the assistant would answer as if
    // nothing were there.
    ...projectFiles
      .filter((f) => f.kind === "text" || (f.kind === "image" && canSeeImages)
        || (f.kind === "media" && (canTranscribe || (canVideo && videoMimeOf(f.path) !== null))))
      .map((file): MentionItem => ({ type: "file", file })),
  ], [loreIndex, projectFiles, canSeeImages, canTranscribe, canVideo]);

  // Scoped, ranked and cut (设计稿 02i) — the shared hook, so this host holds
  // no copy of the rule; `search.open` is the picker's one gate.
  const search = useMentionSearch(candidates, mention, projectPath);
  const refKeys = new Set(refs.map(attachedKey));

  /**
   * `@` is the whole mechanism — the chips just type it for you.
   *
   * Routing them through the same splice keeps one code path: the chosen item
   * lands as `@[name]` in the sentence the author is writing, exactly where a
   * typed mention would, instead of becoming a second kind of attachment the
   * message has to carry separately.
   */
  const openMentionFor = () => {
    const el = inputRef.current;
    const caret = el?.selectionStart ?? draftRef.current.length;
    const before = draftRef.current.slice(0, caret);
    // `foo@bar` is an address, not a mention — findMention refuses an `@` that
    // follows an ASCII word character, so give it the boundary it needs rather
    // than dropping a stray `@` that opens nothing. CJK needs no such space.
    const pad = /[\w@]$/.test(before) ? " " : "";
    const at = caret + pad.length;
    const next = `${before}${pad}@${draftRef.current.slice(caret)}`;
    setDraft(next, at + 1);
    draftRef.current = next;
    mention.sync(next, at + 1);
    // After the value lands, or the browser puts the caret back at the end.
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + 1, at + 1);
    });
  };

  const handleDraftChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    // The selection's end places the edit (text restored by undo may be left
    // selected); its start is where the author is typing.
    setDraft(e.target.value, e.target.selectionEnd ?? e.target.value.length);
    mention.sync(e.target.value, e.target.selectionStart ?? e.target.value.length);
  };

  const handlePickMention = async (item: MentionItem) => {
    if (refKeys.has(mentionKey(item))) { mention.close(); return; }
    // Taken before any await: the mention this pick came from.
    const claim = mention.claim(draftRef.current);
    if (!claim) return;
    // Counted as a read until it has *landed*: dropping the count re-renders
    // at once (a microtask ahead of whatever follows an await), and a queued
    // send let through by that render would leave with the old draft.
    await trackRead(async () => {
      setRefError(null);
      // Appended to whatever the list is *then*, and only once: a second pick
      // of the same file while the first is still reading is one attachment.
      const attach = (ref: AttachedItem) =>
        setRefs((prev) => (prev.some((r) => attachedKey(r) === mentionKey(item)) ? prev : [...prev, ref]));
      if (item.type === "lore") {
        attach({ kind: "lore", entity: item.entity });
      } else {
        // Shared with the file tree's 发送到助手 — one construction path, so a
        // file attached from either side is the same attachment. An oversized
        // picture is refused here rather than at send time: the author is
        // choosing it *now*, and a message that quietly loses an attachment
        // minutes later is unexplainable from the transcript.
        // A video is read only for a model that can take it; otherwise it stays
        // a path, as it always was.
        const outcome = await attachProjectFile(item.file, { video: canVideo });
        if (!outcome.ok) {
          // Recorded against the draft, not shown here: this instance may be
          // gone, and whichever one shows the draft drops its queue and shows
          // the refusal (the queue effect below).
          failRead(outcome.reason === "too-large"
            ? t("ai.chat.imageTooLarge", {
                defaultValue: "{{name}} 太大（{{size}}MB，上限 {{max}}MB）",
                name: item.file.name,
                size: outcome.sizeMb,
                max: outcome.maxMb,
              })
            : outcome.reason === "too-short"
            ? t("ai.chat.videoTooShort", {
                defaultValue: "{{name}} 太短（{{seconds}} 秒）——读视频的端点要求至少 {{min}} 秒",
                name: item.file.name,
                seconds: outcome.seconds,
                min: outcome.minSeconds,
              })
            : t("ai.chat.refUnreadable", {
                defaultValue: "读不到 {{name}}",
                name: item.file.name,
              }));
          return;
        }
        attach(outcome.item);
      }
      // Spliced into the draft as the store holds it *now* — the updater's
      // argument, which zustand supplies once — not into this instance's
      // `draftRef`: switching conversation (or closing the drawer) unmounts this
      // instance while the read goes on, and if the author comes back and keeps
      // typing in the new instance, the ref here is frozen at the moment of
      // leaving; splicing into it would write that stale draft over what they
      // typed. `setDraft` is bound to this conversation's key, so the write
      // lands in the same draft whichever instance is on screen.
      // The selection as it is now, carried through the splice and put back
      // after the render (useKeptSelection) — null if this instance is gone;
      // then the new instance keeps its own by reading the edit.
      const sel = selectionOf(inputRef.current);
      landDraft((now) => {
        // Only a selection read off the text being landed into means anything
        // in it: a landing made since and not yet rendered shifted it, and
        // then the render's own reading of the DOM (useKeptSelection) is right.
        const landed = mention.accept(now, item, claim, projectPath, inputRef.current?.value === now ? sel : null);
        placeSelection(landed.sel, landed.text);
        return landed.text;
      });
      inputRef.current?.focus();
    });
  };

  // A fresh selection is a fresh intent — undo any earlier detach.
  useEffect(() => { setDetached(false); }, [selection]);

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


/**
 * A turn's pictures, as a row of thumbnails. Shared by both turn kinds: the
 * assistant's are ones it drew, the author's are ones they attached, and there
 * is no reason for a picture in a conversation to look like two different
 * things depending on who put it there. Click opens the full-resolution
 * picture in a zoomable preview (reaching the file on disk lives in that
 * preview's toolbar).
 */
function TurnImages({ paths, align }: { paths?: string[]; align?: "start" | "end" }) {
  const { t } = useTranslation();
  // Thumbnails, not full resolution — a generated picture can be several
  // megabytes (DashScope's wan models return up to 4096×4096), which both
  // wastes memory and can silently fail to render at all as an oversized
  // `<img src="data:...">`. The preview reads the file at full size on demand.
  const urls = useImageThumbnails(paths ?? []);
  const [preview, setPreview] = useState<string | null>(null);
  if (!paths?.length) return null;
  return (
    <div className={styles.turnImages} style={align === "end" ? { justifyContent: "flex-end" } : undefined}>
      {paths.map((path) => (
        <button
          key={path}
          className={styles.turnImage}
          onClick={() => setPreview(path)}
          title={t("ai.chat.previewImage")}
        >
          {urls[path] ? <img src={urls[path]} alt="" /> : <span className={styles.turnImageLoading} />}
        </button>
      ))}
      {preview && <ImageLightbox path={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

/**
 * 「在文件浏览器中显示」和它的失败。卡片是聊天记录里的一张存根，文件多半在那之后
 * 被挪走或删掉过——这正是 reveal 最常失败的情形，所以失败写成卡里紧挨路径的一行，
 * 不褪，直到下一次点。
 *
 * 它是这张卡上唯一用危险色的东西，和下面「没有红色」那条不冲突：那条说的是卡对
 * **文件**的陈述（降级不是错误）；这一行说的是作者刚点的那个动作失败了。
 */
function ExportReveal({ path }: { path: string }) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const reveal = () => {
    setError(null);
    revealItemInDir(path).catch((e) => {
      console.error("[AgentChat] reveal export failed:", e);
      setError(`${t("fileTree.revealFailed", { name: baseName(path) })} ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  return (
    <>
      <button className={styles.exportReveal} onClick={reveal}>
        <FolderOpen size={11} />
        {t("ai.chat.export.reveal")}
      </button>
      {error && <div className={styles.exportRevealError} role="alert">{error}</div>}
    </>
  );
}

/**
 * 一次导出的回执（设计稿 05f 屏 1k）。
 *
 * 它答的是四件事：落盘了、落在哪、按哪套格式排的、有没有东西没能原样带过去。
 * 前三件助手也会在正文里说一遍，但第四件它历来说不准——降级是转换器数出来的，
 * 不是模型看出来的，所以这张卡由**批准那一步**填，和图片同一条约定。
 *
 * 语气全在这里：绿勾和降级清单同处一张卡而不互相否定。没有红色、没有感叹号、
 * 没有「警告」——文件是对的，只是有几处东西换了形式，作者需要知道但不需要被拦住。
 */
function TurnExports({ items }: { items?: TurnExport[] }) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  if (!items?.length) return null;
  return (
    <>
      {items.map((x, i) => (
        <div key={`${x.path}-${i}`} className={styles.exportCard}>
          <div className={styles.exportHead}>
            <Check size={13} className={styles.exportTick} />
            <span className={styles.exportTitle}>{t("ai.chat.export.title")}</span>
            <span className={styles.exportMeta}>
              {t("ai.chat.export.meta", { n: x.blocks, s: (x.ms / 1000).toFixed(1) })}
            </span>
          </div>
          <div className={styles.exportPathRow}>
            <span className={styles.exportPath}>
              {(projectPath ? projectRel(projectPath, x.path) : null) ?? toPosixPath(x.path)}
            </span>
            <ExportReveal path={x.path} />
          </div>
          <div className={styles.exportFormat}>
            {t("ai.chat.export.format", { line: x.formatLine })}
            {x.degraded.length === 0 && ` · ${t("ai.chat.export.clean")}`}
          </div>
          {x.degraded.length > 0 && (
            <div className={styles.exportDegraded}>
              <div className={styles.exportDegradedHead}>
                {t("ai.chat.export.degradedHead", { n: x.degraded.length })}
              </div>
              {x.degraded.map((d) => (
                <div key={d} className={styles.exportDegradedItem}>
                  <span className={styles.exportDegradedMark} />
                  {d}
                </div>
              ))}
              <div className={styles.exportDegradedNote}>{t("ai.chat.export.degradedNote")}</div>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/**
 * memo: the transcript re-renders on every streamed flush (the turns array is
 * rebuilt per store write), but only the *patched* turn gets a new object —
 * every earlier turn keeps its identity, so memoized turns skip entirely and
 * a stream only ever re-renders the one turn it is writing into.
 */
const UserTurn = memo(function UserTurn({ turn, onCtx, onRewind, confirm, doomed }: {
  turn: ChatTurn;
  onCtx: SnippetSave["onMessageContextMenu"];
  /**
   * 回到这里重说 — given only for a question that can be rewound to, and only
   * while nothing is running. Takes the id (rather than closing over it) so the
   * same callback serves every turn and the memo above keeps holding.
   */
  onRewind?: (turnId: string) => void;
  /** The rewind confirm, when this is the question being rewound to. */
  confirm?: React.ReactNode;
  /** This turn would go with the pending rewind: dimmed, so "N exchanges" is visible. */
  doomed?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={`${styles.userBlock} ${doomed ? styles.turnDoomed : ""}`}
      onContextMenu={(e) => onCtx(e, turn.text)}
    >
      {turn.quote && (
        <div className={styles.quote}>
          <div className={styles.quoteLabel}>
            {t("ai.chat.quotedSelection", { defaultValue: "引用选区" })}
          </div>
          <div className={styles.quoteBody}>{turn.quote}</div>
        </div>
      )}
      {/* A picture sent on its own has no words: no empty bubble above it. */}
      {turn.text && <div className={styles.userTurn}><ChatUserText text={turn.text} /></div>}
      {/* Below the words, unlike an assistant turn's pictures: there the
          prose is a caption for the image, here it is the instruction
          the image came with. */}
      <TurnImages paths={turn.images} align="end" />
      <div className={styles.turnFoot}>
        {/* Hover-revealed: it is an undo, and an undo should not stand with
            its hand up on every line of the transcript. */}
        {onRewind && (
          <button type="button" className={styles.rewindBtn} onClick={() => onRewind(turn.id)}>
            {t("ai.chat.rewindHere", { defaultValue: "回到这里重说" })}
          </button>
        )}
        <span className={styles.turnAuthor}>{t("ai.chat.authorMe", { defaultValue: "我" })}</span>
        <span className={styles.turnTime}>{formatTime(turn.at)}</span>
      </div>
      {confirm}
    </div>
  );
});

/**
 * Same memo contract as {@link UserTurn} — props are the turn's own fields.
 *
 * "Own fields" is load-bearing, not descriptive: the parent re-renders on every
 * streamed chunk, so anything passed here that is freshly allocated per render
 * — an inline arrow, a wrapper object — re-renders the entire transcript per
 * chunk and silently turns this memo into a no-op. Hence the handoff arriving
 * as its two stable events rather than as a `TurnHandoff`, and the three
 * callbacks being `useCallback`'d up there.
 */
const AssistantTurn = memo(function AssistantTurn({
  chatKey, turnId, text, log, images, exports, isLive, doomed, onRetry, onCtx, handoffOpen, handoffDone, firstHandoff,
  degradedOrdinal, onDisableWriter, onOpenSettings, onChangeModel,
}: {
  /** Which conversation and turn this is — strings, so the memo holds. */
  chatKey: string;
  turnId: string;
  text: string;
  log: AgentEvent[];
  images?: string[];
  /** Files this turn exported. Written by the approval, like `images`. */
  exports?: TurnExport[];
  isLive: boolean;
  /** Would go with the pending rewind — see UserTurn. */
  doomed?: boolean;
  onRetry?: () => void;
  onCtx: SnippetSave["onMessageContextMenu"];
  /** This turn's handoff events, when the writer produced its text. */
  handoffOpen: TurnHandoff["open"] | null;
  handoffDone: TurnHandoff["done"] | null;
  /** True on the session's first handoff — the one turn that spells the name out. */
  firstHandoff: boolean;
  degradedOrdinal: number;
  onDisableWriter: () => void;
  onOpenSettings: () => void;
  /** 降级说明里唯一可点的东西：换掉**助手**的模型，不是写手的。 */
  onChangeModel: () => void;
}) {
  const { t } = useTranslation();
  // Reassembled here so the wrapper is allocated once per *actual* change
  // rather than once per chunk — see the memo note above.
  const handoff = useMemo<TurnHandoff | null>(
    () => (handoffOpen ? { open: handoffOpen, ...(handoffDone ? { done: handoffDone } : {}) } : null),
    [handoffOpen, handoffDone],
  );
  const failed = handoff ? handoffFailed(handoff) : false;
  const runStart = log.find((e): e is Extract<AgentEvent, { kind: "run-start" }> => e.kind === "run-start");
  const modelLabel = runStart?.modelName ?? "";
  const startedAt = runStart?.at ?? log[0]?.at;

  return (
    <div
      className={`${styles.assistantTurn} ${handoff ? writer.turn : ""} ${doomed ? styles.turnDoomed : ""}`}
      onContextMenu={(e) => onCtx(e, text)}
    >
      {(modelLabel || startedAt != null) && (
        <div className={styles.assistantHead}>
          {modelLabel && <span className={styles.turnAuthor}>{modelLabel}</span>}
          {startedAt != null && <span className={styles.turnTime}>{formatTime(startedAt)}</span>}
        </div>
      )}
      <div className={styles.turnContent}>
        {log.length > 0 && (
          <AgentLog
            log={log}
            isRunning={isLive}
            compact
            liveOutputText={isLive ? text : undefined}
            onRetry={onRetry}
            onUndo={(ids) => useAgentStore.getState().undoTurnWrites(chatKey, turnId, ids)}
          />
        )}
        {/* Pictures this turn produced, above the prose: the assistant's text
            is a caption for them, and reading the caption first is backwards. */}
        <TurnImages paths={images} />
        {!handoff && (text ? (
          <AssistantBody text={text} />
        ) : (
          // Only until the log exists. Once it does, its in-flight round is
          // already a 思考中 line carrying the round count — a second one right
          // below it says nothing more and reads as two things happening.
          isLive && log.length === 0 && (
            <div className={styles.thinking}>
              <span className={styles.thinkingSpinner} />
              {t("ai.chat.thinking")}
            </div>
          )
        ))}
        {/* 导出回执在正文**之后**：助手先说它做了什么，回执确认它落在哪、有没有
            折损。图片反过来（正文是图的说明），所以两者不共用位置。 */}
        <TurnExports items={exports} />
        {/* The writer could not run: an app notice, not a reply. It gets no
            gutter and no rule — nothing was authored, so there is no boundary
            to mark. See lib/agent/runtime, which deliberately leaves the turn's
            text empty rather than putting app prose in the reading column. */}
        {failed && (
          <WriterUnavailable
            reason={handoff!.done!.error!}
            onOpenSettings={onOpenSettings}
            onDisable={onDisableWriter}
          />
        )}
      </div>

      {handoff && !failed && (
        <div className={styles.writerSplit}>
          <WriterGutter degraded={handoff.open.degraded} />
          <div className={writer.body}>
            <WorkOrder
              handoff={handoff}
              first={firstHandoff}
              degradedOrdinal={degradedOrdinal}
              onChangeModel={onChangeModel}
            />
            {text && <AssistantBody text={text} className={writer.prose} />}
          </div>
        </div>
      )}
    </div>
  );
});

/**
 * How wide a picture in a reply is decoded, in pixels of its longest side.
 *
 * Thumbnails rather than the file's own pixels, for the reason {@link
 * TurnImages} gives: a generated picture can be 4096², which WebKit silently
 * refuses to decode as a `data:` URI past a certain size — and this column is
 * a few hundred CSS pixels wide. Larger than TurnImages' tiles, since this one
 * renders at the full width of the column rather than as a strip of tiles.
 */
const BODY_IMAGE_MAX_DIM = 640;

/**
 * The assistant's prose, with any picture it embedded actually shown.
 *
 * A markdown `![](…)` in a reply is the one image link in the app that comes
 * from the *model* rather than from a file the author is editing, which is why
 * this cannot just be `dangerouslySetInnerHTML` (as it was — and every such
 * picture rendered as the webview's broken-image glyph):
 *
 * - The webview cannot load a filesystem path at all — `img-src` allows only
 *   `'self' data: blob: ai-writer-asset:`, and the app stopped emitting that
 *   protocol itself (see lib/lore/entity.ts). So the bytes are read off disk
 *   and inlined, the same as `Preview` and `MarkdownPreview` already do.
 * - Which folder a link is relative to, and which are refused outright, is
 *   `lib/agent/chatImages` — the policy is model-facing, so it is pure and
 *   tested rather than inlined here.
 *
 * Both prose columns of a turn render through here — the assistant's own, and
 * the writer's when the turn was handed off. `className` is the only thing that
 * differs: it is the same markdown from the same run, and a picture in it is
 * the same picture.
 */
function AssistantBody({ text, className }: { text: string; className?: string }) {
  const projectPath = useProjectStore((s) => s.projectPath);
  const ref = useRef<HTMLDivElement>(null);

  /**
   * Decoded pictures by absolute path — the value once it has landed, or the
   * in-flight read that will produce it. A live turn rebuilds this DOM on
   * every streamed chunk, so without it each chunk re-read and re-encoded
   * every picture already on screen, and each one blinked out while it did.
   *
   * A landed value is kept for the life of the turn, with no staleness check,
   * because nothing this app writes can invalidate one: every generated
   * picture goes through `uniqueAssetName` (lib/image/assets), so it lands on a
   * path that was free — the bytes under a path the chat has already rendered
   * never change. A *failed* read is forgotten instead, and that asymmetry is
   * the point: the file may not exist yet.
   */
  const decoded = useRef(new Map<string, string | Promise<string>>());
  const cachedFor = useRef(projectPath);

  // Layout, not passive: this writes the DOM the render it belongs to was
  // supposed to produce. As a `useEffect` it lands after paint, so every
  // streamed chunk paints the *previous* chunk's prose first and the text
  // visibly trails the stream by a frame.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    // A path only means anything relative to a project. Replaced rather than
    // `.clear()`ed, and reset in here rather than in an effect of its own:
    // a read still in flight resolves into the map it started in (now
    // unreachable) instead of seeding the new project's cache with the old
    // project's path, and one effect cannot run in the wrong order against
    // itself.
    if (cachedFor.current !== projectPath) {
      decoded.current = new Map();
      cachedFor.current = projectPath;
    }
    const cache = decoded.current;

    el.innerHTML = renderMarkdown(text);

    el.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
      const raw = img.getAttribute("src") ?? "";
      const src = chatImageSource(projectPath ?? "", raw);
      if (src.kind === "skip") return;
      if (src.kind === "refuse") { markBroken(img, raw); return; }

      const hit = cache.get(src.path);
      if (typeof hit === "string") { img.src = hit; return; }
      // The `src` the renderer wrote is a path this webview cannot load. Drop
      // it now, or the browser spends the wait showing its own broken-image
      // icon — which is exactly what this whole component is here to stop.
      img.removeAttribute("src");
      img.setAttribute("data-loading", "true");

      const pending = hit ?? imageToThumbnailDataUrl(src.path, BODY_IMAGE_MAX_DIM)
        .then((url) => { cache.set(src.path, url); return url; });
      if (!hit) cache.set(src.path, pending);
      pending
        .then((url) => { img.removeAttribute("data-loading"); img.src = url; })
        .catch(() => {
          // Forgotten rather than remembered as broken: the file may be about
          // to be written by a tool call in this very run.
          cache.delete(src.path);
          markBroken(img, raw);
        });
    });
  }, [text, projectPath]);

  return (
    <div
      ref={ref}
      data-md-content
      className={className ? `${styles.assistantBody} ${className}` : styles.assistantBody}
    />
  );
}

/** Mark a picture that isn't coming, and say which one it was. */
function markBroken(img: HTMLImageElement, raw: string) {
  img.removeAttribute("src");
  img.removeAttribute("data-loading");
  // The alt text is what the CSS prints inside the box, and a bare `![](…)`
  // carries none — a blank dashed rectangle is not a diagnosis, the path is.
  if (!img.getAttribute("alt")) img.setAttribute("alt", raw);
  img.setAttribute("data-broken", "true");
}
