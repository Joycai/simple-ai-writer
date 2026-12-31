import { create } from "zustand";
import type { EditorView } from "@codemirror/view";
import { extractHeadings, countWords, type HeadingNode } from "../lib/fs/markdown";
import { readFile, writeFile } from "../lib/fs/fileio";
import type { AiTargetRange } from "../lib/editor/aiTarget";
import type { ViewMode } from "../lib/editor/layout";
import { isSamePath } from "../lib/paths";

import { createViewportCache } from "../lib/editor/viewport";

export const editorViewport = createViewportCache();

export type { ViewMode } from "../lib/editor/layout";
/** Which of the breadcrumb's traces is showing — see `EditorState.crumbTrace`. */
export type CrumbTraceKind = "closed" | "closeFailed" | "saveFailed";

interface EditorState {
  /** Changes even when reloading identical text at the same path. */
  viewportRevision: number;
  content: string;
  filePath: string | null;
  headings: HeadingNode[];
  viewMode: ViewMode;
  /** Measured editor room; transient, never a saved preference. */
  canSplit: boolean;
  isDirty: boolean;
  saveTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Set when `loadFile` couldn't read the path it was given — a non-UTF-8
   * file, a permissions error, a transient I/O failure. `filePath` stays null
   * in that case (see loadFile), specifically so `setContent`'s autosave
   * timer can never schedule a write: without this, the failed read left
   * `content: ""` paired with the real path attached, and the very next
   * keystroke would autosave that near-empty draft over the original file.
   */
  loadError: { path: string; message: string } | null;

  scrollToLine: ((line: number) => void) | null;
  /**
   * 一次还没兑现的跳行。⌘K 可以在知识库墙上按，那时 `scrollToLine` 是 null
   * （CodeEditor 卸载时注销了它）；行号留在这里，`setScrollToLine` 注册的那一刻
   * 冲掉它。1 基行号，和编辑器边栏印的一样。
   */
  pendingJump: number | null;
  /** Live CodeMirror view — used to read precise selection offsets. Null when
   *  no editor is mounted (e.g. preview-only mode). */
  editorView: EditorView | null;
  /**
   * Mirror of the editor's marked AI target range, for UI that must show the
   * half-marked state too (`to: null` — start placed, end not yet). The usable
   * form is committed separately to `aiTaskStore.selection`; a half-marked
   * range is deliberately not a target, and must not look like one.
   * Authoritative copy lives in editor state — see lib/editor/aiTarget.
   */
  aiTarget: AiTargetRange | null;
  /**
   * 面包屑尾巴上那两秒的痕迹（设计稿 01e 屏 1e-3），只由 `openDocument.ts` 写入
   * 并自行清掉。三种：
   *
   * - `closed`——关闭一篇**脏**文档后的回执。干净文档关掉不留痕迹，本来就没什么
   *   可说的。三个入口（×、⌘W、文件树右键）留下的是同一道痕迹。
   * - `closeFailed`——设计稿没画的那一格：落盘失败时**文档不关**（缓冲区是那几行
   *   字唯一的副本），于是作者按下 × 却什么都没发生——这道痕迹是它唯一的解释。
   * - `saveFailed`——⌘S 的写盘失败（`saveDocument()`）。同一个道理：按了却只剩
   *   一颗琥珀点不变，作者分不清是没按上还是磁盘拒写。
   */
  crumbTrace: { name: string; kind: CrumbTraceKind } | null;
  /** Word and character count of the open document — the status bar's figures. */
  wordCount: number;
  charCount: number;

  loadFile: (path: string) => Promise<void>;
  setContent: (content: string) => void;
  resolveHeadingLine: (heading: HeadingNode) => number | null;
  adoptSavedContent: (path: string, expected: string, content: string) => void;
  saveNow: () => Promise<void>;
  setViewMode: (mode: ViewMode) => void;
  setCanSplit: (canSplit: boolean) => void;
  setScrollToLine: (fn: ((line: number) => void) | null) => void;
  /** 光标跳到第 `line` 行（1 基）并滚进视野；编辑器没挂着就先记下。 */
  jumpToLine: (line: number) => void;
  setEditorView: (view: EditorView | null) => void;
  setAiTarget: (range: AiTargetRange | null) => void;
  /** Used by explicit document resets outside this store. */
  setDocCounts: (words: number, chars: number) => void;
}

/**
 * One write chain per path. A timer-fired `saveNow` and a manual flush (⌘S,
 * `flushIfOpen`, closeDocument, moveEntry…) can both be in flight for the same
 * file, and `fs_write_file` runs on a Rust thread pool — unchained, the older
 * text's write could land last, leaving stale text on disk while `settle()`
 * (which only sees the newer write finish) calls the buffer clean. Chained,
 * the last write started is the last to land. A failed link doesn't break the
 * chain: the next write is the retry.
 */
