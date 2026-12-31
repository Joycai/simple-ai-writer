import { type ProjectFile } from "../../lib/fs/images";
import type { LoreEntity } from "../../lib/lore";
import { endsInsideToken, mentionToken } from "../../lib/agent/mentionText";
import { diffIndices } from "../../lib/diff/myers";
import { type MentionScope, type ScopedKind } from "../../lib/search/mentionSearch";

export type MentionItem =
  | { type: "lore"; entity: LoreEntity }
  | { type: "file"; file: ProjectFile };

/** Stable identity, used for dedupe and React keys. */
export function mentionKey(item: MentionItem): string {
  return item.type === "lore" ? `lore:${item.entity.id}` : `file:${item.file.path}`;
}

export function mentionLabel(item: MentionItem): string {
  return item.type === "lore" ? item.entity.name : item.file.name;
}

/**
 * Longest run after `@` still read as a query.
 *
 * A space is the natural terminator, and Chinese prose does not have one — so
 * without a cap, a single `@` typed mid-sentence left the mention "open" for
 * the rest of the message. Nothing was on screen (the picker then rendered
 * nothing with no matches) while the composer kept treating every keystroke as
 * part of a mention. Longer than any entity or chapter name worth recognising.
 */
const MAX_QUERY_LEN = 24;

/** What ends a mention besides ASCII whitespace: full-width space and CJK punctuation. */
const CJK_TERMINATORS = /[　、。，；：？！（）【】「」“”]/;

/**
 * Where an `@` mention begins, given the text and the caret.
 *
 * Returns null unless the caret sits in a live mention — one whose `@` is at a
 * word boundary and which has no terminator since. `foo@bar` is an email, not
 * a mention; `@第三` mid-word is one. A landed reference is not: `@[沈砚]的`
 * is what a pick leaves behind plus the prose typed straight after it (no
 * space in Chinese) — reading it as a query reopened a picker that could
 * match nothing, and now that an empty picker stays on screen it would sit
 * there eating ↑↓, Tab and the first Esc. So `@[` never opens, an `@` inside
 * an unclosed `@[…` (a name that itself holds one, `封面@2x.png`) never opens,
 * and a name that starts with `[` is reached by a word inside it — the same
 * as a name starting with `【`, which was always a terminator. Brackets are
 * counted the way the token's readers count them (mentionText
 * `endsInsideToken`). The unclosed `@[…` ends at a newline, at the next `@[`
 * (a name never holds one) or at a CJK terminator, not at a space (names
 * have spaces), so an author-typed `@[` costs the `@`s up to the next 「，」
 * or `@[` on that line — a deliberate price.
 */
export function findMention(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  // Preceded by an ASCII word character ⇒ part of something else (an address,
  // a handle). Deliberately ASCII: a Chinese sentence runs straight into the
  // `@` with no space, so treating CJK as a word character here would stop
  // the picker from ever opening in the language it matters most in.
  if (at > 0 && /[\w@]/.test(before[at - 1])) return null;
  // Inside a landed reference: `@[图标@2x.png]的` — the last `@` is the name's.
  // Brackets counted the way the token's readers count them (mentionText):
  // `@[手稿[旧]@2x.png]` is still open after its inner `@`.
  if (endsInsideToken(before.slice(0, at), (c) => CJK_TERMINATORS.test(c))) return null;
  const query = before.slice(at + 1);
  // A landed reference, or the caret after one whose name held an `@` past a
  // 「（」 or 「，」 (where the rule above stops): a query never holds `]`.
  if (query.startsWith("[") || query.includes("]")) return null;
  // The author moved on and is writing prose again.
  if (/\s/.test(query) || CJK_TERMINATORS.test(query)) return null;
  if (query.length > MAX_QUERY_LEN) return null;
  return { start: at, query };
}

