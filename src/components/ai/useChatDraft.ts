import { useActiveChatModel } from "./useActiveChatModel";
import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useIsPresent } from "motion/react";
import { useSnippetSave } from "./SnippetSaveMenu";
import {
  mentionKey,
  selectionOf,
  useKeptSelection,
  useMentionReads,
  useOwnDraft,
  useMentionSearch,
  useMentionState,
  type MentionItem,
} from "../common/MentionPicker";
import { attachProjectFile, attachedKey, type AttachedItem } from "../../lib/lore/aiTask";
import { chainCanSeeImages, subAgentModel, withSessionOverrides } from "../../lib/agent/subagentModel";
import { isAsrEnabled } from "../../lib/asr/flag";
import { canReadVideo, sentVideoFps } from "../../lib/ai/videoInput";
import { videoMimeOf } from "../../lib/fs/video";
import { useImageThumbnails } from "../lore/useImageDataUrl";
import { useDropAttachments } from "./useDropAttachments";
import { usePasteImages } from "./usePasteImages";
import { usePlannedLimits } from "./usePlannedLimits";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectFiles, useProjectStore, useTerms } from "../../stores/projectStore";
import { useActiveChat, useAgentStore } from "../../stores/agentStore";
import { useAiStore } from "../../stores/aiStore";
import { useAiTaskStore } from "../../stores/aiTaskStore";
import { useGoogleSlidesStore } from "../../stores/googleSlidesStore";
import { chatComposerOf, useComposerStore } from "../../stores/composerStore";
import type { ScopeMenuAnchor } from "../lore/collections/ScopePicker";
import { providerFor } from "../../lib/ai/routes";

/** The composer and transcript consume the same session snapshot. */
export function useChatSession() {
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
  const turns = useActiveChat((c) => c.turns);
  const chatRunning = useAgentStore((s) => s.runningChats.includes(s.activeChatKey));
  // Waiting for a slot (three conversations already generating): busy like
  // running, drawn differently.
  const chatQueued = useAgentStore((s) => s.chatQueue.some((j) => j.key === s.activeChatKey));
  const chatCompacting = useAgentStore((s) => s.compactingChats.includes(s.activeChatKey));
  const chatMeta = useActiveChat((c) => c.meta);
  const chatContextVersion = useActiveChat((c) => c.contextVersion);
  return {
    activeKey, codeGrant, setCodeDevelopment, externalAgent, turns, chatRunning, chatQueued,
    chatCompacting, chatMeta, chatContextVersion,
  };
}

export function useChatModels() {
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
  return {
    activeModel, contextWindow, subAgents, googleSlidesEnabled, googleSlidesAccount,
    disabledSubAgents, models, modelGroups, providers, effectiveSubs,
    activeVideoFps, canSeeImages, canVideo, canTranscribe,
  };
}

/** Shared between the scope band, drop target, composer, and rewind action. */
export function useChatDraft(activeKey: string, waiting: boolean, capabilities: ReturnType<typeof useChatModels>) {
  const { t } = useTranslation();
  const { canSeeImages, canVideo, canTranscribe } = capabilities;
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
  return {
    scope: { projectPath, loreIndex, loreScope, collections, scopeMenu, setScopeMenu, setLoreScope },
    input: {
      selection, terms, draft, mention, setDraft, draftRef, detached, setDetached, refs, setRefs,
      clearComposer, snippetSave, focusEndOfInput, inputRef, placeSelection, refError, setRefError,
      handlePaste, restoreImages, pasting, reading, readFailure, takeReadFailure, isPresent,
      refThumbs, candidates, search, refKeys, openMentionFor, handleDraftChange, handlePickMention,
    },
    dragging, dropProps,
  };
}
