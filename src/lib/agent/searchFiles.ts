import { isChapterFile, naturalCompare } from "../context/outline";
import { isHtmlPath } from "../fs/images";
import { outOfScopeCount, readEntityFile, scopeLoreIndex, type LoreIndex, type LoreScope } from "../lore";
import { resolveWorkspacePath } from "../paths";
import { readDirRecursive, type FileNode } from "../project";
import { isFolderNoteFile } from "../fs/folderNote";
import type { ToolProgress } from "./events";
import i18n from "../../i18n";
import type { ToolResult } from "./tools";
import { type WritingFileSnapshot, readWritingText, readWritingFolderNote } from "./readSnapshot";
import { scopeWhere } from "./readLore";
import { READ_MAX_CHARS, pageCursor } from "./readPages";

/**
 * Caps on what one search returns. Without them a common word ("她") in a
 * 300-chapter book would flood the context with thousands of lines and starve
 * the rest of the run — the per-file cap additionally stops one long chapter
 * from consuming the whole budget before later chapters are ever reported.
 */
const SEARCH_MAX_HITS = 40;
const SEARCH_MAX_PER_FILE = 8;
/** Longest snippet emitted per hit; longer lines are windowed around the match. */
const SNIPPET_MAX = 160;

/**
 * At or below this many hits, each one comes back with its neighbouring lines.
 *
 * A search that returns a handful of hits has *found the place*, and what the
 * model does next is write an edit there — which needs the surrounding text.
 * Without the context that is another read_file round for a passage this call
 * already had in memory, and a round costs the entire tool schema again. A
 * search that returns thirty hits has not found anything yet, so it stays
 * terse and the model narrows the query instead.
 */
const SEARCH_CONTEXT_MAX_HITS = 6;

/** Lines of context shown either side of a hit, when hits are few. */
const SEARCH_CONTEXT_LINES = 2;

/** One hit's position: 0-based line, and the column the needle starts at. */
interface HitAt {
  line: number;
  col: number;
}

/**
 * The knowledge base's own budget, kept separate from the manuscript's.
 *
 * A shared cap would let a common word in a 300-chapter book spend the whole
 * allowance before the one entry that *defines* that word is ever reported —
 * and the entry is usually what the question was about. Smaller numbers than
 * the manuscript's because an entry is short: four hits in one entry file is
 * most of the entry already.
 */
const LORE_MAX_HITS = 12;
const LORE_MAX_PER_FILE = 4;

/** One file's hits, held until the whole search decides how to render them. */
interface FileHits {
  /**
   * What the model acts on, which differs by side: a path for a document
   * (`propose_edit` takes it), `entity · file` for the knowledge base
   * (`edit_lore_file` takes those two). Rendering never re-derives it.
   */
  path: string;
  lines: string[];
  at: HitAt[];
  /** Hits found in this file beyond the per-file cap. */
  omitted: number;
}

/** One side of a search — the manuscript, or the knowledge base. */
interface Section {
  found: FileHits[];
  /** Matching lines seen, the ones the caps left out included. */
  total: number;
  /** Matching lines actually rendered. */
  shown: number;
  /** Files with at least one hit. */
  matched: number;
  /** Files actually read, hit or not. */
  scanned: number;
}

function emptySection(): Section {
  return { found: [], total: 0, shown: 0, matched: 0, scanned: 0 };
}

/** Fold one text's hits into a section, under that section's own caps. */
function scanText(
  section: Section,
  label: string,
  text: string,
  needle: string,
  maxPerFile: number,
  maxHits: number,
): void {
  section.scanned++;
  if (!text.toLowerCase().includes(needle)) return;
  section.matched++;

  const lines = text.split(/\r?\n/);
  const at: HitAt[] = [];
  let inFile = 0;
  for (let i = 0; i < lines.length; i++) {
    const col = lines[i].toLowerCase().indexOf(needle);
    if (col < 0) continue;
    inFile++;
    section.total++;
    if (at.length < maxPerFile && section.shown < maxHits) {
      at.push({ line: i, col });
      section.shown++;
    }
  }
  if (at.length) section.found.push({ path: label, lines, at, omitted: inFile - at.length });
}