export interface MentionState {
  open: boolean;
  query: string;
  /** Highlighted row — hosts drive it with ↑/↓ and confirm with Enter. */
  active: number;
  /** Which kind the list is narrowed to. 全部 on every fresh `@`. */
  scope: MentionScope;
  /** Call from the textarea's onChange, after the value is committed. */
  sync: (value: string, caret: number) => void;
  /**
   * For a change to the text that was not the author's typing (another
   * instance landing a reference into the same draft): move the open
   * mention and the waiting picks by the edit. See editRange.
   */
  external: (before: string, after: string) => void;
  /**
   * For an edit of this instance's own that was not a landing: move the picks
   * waiting on a file read by it (see moveClaims; `caret` where the host's is
   * after the write, when it knows). The open mention is the host's `sync` to
   * move. `useOwnDraft` calls it.
   */
  edited: (before: string, after: string, caret?: number) => void;
  /**
   * A pick's handle on the mention it came from — take it *before* any
   * await, with the text as it is then, and hand it to `accept` after. Null
   * when no mention is open.
   */
  claim: (text: string) => MentionClaim | null;
  /**
   * Replace the claimed mention with `@[名字]`, returning the new text and
   * selection (below) — at the place the mention is *now*, after whatever was
   * typed or landed during the read (see acceptPick). A second accept on the same mention
   * is a no-op (a double-click, or Enter twice on a slow file); a mention
   * opened since on a later `@` is shifted by the splice; one reopened on
   * the claimed `@` closes with it. `projectPath` is for judging whether
   * letters typed during the read still point at `item`.
   *
   * `sel` is the input's selection as the host reads it now (`selectionOf`);
   * the returned one is that selection carried through the splice, both
   * ends (`landSelection`) — null when nothing landed or none was given. The
   * host puts it back after the render (`useKeptSelection`): replacing a
   * controlled value moves the caret to the end.
   */
  accept: (
    value: string,
    item: MentionItem,
    claim: MentionClaim,
    projectPath: string | null,
    sel: TextSelection | null,
  ) => { text: string; sel: TextSelection | null };
  /** Move the highlight within a list of `count` items, wrapping at both ends. */
  move: (delta: number, count: number) => void;
  /** Pick a scope chip; the highlight goes back to the top of the new list. */
  setScope: (scope: MentionScope) => void;
  /**
   * Tab / Shift+Tab: the next chip among those on offer. With `counts` (an
   * empty list), the step skips chips that hold nothing for this query.
   */
  cycleScope: (scopes: readonly MentionScope[], dir: 1 | -1, counts?: Record<ScopedKind, number>) => void;
  close: () => void;
}

/** The mention's state, one object: `sync` transitions from the committed value, never from a stale closure. */
export interface MentionCore {
  open: boolean;
  /** Serial of the mention: each fresh `@` gets the next one, and a close keeps the last. */
  id: number;
  query: string;
  active: number;
  scope: MentionScope;
  /** Index of the `@` in the host's text; meaningful while open. */
  start: number;
}

/** What a pick holds on to across its file read: which mention, where it was, and what stood after it. */
export interface MentionClaim {
  id: number;
  start: number;
  query: string;
  /**
   * A `[` already followed the mention when the claim was taken — the `@` was
   * put in front of prose like `[草稿]第一章` (`+ 引用`, or typed there). Then
   * `@[` at the place of landing is that prose, not a reference landed
   * since, and `spliceMention`'s guard must let the pick through.
   */
  glued: boolean;
}

export const CLOSED: MentionCore = { open: false, id: 0, query: "", active: 0, scope: "all", start: 0 };
export const shut = (s: MentionCore): MentionCore => ({ ...CLOSED, id: s.id });

