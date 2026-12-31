import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  failMentionRead,
  isMentionReading,
  mentionReadFailure,
  subscribeMentionReads,
  takeMentionReadFailure,
  trackMentionRead,
  type MentionReadFailure,
} from "../../lib/agent/mentionReads";
import { cycleScope, matchesMention } from "../../lib/search/mentionSearch";
import {
  type TextSelection,
  selectionOf,
  selectionThrough,
  type MentionState,
  type MentionCore,
  CLOSED,
  type MentionClaim,
  trackClaims,
  shut,
  syncMention,
  shiftClaims,
  shiftCore,
  moveClaims,
  claimOf,
  acceptPick,
  mentionLabel,
  afterAccept,
  landSelection,
} from "./mentionEditing";

/**
 * Keep the author's selection through a replacement of the input's value
 * that was not their typing. Replacing a controlled value puts the caret at
 * the end, and a pick lands after a file read, outside any event handler —
 * or in another instance altogether: the chat composer remounts per
 * conversation, the roleplay one per character, and a pick made before a
 * switch lands into the draft the new instance is showing.
 *
 * Two sources, the exact one first:
 * - `place(sel, text)`: this instance's own landing, which knows the span it
 *   replaced (`landSelection`).
 * - Otherwise, what the input showed before the commit. The render reads
 *   the DOM when it still shows something other than `value` — the text
 *   and the selection the author had before this replacement — and the
 *   layout effect carries that through the edit (`selectionThrough`). A
 *   read during render, because after the commit the browser has already
 *   moved the caret to the end and a layout effect is too late. It only
 *   reads, and a discarded render's reading is overwritten by the next
 *   render's (cleared when the input already shows `value`: typing — the
 *   DOM is ahead of the state — must never be carried through anything).
 *
 * A layout effect rather than the `requestAnimationFrame` that `+ 引用`
 * uses: that one runs inside a click, where React commits before the frame;
 * after an await nothing orders the two (and `+ 引用`'s frame, coming
 * later, still has the last word for its own insertion). It is applied only
 * to a focused input — one the author left is not theirs to have moved —
 * and only if it shows exactly `value`; `place`'s record is used only for
 * exactly the text it was computed for, and both records are cleared on
 * every run, so a placement never waits for some later edit.
 */
export function useKeptSelection(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
): (sel: TextSelection | null, text: string) => void {
  const want = useRef<{ sel: TextSelection; text: string } | null>(null);
  const shown = useRef<{ sel: TextSelection; text: string } | null>(null);
  const live = ref.current;
  shown.current = live && live.value !== value ? { sel: selectionOf(live)!, text: live.value } : null;
  useLayoutEffect(() => {
    const w = want.current;
    const s = shown.current;
    want.current = null;
    shown.current = null;
    const el = ref.current;
    if (!el || el !== document.activeElement || el.value !== value) return;
    const sel = w && w.text === value ? w.sel : s && selectionThrough(s.sel, s.text, value);
    if (sel) el.setSelectionRange(sel.start, sel.end, sel.dir);
  }, [ref, value]);
  return useCallback((sel: TextSelection | null, text: string) => {
    want.current = sel === null ? null : { sel, text };
  }, []);
}

/**
 * `reading`: a file picked into this draft is still being read — hosts gray
 * out sending, as they do for a paste still becoming chips. `track(pick)`
 * counts a pick until it settles, either way, and `pick` must include the
 * landing (the attachment and the `@[名字]` written into the draft), not
 * only the read. Dropping the count notifies React, which re-renders in a
 * microtask of its own — ahead of whatever follows an `await` of the read —
 * and that render, draft still unlanded, runs effects: the chat composer's
 * queued send would go out with it. Counted to the end of the landing, the
 * render that lets sending through already has both.
 *
 * `failure`: a read of this draft failed, here or in an instance since
 * unmounted; the host shows it, drops anything queued, and `take`s it.
 * `fail(message)` records one — inside `pick`, for the reason above: the
 * render that sees the count drop must already see the failure.
 */
export function useMentionReads(slot: string): {
  reading: boolean;
  failure: MentionReadFailure | null;
  track: <T>(pick: () => Promise<T>) => Promise<T>;
  fail: (message: string) => void;
  take: (failure: MentionReadFailure) => void;
} {
  const reading = useSyncExternalStore(subscribeMentionReads, () => isMentionReading(slot));
  const failure = useSyncExternalStore(subscribeMentionReads, () => mentionReadFailure(slot));
  const track = useCallback(<T,>(pick: () => Promise<T>) => trackMentionRead(slot, pick), [slot]);
  const fail = useCallback((message: string) => failMentionRead(slot, message), [slot]);
  const take = useCallback((f: MentionReadFailure) => takeMentionReadFailure(slot, f), [slot]);
  return { reading, failure, track, fail, take };
}