/**
 * A hit's coordinate — and, on a line too long to read in one page, the cursor
 * that lands on it.
 *
 * `L1` is a complete answer for prose, where a line is a sentence or two. It
 * is nearly useless on a minified page, where line 1 *is* the document: the
 * model knows the match is somewhere in 200,000 characters and has no way to
 * ask for that part. The cursor closes it — one search, then one read that
 * lands on the match instead of on the top of the file.
 *
 * Safe to name `start_line` here: no preset carries `search_text` without
 * `read_file` (docs/reference/tool-presence.md).
 */
function hitLabel(line: string, hit: HitAt): string {
  const at = `L${hit.line + 1}`;
  if (line.length <= READ_MAX_CHARS) return at;
  return (
    `${at} (character ${hit.col + 1} of ${line.length}; read from it with ` +
    `start_line=${pageCursor(hit.line + 1, Math.floor(hit.col / READ_MAX_CHARS))})`
  );
}

/**
 * Render one section's blocks.
 *
 * The context decision is taken **per section** rather than over the search as
 * a whole: the two sides answer different questions, and a manuscript flooded
 * by a common word would otherwise strip the context off the single knowledge-
 * base hit that had actually located the answer — costing exactly the extra
 * round §5.2 exists to remove.
 */
function renderSection(
  section: Section,
  needleLen: number,
): { blocks: string[]; withContext: boolean } {
  const withContext = section.shown > 0 && section.shown <= SEARCH_CONTEXT_MAX_HITS;
  const blocks = section.found.map((file) => {
    const body = withContext
      ? file.at.map((h) => hitWithContext(file.lines, h, needleLen)).join("\n  ⋮\n")
      : file.at
          .map(
            (h) =>
              `  ${hitLabel(file.lines[h.line], h)}: ${snippetAround(file.lines[h.line], h.col, needleLen)}`,
          )
          .join("\n");
    return (
      `${file.path}\n${body}` +
      (file.omitted > 0 ? `\n  [... ${file.omitted} more in this file ...]` : "")
    );
  });
  return { blocks, withContext };
}

const CONTEXT_NOTE =
  '(">" marks the matching line, the rest is the text around it — enough to write the edit from, without reading the file again.)';

/**
 * A hit and its neighbours, numbered the way read_file numbers them.
 *
 * The lines come back whole rather than windowed around the match: this is
 * text the model may copy into `propose_edit`'s `find`, and a snippet with an
 * ellipsis in it cannot be. Only a line long enough to be a budget problem is
 * cut, and then it is marked so it is visibly not quotable.
 */
function hitWithContext(lines: string[], hit: HitAt, needleLen: number): string {
  const top = Math.max(0, hit.line - SEARCH_CONTEXT_LINES);
  const bottom = Math.min(lines.length - 1, hit.line + SEARCH_CONTEXT_LINES);
  const out: string[] = [];
  for (let i = top; i <= bottom; i++) {
    const line = lines[i];
    const short = line.length <= SNIPPET_MAX;
    // The hit line is still windowed around the match when it is too long —
    // a search result that does not show what it matched is no result at all.
    // Context lines are cut from their start instead, since nothing in them is
    // the reason this line came back.
    const text = short
      ? line
      : i === hit.line
        ? snippetAround(line, hit.col, needleLen)
        : `${line.slice(0, SNIPPET_MAX)}…`;
    out.push(
      i === hit.line ? `> ${hitLabel(line, hit)}: ${text}` : `  L${i + 1}: ${text}`,
    );
  }
  return out.join("\n");
}

/**
 * What full-text search scans: manuscript files plus .html deliverables.
 * A separate predicate rather than widening `isChapterFile` — that one also
 * decides what enters the outline/spine, and an HTML artifact is a deliverable,
 * not a chapter (docs/feature/html-artifact-plan.md §3 三期).
 */
function isSearchableFile(name: string): boolean {
  // The folder note is searchable though it is not a chapter: "人设以 v2 为准"
  // written in a note is exactly the sentence a search should find.
  return isChapterFile(name) || isHtmlPath(name) || isFolderNoteFile(name);
}

/**
 * The knowledge-base files one search will read, in the order it reads them.
 *
 * Split out from the scan so the **denominator exists before the first await**:
 * a progress line that starts counting without knowing what it is counting
 * towards answers the wrong half of the question. Walking the index is free —
 * it is already in memory; only the file reads are not.
 */