const writeChains = new Map<string, Promise<void>>();

// Fixed window: continuous typing must still refresh the outline and counts.
const LARGE_DOCUMENT_CHARS = 100_000;
const STATS_INTERVAL_MS = 120;
let statsTimer: ReturnType<typeof setTimeout> | null = null;

function statistics(content: string) {
  return { headings: extractHeadings(content), wordCount: countWords(content) };
}

function cancelStatistics() {
  if (statsTimer !== null) clearTimeout(statsTimer);
  statsTimer = null;
}

function writeInOrder(path: string, content: string): Promise<void> {
  const prev = writeChains.get(path);
  // Nothing queued: start now, not a microtask later — the write is under way
  // by the time saveNow's caller gets control back, as it was before chaining.
  const next = prev ? prev.catch(() => {}).then(() => writeFile(path, content)) : writeFile(path, content);
  writeChains.set(path, next);
  const forget = () => { if (writeChains.get(path) === next) writeChains.delete(path); };
  next.then(forget, forget);
  return next;
}

export const useEditorStore = create<EditorState>((set, get) => ({
  viewportRevision: 0,
  content: "",
  filePath: null,
  headings: [],
  viewMode: "split",
  canSplit: false,
  isDirty: false,
  saveTimer: null,
  scrollToLine: null,
  pendingJump: null,
  editorView: null,
  aiTarget: null,
  loadError: null,
  crumbTrace: null,
  wordCount: 0,
  charCount: 0,

  loadFile: async (path) => {
    // Read first, flush second, switch in the same tick as the last check.
    //
    // The old document stays on screen, and editable, for as long as this
    // takes: a keystroke typed into it during any await here goes through
    // `setContent` into the *old* buffer. So the old buffer is flushed after
    // the read, not before it, and flushed again for as long as a flush
    // finishes with the buffer dirty again (the author typed during that
    // write) — the loop only exits synchronously after a check that found it
    // clean, and the `set()` below runs in that same tick, so no keystroke can
    // land between "nothing left to write" and "the buffer is the new file".
    // Flushing once up front (the old way) lost whatever was typed during the
    // read: `set()` replaced the buffer and nulled the new timer's handle.
    //
    // A reload of the same path doesn't flush: its callers (relinkAssets,
    // rewind) mean "the buffer becomes the file as it now stands", and the old
    // buffer is precisely what they are discarding. "Same" is `isSamePath`, as
    // those callers decide it: a strict `===` would read a differently-spelled
    // same file and *then* flush the old buffer over it. A failed flush throws out
    // of here with nothing switched — the buffer is that text's only copy.
    let read: { content: string } | { error: unknown };
    try {
      read = { content: await readFile(path) };
    } catch (e) {
      read = { error: e };
    }
    for (;;) {
      const { isDirty, filePath: prev } = get();
      if (!isDirty || !prev || isSamePath(prev, path)) break;
      await get().saveNow();
    }

    set({ viewportRevision: get().viewportRevision + 1 });

    // Whatever is still armed belongs to the buffer being replaced.
    const { saveTimer } = get();
    if (saveTimer) clearTimeout(saveTimer);
    if ("content" in read) {
      const { content } = read;
      set({
        content,
        filePath: path,
        ...statistics(content),
        charCount: content.length,
        isDirty: false,
        saveTimer: null,
        loadError: null,
        scrollToLine: null,
      });
    } else {
      // filePath stays null (not `path`) — see loadError's doc comment above.
      set({
        content: "", filePath: null, headings: [], wordCount: 0, charCount: 0, isDirty: false, saveTimer: null,
        scrollToLine: null,
        loadError: { path, message: String(read.error) },
      });
    }
  },

  setContent: (content) => {
    const { saveTimer, filePath } = get();

    if (saveTimer) clearTimeout(saveTimer);
    const timer = filePath
      ? setTimeout(() => void get().saveNow().catch(() => {}), 2000) // saveNow logs; retried on next edit/flush
      : null;

    const immediate = { content, charCount: content.length, isDirty: true, saveTimer: timer };
    if (content.length < LARGE_DOCUMENT_CHARS) {
      set({ ...immediate, ...statistics(content) });
      return;
    }
    if (statsTimer === null) {
      const timer = setTimeout(() => {
        if (statsTimer !== timer) return;
        statsTimer = null;
        set(statistics(get().content));
      }, STATS_INTERVAL_MS);
      statsTimer = timer;
    }
    set(immediate);
  },

  resolveHeadingLine: (heading) => {
    const { headings, content } = get();
    if (!headings.includes(heading)) return null;
    if (statsTimer === null) return heading.line;
    // Refresh before navigation. A deleted or ambiguous heading must never
    // scroll to an unrelated line from the previous revision.
    const fresh = statistics(content);
    set(fresh);
    const matches = (h: HeadingNode) => h.level === heading.level && h.text === heading.text;
    const current = fresh.headings.filter(matches);
    return current.length === 1 && headings.filter(matches).length === 1 ? current[0].line : null;
  },

  adoptSavedContent: (path, expected, content) => {
    const current = get();
    if (!isSamePath(current.filePath, path) || current.isDirty || current.content !== expected) return;
    set({ content, ...statistics(content), charCount: content.length });
  },

  saveNow: async () => {
    const { content, filePath, saveTimer } = get();
    // Cancel the real timer here, not just the state field it's mirrored
    // into — a caller that flushes without clearing it first (moveEntry did)
    // leaves it armed in the event loop, and it fires later regardless of
    // what `saveTimer` in state says, writing stale content to wherever
    // `filePath` has drifted to by then (e.g. recreating a just-moved file
    // at its old location).
    if (saveTimer) clearTimeout(saveTimer);
    if (!filePath) { set({ saveTimer: null }); return; }
    // The write is async and the author keeps typing through it: a keystroke
    // mid-write changes `content` and arms a *new* timer. Settling must
    // describe the state after the write, not before it — clearing isDirty
    // there would call a buffer clean that was never written (and every
    // dirty-only flush, e.g. HtmlPreview's before "open in browser", would
    // then skip it), and nulling saveTimer would orphan the new, still-armed
    // timer so nothing could cancel it.
    //
    // And it may only ever *clean*, and only what it wrote: something else can
    // settle the buffer while the write is in flight (a `loadFile` of this or
    // another path sets isDirty itself), and this write speaks for neither a
    // reloaded text nor another file's edits.
    const settle = () => {
      const cur = get();
      return cur.saveTimer === saveTimer ? null : cur.saveTimer;
    };
    try {
      await writeInOrder(filePath, content);
      const cur = get();
      const wroteWhatIsThere = cur.filePath === filePath && cur.content === content;
      // What's on disk is exactly the buffer, so a timer armed mid-write (a
      // keystroke and its undo) could only write the same text again — later,
      // possibly over something that rewrote the file in between (relinkAssets
      // flushes only a *dirty* buffer). Clean means no live timer.
      if (wroteWhatIsThere && cur.saveTimer && cur.saveTimer !== saveTimer) clearTimeout(cur.saveTimer);
      set({
        isDirty: cur.isDirty && !wroteWhatIsThere,
        saveTimer: wroteWhatIsThere ? null : settle(),
      });
    } catch (e) {
      // Keep isDirty true so the unsaved indicator stays truthful and the next
      // edit/flush retries the write — clearing it would silently drop the draft.
      console.error("[editorStore] save failed:", filePath, e);
      set({ saveTimer: settle() });
      throw e;
    }
  },

  setViewMode: (mode) => set({ viewMode: mode }),
  setCanSplit: (canSplit) => {
    if (get().canSplit !== canSplit) set({ canSplit });
  },

  setScrollToLine: (fn) => {
    const { pendingJump } = get();
    set({ scrollToLine: fn, pendingJump: fn ? null : pendingJump });
    // `scrollToLine` 收的是 0 基行号（CodeEditor 里 `line + 1`）。
    if (fn && pendingJump != null) fn(pendingJump - 1);
  },

  jumpToLine: (line) => {
    editorViewport.clear();
    const { scrollToLine } = get();
    if (scrollToLine) scrollToLine(line - 1);
    else set({ pendingJump: line });
  },

  setEditorView: (view) => set({ editorView: view }),

  setAiTarget: (range) => set({ aiTarget: range }),

  setDocCounts: (words, chars) =>
    set((s) => (s.wordCount === words && s.charCount === chars ? s : { wordCount: words, charCount: chars })),
}));

// Includes close/reset callers that clear the buffer via setState. A late
// unmount from the old document cannot repopulate the new document's cache.
editorViewport.sync(useEditorStore.getState());
useEditorStore.subscribe((state, previous) => {
  editorViewport.sync(state);
  // Loads, adoption, direct close/reset and small edits replace the outline.
  if (state.headings !== previous.headings || state.viewportRevision !== previous.viewportRevision) {
    cancelStatistics();
  }
});