/**
 * One keystroke's transition, pure: what the mention becomes when the host's
 * text is `value` with the caret at `caret`.
 *
 * - No live mention → closed, and closed keeps nothing: the next `@` is a
 *   fresh one.
 * - A fresh `@` — one that opens the mention, or one at a different `@`
 *   than the open one (`@潮@`, or a click to another `@` in the text) —
 *   searches everything, from the top. The scope is not remembered across
 *   mentions: one message can open the picker a dozen times, and a narrow
 *   scope left over from the last one is a silent trap — the author types
 *   `@` for a picture and concludes the picture is gone. Nor is the
 *   highlight: a closed-and-reopened mention shows 全部's list, and the row
 *   index the author had reached in 条目 names another item there.
 * - Continuing one (same `@`) keeps the scope. A changed query is a different
 *   list, so the old highlight index means nothing — back to the top rather
 *   than pointing at whatever happens to occupy that slot now.
 */
export function syncMention(prev: MentionCore, value: string, caret: number): MentionCore {
  const hit = findMention(value, caret);
  if (!hit) return prev.open ? shut(prev) : prev;
  if (!prev.open || prev.start !== hit.start) {
    return { open: true, id: prev.id + 1, query: hit.query, active: 0, scope: "all", start: hit.start };
  }
  return { ...prev, query: hit.query, active: hit.query === prev.query ? prev.active : 0 };
}

/**
 * Replace the mention at `start` (its `@` plus `query`) with `@[label]`.
 * Pure, and defensive: a file pick reads the file *before* it splices, and
 * during that read the text may have changed under it. If the text at
 * `start` is no longer `@query`, the mention as claimed is gone and nothing
 * is spliced; the attachment the host already made stands on its own.
 *
 * Only that — whatever follows `@query` is left alone. `findMention` reads
 * up to the caret, so a mention typed into the middle of a sentence
 * (`我想让@沈更生动`, or `+ 引用` with the caret mid-line) is followed by prose
 * that was always there; a rule that refused a following character once
 * left every such mention as a bare `@沈` with the chip attached.
 *
 * One thing that can stand at `start` and still pass an empty query's check
 * is a reference already landed there — `@[夜航.png]` begins with `@`, and
 * landing again would give `@[A][B]`. The `spent` set cannot see it across
 * instances: the chat composer remounts per conversation, and an instance
 * unmounted mid-read lands into the draft the new one has been writing. But
 * `@[` is also what an `@` put in front of `[草稿]第一章` looks like —
 * `findMention` reads only up to the caret, so that empty-query mention is
 * live. The two are told apart by `glued`, recorded when the claim was
 * taken: a `[` that was already there is prose; one that was not is a
 * reference landed since.
 *
 * The token itself is `mentionToken`'s, the definition its readers share — a
 * name holding brackets lands in the shape they can read back.
 */
export function spliceMention(value: string, start: number, query: string, label: string, glued = false): string {
  const end = start + 1 + query.length;
  if (value.slice(start, end) !== `@${query}`) return value;
  if (!glued && value.charAt(start + 1) === "[") return value;
  return `${value.slice(0, start)}${mentionToken(label)}${value.slice(end)}`;
}

/**
 * Where `before` was edited to give `after`, as one replaced span: the
 * longest common prefix and suffix (never overlapping) bound it. This is
 * how a change that was not the author's typing — another instance of the
 * chat composer landing a reference into the same draft — is read: the
 * text after the span moved by `delta`, the text before it did not, and
 * whatever the span covered is gone. A single landed reference is one span:
 * what was replaced is exact, but *where* a pure insertion was made is
 * ambiguous wherever the inserted text repeats its neighbours (see `lo`);
 * reading the *caret* instead was tried and went wrong three ways (a closed mention was never moved, a mid-sentence one
 * was reopened with the wrong query, a repeated query was moved to the
 * wrong `@`).
 */