function scopedLoreFiles(
  loreIndex: LoreIndex,
  loreScope: LoreScope,
): { dirPath: string; name: string; filename: string; hidden?: boolean }[] {
  const out: { dirPath: string; name: string; filename: string; hidden?: boolean }[] = [];
  for (const entities of Object.values(scopeLoreIndex(loreIndex, loreScope))) {
    for (const e of entities) {
      for (const filename of e.mdFiles?.length ? e.mdFiles : ["index.md"]) {
        if (filename === "images.md") continue; // a gallery manifest, not prose
        const hidden = !!e.facets?.find((f) => f.file === filename)?.hidden;
        out.push({ dirPath: e.dirPath, name: e.name, filename, ...(hidden ? { hidden } : {}) });
      }
    }
  }
  return out;
}

/** How often a long-running read tool may repaint its row. */
const PROGRESS_EVERY_MS = 150;

/**
 * A progress reporter that fires at most every `everyMs`.
 *
 * Time, not a count, and the clock starts now: a search over a 300-chapter
 * project is 350 sequential reads, and reporting each one would be 350 store
 * writes for a row that can only ever show the last of them. Starting the clock
 * at construction also means a search that finishes inside one period — nearly
 * all of them — reports **nothing at all**, so the log stays as quiet as the
 * wait was short, with no threshold constant to guess at.
 *
 * The label is built by a thunk so the string is composed only when it is
 * actually going to be shown.
 */
function throttledProgress(
  onProgress: ((p: ToolProgress) => void) | undefined,
  everyMs: number,
): (make: () => ToolProgress) => void {
  if (!onProgress) return () => {};
  let last = Date.now();
  return (make) => {
    const now = Date.now();
    if (now - last < everyMs) return;
    last = now;
    onProgress(make());
  };
}

/** One search's progress line. Shown to the author, so it is translated. */
function searchProgress(done: number, total: number, hits: number): ToolProgress {
  return {
    label: hits
      ? i18n.t("ai.agent.progress.searchHits", {
          defaultValue: "{{done}}/{{total}} 个文件 · 命中 {{hits}} 处",
          done, total, hits,
        })
      : i18n.t("ai.agent.progress.search", {
          defaultValue: "{{done}}/{{total}} 个文件",
          done, total,
        }),
    ratio: total ? done / total : undefined,
  };
}

/** What a search left out because a folder note said `deprecated`. */
interface SkippedByNote {
  files: number;
  dirs: number;
}

function countSearchable(nodes: FileNode[]): number {
  let n = 0;
  for (const node of nodes) {
    n += node.is_dir ? countSearchable(node.children ?? []) : isSearchableFile(node.name) ? 1 : 0;
  }
  return n;
}

/**
 * Searchable files under a recursively-listed tree, depth-first — minus the
 * subtrees whose folder note says `deprecated`, which are counted instead
 * (the same fence `list_files` applies, folder-note-plan.md §3). `explicit`
 * is the folder the model asked for, searched whatever its note says.
 */
async function collectChapterFiles(
  nodes: FileNode[],
  dir: string,
  out: string[],
  skipped: SkippedByNote,
  explicit: boolean,
  snapshot?: WritingFileSnapshot,
): Promise<void> {
  if (!explicit && nodes.some((n) => !n.is_dir && isFolderNoteFile(n.name))) {
    const note = await readWritingFolderNote(dir, snapshot);
    if (note?.status === "deprecated") {
      skipped.dirs++;
      skipped.files += countSearchable(nodes);
      return;
    }
  }
  for (const n of nodes) {
    if (n.is_dir) await collectChapterFiles(n.children ?? [], n.path, out, skipped, false, snapshot);
    else if (isSearchableFile(n.name)) out.push(n.path);
  }
}

/**
 * One line's worth of context around a hit. Prose is often one paragraph per
 * line, so returning the whole line would blow the budget on a single hit —
 * window around the match instead, keeping enough on both sides to read.
 */
function snippetAround(line: string, at: number, matchLen: number): string {
  const trimmed = line.trim();
  if (trimmed.length <= SNIPPET_MAX) return trimmed;
  const pad = Math.max(20, Math.floor((SNIPPET_MAX - matchLen) / 2));
  const start = Math.max(0, at - pad);
  const end = Math.min(line.length, at + matchLen + pad);
  return (start > 0 ? "…" : "") + line.slice(start, end).trim() + (end < line.length ? "…" : "");
}