/**
 * @-detection and splicing over a controlled text value — one per draft.
 * A host that shows several drafts remounts (the chat composer, per
 * conversation), so a mention, a claim and the table below never span two.
 * The instance an async pick belongs to may be unmounted by the time the
 * file is read; its `accept` still lands the text the host hands it, and the
 * host reads that text from its store, not from a ref of the dead instance.
 */
export function useMentionState(): MentionState {
  const [state, setState] = useState<MentionCore>(CLOSED);
  // Picks waiting on a file read, at their mention's current place (see
  // trackClaims — the render that made a handler may hold an older one).
  // Every render, so typing during the read is seen: the «narrowed further»
  // sequence tests in chatMentions.test.ts are what depend on this line.
  const pending = useRef(new Map<number, MentionClaim>());
  trackClaims(pending.current, state);
  // Mentions a pick has already landed on (see acceptPick).
  const spent = useRef(new Set<number>());
  // Stable: the picker's outside-click listener depends on it, and a chat
  // host re-renders on every streamed flush.
  const close = useCallback(() => setState((s) => (s.open ? shut(s) : s)), []);

  return {
    open: state.open,
    query: state.query,
    active: state.active,
    scope: state.scope,
    sync: (value, caret) => setState((s) => syncMention(s, value, caret)),
    external: (before, after) => {
      // The table first and outside the updater: React may run an updater
      // twice under StrictMode, and a shift must be applied once.
      shiftClaims(pending.current, before, after);
      setState((s) => shiftCore(s, before, after));
    },
    edited: (before, after, caret) => moveClaims(pending.current, before, after, caret),
    claim: (text) => claimOf(pending.current, state, text),
    accept: (value, item, claim, projectPath, sel) => {
      const { text, landed } = acceptPick(
        spent.current, pending.current, claim, value, mentionLabel(item),
        (q) => matchesMention(item, q, projectPath),
      );
      if (!landed) return { text, sel: null };
      setState((s) => afterAccept(s, landed, landed.delta));
      return { text, sel: sel && landSelection(sel, landed) };
    },
    move: (delta, count) => {
      if (count <= 0) return;
      setState((s) => ({ ...s, active: (((s.active + delta) % count) + count) % count }));
    },
    setScope: (scope) => setState((s) => ({ ...s, scope, active: 0 })),
    cycleScope: (scopes, dir, counts) =>
      setState((s) => ({ ...s, scope: cycleScope(scopes, s.scope, dir, counts), active: 0 })),
    close,
  };
}

/**
 * Tells this instance's writes to its draft from anyone else's, and moves the
 * open mention and the picks waiting on a file read by the others' (see
 * `MentionState.external`). The draft lives in a store and a host remounts
 * per draft owner (a conversation, a roleplay character), so an instance
 * unmounted by a switch can still land a `@` reference into this draft once
 * its file read finishes; the picker would otherwise sit open over the landed
 * reference, and a pick claimed on a `@` after it would miss its mention.
 *
 * Returns `own(write)`: every write this instance makes to the draft goes
 * through it. Before the write, a store value that is not the one we last
 * wrote is someone else's edit not rendered yet — two reads finishing in the
 * same tick — and is moved by first, or our own landing would splice with an
 * unshifted claim and then record the other's edit as ours. After it, the
 * value is recorded; otherwise the render's effect finds the difference. A
 * value, not a flag: a write that leaves the draft as it was (a pick that
 * landed nothing, a clear of an empty draft) never renders, and a flag set for
 * it would swallow the next write that was not ours. The instance that lands
 * after a switch is the unmounted one, and it catches up the same way: the
 * author's edits in the new instance move its waiting claim too.
 *
 * Our own writes move the *open* mention themselves: they carry their own
 * `sync` (typing, `+ 引用`) or land text the picker's outside click has
 * already closed on (a snippet insert, 回到这里重说). The picks still waiting
 * on a read are moved here, after the write (`MentionState.edited`) — a
 * mention closed during the read no longer follows the typing. Except for a
 * landing (`{ landing: true }`): `accept` has moved the picks after it by
 * then, and moving them again would put them past their `@`. `caret`: where
 * the host's caret is after the write, when it knows (see moveClaims).
 */
export function useOwnDraft(
  draft: string,
  read: () => string,
  mention: MentionState,
): (write: () => void, opts?: { landing?: boolean; caret?: number }) => void {
  const own = useRef(draft);
  // Through refs, so `own` is stable and a host's `setDraft` built on it is too.
  const readNow = useRef(read);
  readNow.current = read;
  const m = useRef(mention);
  m.current = mention;
  const catchUp = useCallback((now: string) => {
    const before = own.current;
    if (now === before) return;
    own.current = now;
    m.current.external(before, now);
  }, []);
  useEffect(() => { catchUp(draft); }, [draft, catchUp]);
  return useCallback((write: () => void, opts?: { landing?: boolean; caret?: number }) => {
    catchUp(readNow.current());
    const before = own.current;
    write();
    const after = readNow.current();
    own.current = after;
    if (!opts?.landing && after !== before) m.current.edited(before, after, opts?.caret);
  }, [catchUp]);
}