export function editRange(before: string, after: string): { start: number; end: number; delta: number; lo: number } {
  const max = Math.min(before.length, after.length);
  let p = 0;
  while (p < max && before.charCodeAt(p) === after.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && before.charCodeAt(before.length - 1 - s) === after.charCodeAt(after.length - 1 - s)) s++;
  const end = before.length - s;
  const delta = after.length - before.length;
  // A pure insertion whose text repeats what stood before it can be read as
  // made anywhere along that repeat (`@[草稿]` + `[潮汐.png]` at the `[`: the
  // greedy prefix keeps the old `[` and puts the span one further right).
  // `lo` is the leftmost place it could have been made — what a mention
  // ending there must be compared against.
  let lo = p;
  if (end === p && delta > 0) {
    while (lo > 0 && after.charCodeAt(lo - 1) === after.charCodeAt(lo - 1 + delta)) lo--;
  }
  return { start: p, end, delta, lo };
}

/**
 * Whether a mention at `start` with `query` was run over by the replaced
 * span — overlapping it, or ending where it begins (at its leftmost reading,
 * `lo`): a reference landed on this very `@` keeps the `@` in the common
 * prefix, so the span begins after it, and an empty-query mention ends
 * there. Left open, that mention would then be claimed with `glued` set
 * (the `[` is in the text by now) and land a second reference in front of
 * the first.
 */
function inEdit(start: number, query: string, edit: { end: number; lo: number }): boolean {
  return start < edit.end && start + 1 + query.length >= edit.lo;
}

/**
 * The open mention after an edit that was not typing (see editRange): moved
 * by the edit when it lies after it — keeping id, scope and highlight, it
 * is the same mention — closed when the edit ran over it (a reference was
 * landed on that very `@`), untouched when it lies before it.
 */
export function shiftCore(core: MentionCore, before: string, after: string): MentionCore {
  if (!core.open) return core;
  const edit = editRange(before, after);
  if (core.start >= edit.end) return edit.delta === 0 ? core : { ...core, start: core.start + edit.delta };
  if (inEdit(core.start, core.query, edit)) return shut(core);
  return core;
}

/** Past these a span is not worth aligning; a claim in it stays put, as before. */
const CLAIM_SPAN_MAX = 4000;
const CLAIM_SPAN_DISTANCE = 400;

/**
 * Where the `@` of a claim lying *inside* an edit's replaced span went, or
 * null. One span is what `editRange` can say, and a claim in it is either
 * run over or carried along by edits on both sides of it — a roleplay line
 * kind wraps the whole line (`我看着@潮，` → `*我看着@潮，*`), and an instance
 * catching up after a switch sees the new instance's edits ahead of and after
 * the claim as one. The span alone is aligned character by character
 * (lib/diff's Myers) and the claim's `@` followed through it; it counts as
 * carried only if the new text there still reads as its mention — a landing
 * on that `@` (now `@[`) or a rewrite of its letters stays run over. For
 * another instance's edit a glued claim is not carried (see shiftClaims). Where the span repeats the claim's
 * `@query` and its own was taken out, the alignment may pick the other one —
 * the one case this can carry a claim somewhere it was not.
 */
function claimThrough(c: MentionClaim, before: string, after: string, edit: { start: number; end: number; delta: number }): number | null {
  const was = before.slice(edit.start, edit.end);
  const now = after.slice(edit.start, edit.end + edit.delta);
  if (was.length + now.length > CLAIM_SPAN_MAX) return null;
  const script = diffIndices(was.length, now.length, (i, j) => was.charCodeAt(i) === now.charCodeAt(j), CLAIM_SPAN_DISTANCE);
  const at = c.start - edit.start;
  const kept = script?.find((step) => step.type === "equal" && step.a === at);
  if (!kept) return null;
  const start = edit.start + kept.b;
  if (!after.startsWith(`@${c.query}`, start)) return null;
  // An empty query followed by `[` now is a reference landed on it.
  if (c.query === "" && after.charAt(start + 1) === "[") return null;
  return start;
}

/**
 * The waiting picks after the same edit: moved when they lie after it, or
 * carried when it went around them (claimThrough). One the edit ran over is
 * left where it is — at landing, the text there no longer reads as its
 * mention, and nothing is spliced — and loses `glued`:
 * whatever `[` now follows its `@` is the reference just landed there, not
 * the prose it was glued to (the same reset `acceptPick` makes for a
 * landing by this instance).
 */