/**
 * Plain-text, case-insensitive search across the manuscript **and the
 * knowledge base**. Deliberately not regex: the query comes from a model, and
 * a pathological pattern would hang the UI thread with no way for the author
 * to interrupt it.
 *
 * ## Why the knowledge base is in here rather than in a tool of its own
 *
 * It was in neither. `read_dir_recursive` skips dotfiles, so `.ai-writer/lore/`
 * has never been visible to this scan — and there was no other content search
 * over it. "Which entry mentions the bronze key" was therefore answered by
 * `list_lore_entities` followed by `read_lore_entity` on candidate after
 * candidate: on a fifty-entry project, up to fifty rounds at ~15k of tool
 * schema each, to find something a scan finds in one.
 *
 * A second tool would have cost ~250 schema tokens on every round of every run
 * to say a second time what this one already says. One search, one mental
 * model — the way a coding agent has exactly one grep. What differs is the
 * *label*: a document block is headed by its path, a knowledge-base block by
 * `entity · file`, because those are the two arguments `edit_lore_file` takes.
 * Reporting a lore hit as a path would be reporting a coordinate no write tool
 * on that side accepts.
 *
 * Two things it deliberately does not do. It does not widen `read_file` —
 * that tool still refuses `.ai-writer` (a prompt-injected model reading
 * profile.json back to whoever planted the instruction), and a search returns
 * lines from files the model can already read whole by name. And it does not
 * cross the 取材范围 fence: a scan is automatic discovery, which is the one
 * thing the fence narrows, so the out-of-scope count is reported instead of
 * the entries themselves (lib/lore/collections).
 */
/**
 * Everything `search_text` needs beyond the query.
 *
 * An object rather than four more positional parameters: the tail of that list
 * was already `folder?, loreIndex?, loreScope?` and a call site passing them in
 * the wrong order still type-checks against `string | undefined`.
 */
interface SearchOptions {
  /** Narrow to one manuscript subtree — which also skips the knowledge base. */
  folder?: string;
  loreIndex?: LoreIndex;
  loreScope?: LoreScope;
  /** `ToolContext.onProgress` — see `throttledProgress` for the rate. */
  onProgress?: (p: ToolProgress) => void;
  writingFileSnapshot?: WritingFileSnapshot;
}