export function shiftClaims(pending: Map<number, MentionClaim>, before: string, after: string): void {
  const edit = editRange(before, after);
  if (edit.delta === 0 && edit.start === edit.end) return;
  for (const [id, c] of pending) {
    if (c.start >= edit.end) { if (edit.delta !== 0) pending.set(id, { ...c, start: c.start + edit.delta }); continue; }
    // Glued, the `[` after its `@` was prose, and a reference another
    // instance landed on that `@` reads the same (`@[`) — so it is told apart
    // by the old rule only. Our own writes land through `landing`, never here.
    const carried = c.start >= edit.start && !c.glued ? claimThrough(c, before, after, edit) : null;
    if (carried !== null) pending.set(id, { ...c, start: carried });
    else if (c.glued && inEdit(c.start, c.query, edit)) pending.set(id, { ...c, glued: false });
  }
}

/**
 * The waiting picks after an edit of this instance's own that was not a
 * landing — typing, `+ 引用`'s `@`, a line kind, a snippet: moved when they
 * lie after it, carried when it went around them (claimThrough), left alone
 * otherwise. Only the claim of the *open* mention is followed by
 * `trackClaims`; one whose mention was closed during the read (a 「，」 typed
 * after it) kept its old place, and anything written ahead of it left it
 * pointing into the wrong text, so the landing found no `@潮` there. Unlike
 * `shiftClaims`, `glued` is kept: typing on through a query is not a
 * reference landed on it.
 *
 * `caret`, where the host's caret is after the write (the selection's end:
 * text restored by undo or dropped in may be left selected), says where a pure
 * insertion or deletion was made when `editRange` cannot: inserted or
 * deleted text repeating its neighbours reads as made anywhere along the
 * repeat (`@` put in right ahead of `@潮`, or right after an empty `@`, or
 * taken out again), and reading it on the wrong side of a claim's `@` hands
 * the claim to the neighbour `@` — where the mention `sync` opens takes it
 * over (trackClaims matches on `start`). Used only when it is a reading of
 * the edit; without it, the greedy one.
 */
export function moveClaims(pending: Map<number, MentionClaim>, before: string, after: string, caret?: number): void {
  if (pending.size === 0) return;
  let edit = editRange(before, after);
  if (edit.start === edit.end && edit.delta === 0) return;
  const at = caret === undefined ? null : pureEditAt(before, after, edit.delta, caret);
  if (at !== null) edit = { ...edit, start: at, end: at + Math.max(0, -edit.delta) };
  for (const [id, c] of pending) {
    if (c.start >= edit.end) { pending.set(id, { ...c, start: c.start + edit.delta }); continue; }
    const carried = c.start >= edit.start ? claimThrough(c, before, after, edit) : null;
    if (carried !== null) pending.set(id, { ...c, start: carried });
  }
}

/**
 * Where a pure insertion (`delta > 0`) or deletion (`delta < 0`) that left
 * the caret at `caret` began — if that is a reading of `before` → `after`,
 * else null (the write was not a pure one at the caret).
 */
function pureEditAt(before: string, after: string, delta: number, caret: number): number | null {
  if (delta === 0) return null;
  const at = delta > 0 ? caret - delta : caret;
  if (at < 0 || at > Math.min(before.length, after.length)) return null;
  const head = before.slice(0, at) === after.slice(0, at);
  const tail = delta > 0 ? before.slice(at) === after.slice(at + delta) : after.slice(at) === before.slice(at - delta);
  return head && tail ? at : null;
}

/**
 * What landing `claim`'s text does to the open state, pure:
 * - the claimed mention closes;
 * - a mention reopened on the same `@` (Esc during the read, then more
 *   letters) closes too — that `@` now belongs to the landed reference;
 * - a mention opened *after* it in the text (the author moved on to `@夜`
 *   while the file read) is theirs to keep, shifted by `delta`, the length
 *   the splice added — hosts land text programmatically, so no `sync` will
 *   re-read its position, and a stale `start` would make its own pick land
 *   nothing.
 */
export function afterAccept(core: MentionCore, landed: Pick<MentionClaim, "id" | "start">, delta: number): MentionCore {
  if (!core.open) return core;
  if (core.id === landed.id || core.start === landed.start) return shut(core);
  if (core.start > landed.start) return { ...core, start: core.start + delta };
  return core;
}

/**
 * The claims still waiting on a file read, by mention id, each kept at that
 * mention's *current* place. Called on every render: while the claimed
 * mention is open, its entry follows the author's typing (`@潮` → `@潮汐`),
 * and it keeps its last place once the mention closes (a 「，」 typed, Esc, a
 * click outside — `CLOSED`'s 0 / "" would splice at the head of the draft,
 * which once ate its first character). Keyed by id, so a claim is found
 * again however many mentions were opened after it — and a mention reopened
 * on the same `@` (Esc during the read, then more letters, which gives that
 * `@` a new id) is followed too: it is the claimed `@`, as `afterAccept`
 * already treats it. One table is one draft: every host mounts one
 * `useMentionState` per draft (the chat composer remounts per
 * conversation), so nothing here needs to tell drafts apart.
 */
export function trackClaims(pending: Map<number, MentionClaim>, core: MentionCore): void {
  if (!core.open) return;
  for (const [id, c] of pending) {
    if (id === core.id || c.start === core.start) pending.set(id, { ...c, start: core.start, query: core.query });
  }
}

/**
 * A pick's claim on the open mention, registered in `pending` so
 * `trackClaims` follows it from here on. Null when no mention is open. The
 * one place a claim is made, for the hook and the tests alike. `text` is
 * the draft as it is now, for `glued` (see MentionClaim).
 */
export function claimOf(pending: Map<number, MentionClaim>, core: MentionCore, text: string): MentionClaim | null {
  if (!core.open) return null;
  const glued = text.charAt(core.start + 1 + core.query.length) === "[";
  const c: MentionClaim = { id: core.id, start: core.start, query: core.query, glued };
  pending.set(c.id, c);
  return c;
}

/** Where a pick landed, for `afterAccept` — and which mention it was. */
interface Landed {
  id: number;
  start: number;
  /** Where the replaced `@query` ended, before the splice. */
  end: number;
  /** The length the splice added; later claims and mentions move by it. */
  delta: number;
}

/**
 * `caret` carried through a landing. Before the `@`: where it was. Inside
 * the replaced `@query` — the usual case, the author was typing it — just
 * after the new `]`. After it (letters typed further on while the file
 * read): moved with the text by `delta`, so the author keeps writing where
 * they were rather than being pulled back to the reference.
 */
export function caretThrough(caret: number, landed: Landed): number {
  if (caret <= landed.start) return caret;
  if (caret <= landed.end) return landed.end + landed.delta;
  return caret + landed.delta;
}

/**
 * A textarea's selection, whole: a landing that kept only `selectionStart`
 * turned a selected phrase into a caret. A collapsed one is the caret.
 */
export interface TextSelection {
  start: number;
  end: number;
  dir: "forward" | "backward" | "none";
}

/** The input's selection now; null without an input. */
export function selectionOf(el: HTMLTextAreaElement | null): TextSelection | null {
  if (!el) return null;
  return { start: el.selectionStart, end: el.selectionEnd, dir: el.selectionDirection ?? "none" };
}

/**
 * A selection carried through a landing: each end by `caretThrough`, the
 * direction as it was. The mapping never reorders two positions, so the
 * ends stay in order — one before the `@` and one inside `@query` becomes a
 * selection that covers the new reference.
 */
export function landSelection(sel: TextSelection, landed: Landed): TextSelection {
  return { start: caretThrough(sel.start, landed), end: caretThrough(sel.end, landed), dir: sel.dir };
}