export async function searchWritingFiles(
  toolCallId: string,
  projectPath: string,
  query: string,
  opts: SearchOptions = {},
): Promise<ToolResult> {
  const { folder, loreIndex, loreScope } = opts;
  const q = (query ?? "").trim();
  if (!q) return { toolCallId, content: "Error: 'query' argument is required." };

  // The folder argument is model-controlled — reject `../` escapes and the
  // app's own .ai-writer data; relative and absolute spellings both resolve,
  // and the empty-projectPath guard lives in the check.
  const target = folder ? resolveWorkspacePath(projectPath, folder) : projectPath || null;
  if (!target) {
    return { toolCallId, content: "Error: Folder is outside the project (the app's .ai-writer data is off-limits)." };
  }

  const files: string[] = [];
  const skipped: SkippedByNote = { files: 0, dirs: 0 };
  try {
    await collectChapterFiles(await readDirRecursive(target), target, files, skipped, true, opts.writingFileSnapshot);
  } catch (e) {
    return { toolCallId, content: `Error searching: ${String(e)}` };
  }
  files.sort(naturalCompare);

  const scope = folder || "the project folder";
  const needle = q.toLowerCase();

  // `folder` narrows to a manuscript subtree, and asking for one subtree is
  // asking for that subtree only — so it skips the knowledge base rather than
  // silently ignoring the narrowing on one of the two sides.
  const scanLore = !!loreIndex && !folder;
  // Listed before either side is read, because the denominator has to exist
  // before the first `await` for the progress line to mean anything. Walking
  // the index costs nothing — it is already in memory.
  const loreFiles = scanLore ? scopedLoreFiles(loreIndex!, loreScope ?? null) : [];

  const docs = emptySection();
  const lore = emptySection();
  const total = files.length + loreFiles.length;
  const report = throttledProgress(opts.onProgress, PROGRESS_EVERY_MS);
  let done = 0;
  const tick = () => {
    done++;
    report(() => searchProgress(done, total, docs.total + lore.total));
  };

  for (const path of files) {
    let text: string;
    try {
      text = await readWritingText(path, opts.writingFileSnapshot);
    } catch {
      tick();
      continue; // unreadable file — skip rather than fail the whole search
    }
    scanText(docs, path, text, needle, SEARCH_MAX_PER_FILE, SEARCH_MAX_HITS);
    tick();
  }

  for (const f of loreFiles) {
    let text: string;
    try {
      text = await readEntityFile(f.dirPath, f.filename);
    } catch {
      tick();
      continue;
    }
    scanText(lore, `${f.name} · ${f.filename}${f.hidden ? " [hidden]" : ""}`, text, needle, LORE_MAX_PER_FILE, LORE_MAX_HITS);
    tick();
  }

  const hidden = scanLore ? outOfScopeCount(loreIndex!, loreScope ?? null) : 0;
  const fenceNote =
    (hidden > 0 && loreScope
      ? `\n\n(The knowledge-base scan was limited to ${scopeWhere(loreScope)}; ${hidden} further ` +
        `${hidden === 1 ? "entry is" : "entries are"} filed elsewhere and were not searched. You can still ` +
        "read one by name with read_lore_entity if the author asks for it.)"
      : "") +
    // Same shape as the knowledge-base fence: what was left out is counted,
    // and the way through (name the folder) is stated.
    (skipped.files > 0
      ? `\n\n(${skipped.files} document${skipped.files === 1 ? "" : "s"} in ${skipped.dirs} folder${skipped.dirs === 1 ? "" : "s"} marked deprecated in its index.md ${skipped.dirs === 1 ? "was" : "were"} not searched. ` +
        "Pass that folder as 'folder' to search it anyway.)"
      : "");

  if (docs.total + lore.total === 0) {
    const searched = scanLore
      ? `${docs.scanned} document${docs.scanned === 1 ? "" : "s"} and ${lore.scanned} knowledge-base file${lore.scanned === 1 ? "" : "s"} searched`
      : `${docs.scanned} file${docs.scanned === 1 ? "" : "s"} searched`;
    // Said here and nowhere else, because this is where the wrong conclusion
    // gets drawn: a folder-scoped miss is not evidence the project lacks it.
    const narrowed = folder
      ? " The knowledge base was not searched, because 'folder' narrowed this call to one subtree — search again without it to cover the whole project."
      : "";
    return {
      toolCallId,
      content:
        `No matches for "${q}" in ${scope} (${searched}). ` +
        "Matching is literal and case-insensitive — try a shorter or differently-worded phrase." +
        narrowed +
        fenceNote,
    };
  }

  const parts: string[] = [];

  if (docs.total > 0) {
    const { blocks, withContext } = renderSection(docs, q.length);
    parts.push(
      `${docs.total} matching line${docs.total === 1 ? "" : "s"} in ${docs.matched} document${docs.matched === 1 ? "" : "s"} ` +
        `for "${q}" (${docs.scanned} searched):` +
        (withContext ? `\n${CONTEXT_NOTE}` : "") +
        `\n\n${blocks.join("\n\n")}` +
        (docs.shown < docs.total
          ? `\n\n[... ${docs.total - docs.shown} more matching lines in documents not shown — narrow the query, or pass 'folder' to scope the search ...]`
          : ""),
    );
  }

  if (lore.total > 0) {
    const { blocks, withContext } = renderSection(lore, q.length);
    parts.push(
      `Knowledge base — ${lore.total} matching line${lore.total === 1 ? "" : "s"} in ${lore.matched} ` +
        `entry file${lore.matched === 1 ? "" : "s"} (${lore.scanned} searched). Each block is headed ` +
        `"entity · file": those are edit_lore_file's 'entity' and 'file' arguments — propose_edit does not reach these.` +
        (withContext ? `\n${CONTEXT_NOTE}` : "") +
        `\n\n${blocks.join("\n\n")}` +
        (lore.shown < lore.total
          ? `\n\n[... ${lore.total - lore.shown} more matching lines in the knowledge base not shown ...]`
          : ""),
    );
  }

  return { toolCallId, content: parts.join("\n\n") + fenceNote };
}