/**
 * A selection carried through an edit this instance did not make and knows
 * nothing about but the texts on both sides — another instance landing a
 * reference into the same draft, a send clearing it. Read as one replaced
 * span (`editRange`), each end:
 * - strictly before the span: where it was;
 * - from its first character to its last, or at a pure insertion's place
 *   (typing inserts in front of the caret, and so does this): just after the
 *   new text. A caret at the span's very start counts as inside: the common
 *   prefix swallows the `@` a reference lands on, so `@|潮` → `@[潮汐.png]`
 *   puts the span's start right at that caret, and leaving it there would
 *   split the token at the next key — `caretThrough` sends it after the `]`
 *   too;
 * - after it: moved with the text by `delta`.
 * Empty → text, and a replacement with nothing in common at the head, put
 * the caret at the end. Where a pure insertion repeats its neighbours the
 * span is read at its rightmost place (`editRange`'s greedy prefix), so a
 * caret in that repeat stays put — off by the repeat's length at worst, and
 * only the caret. A rewind is not an edit to map: its hosts place the caret
 * at the end themselves.
 */
export function selectionThrough(sel: TextSelection, before: string, after: string): TextSelection {
  const e = editRange(before, after);
  const at = (pos: number) => (pos < e.start ? pos : pos <= e.end ? e.end + e.delta : pos + e.delta);
  return { start: at(sel.start), end: at(sel.end), dir: sel.dir };
}

/**
 * Land a pick's text, pure. In order:
 * - `spent` holds the mentions a pick has already landed on: a second Enter
 *   on a slow file, or a double-click, is one splice — text unchanged.
 * - The mention is spliced where it is *now* (`pending`, see trackClaims),
 *   not where the claim was taken: a landing before this one moved it.
 * - If the author kept narrowing that same mention while the file read
 *   (`@潮` → `@潮汐`, `@插图/潮` → `@插图/潮汐`) and the grown query still
 *   finds the picked item by the picker's own rule (`stillMatches`), the
 *   whole current query is replaced — otherwise the extra letters would be
 *   left as a tail after `@[潮汐.png]`. Failing that, the snapshot's query;
 *   prose typed after it that does not match (`@潮的图`) is prose, and stays.
 * - Nothing landed (the text at that place is no longer the mention) means
 *   nothing is recorded and nothing closes: the `@` the author is looking at
 *   is still theirs. Only a landing is spent, and only a landing shifts the
 *   claims after it — by `delta`, as `afterAccept` shifts the open mention.
 *   A retry at the snapshot's place was tried once and dropped: it could
 *   land on a different, never-picked `@潮` that happened to sit `delta`
 *   characters back.
 */
export function acceptPick(
  spent: Set<number>,
  pending: Map<number, MentionClaim>,
  claim: MentionClaim,
  value: string,
  label: string,
  stillMatches: (query: string) => boolean,
): { text: string; landed: Landed | null } {
  if (spent.has(claim.id)) return { text: value, landed: null };
  const cur = pending.get(claim.id) ?? claim;
  pending.delete(claim.id);
  const grown = cur.query !== claim.query && stillMatches(cur.query);
  const at = cur.start;
  let used = cur.query;
  let text = grown ? spliceMention(value, at, cur.query, label, cur.glued) : value;
  if (text === value) {
    used = claim.query;
    text = spliceMention(value, at, claim.query, label, cur.glued);
  }
  if (text === value) return { text, landed: null };
  spent.add(claim.id);
  const delta = text.length - value.length;
  for (const [id, c] of pending) {
    if (c.start > at) pending.set(id, { ...c, start: c.start + delta });
    // Another pick still waiting on this very `@` (Esc, reopen, pick again):
    // the `[` after it is now the reference just landed, not the prose the
    // claim was glued to — the guard applies to it from here on.
    else if (c.start === at && c.glued) pending.set(id, { ...c, glued: false });
  }
  return { text, landed: { id: claim.id, start: at, end: at + 1 + used.length, delta } };
}
