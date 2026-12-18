/**
 * Tool implementations for the agent runtime.
 *
 * This module owns the *handlers* — reading lore, listing/reading project
 * files. Wire definitions and dispatch live in registry.ts; the loop that
 * drives calls lives in runtime.ts; the path-containment helpers that keep
 * model-controlled path arguments inside the project live in lib/paths.ts,
 * shared with the file-mutation actions in stores/projectStore.
 */

import { isChapterFile, naturalCompare } from "../context/outline";
import { isHtmlPath } from "../fs/images";
import { isPptxPath, readPptxSlides, type SlideRange } from "../fs/pptx";
import { convertExtOf } from "../import";
import { transcribeExtOf } from "../asr/formats";
import { htmlPageIndex, readHtmlSlideRange, splitHtmlSlides } from "../pptx/htmlSlides";
import { fileExists, readFile } from "../fs/fileio";
import { IMAGE_EXT_LIST, MAX_IMAGE_BYTES, isImagePath } from "../fs/images";
import { downscaleNote, imageForModel, type Downscaled } from "../image/normalize";
import { collectionViews, entityCollections, imageSlotChecklistText, isGalleryManifest, isHiddenFacetImageIsolated, isHiddenFacetIsolated, isPlainEntityFilename, outOfScopeCount, readEntityFile, scopeLoreIndex, slotChecklistText, UNGROUPED, type HiddenFacetAccess, type LoreEntity, type LoreIndex, type LoreScope } from "../lore";
import { findCategory, loreCategories } from "../profile/active";
import { categoryRef } from "../profile/model";
import {
  baseName,
  decodeLinkSegments,
  isPathWithin,
  isSamePath,
  isStrictDescendant,
  joinPath,
  resolveRelativePath,
  resolveWorkspacePath,
} from "../paths";
import { extractHeadings } from "../fs/markdown";
import { readDirRecursive, type FileNode } from "../project";
import { FOLDER_NOTE_FILE, isFolderNoteFile, parseFolderNote, readFolderNote, type FolderNote } from "../fs/folderNote";
import { numberLines } from "./lineEcho";
import type { ChangeRecord, PlanRecord, ToolProgress } from "./events";
import i18n from "../../i18n";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface WritingFileSnapshot {
  path: string;
  text: string;
}

function readWritingText(path: string, snapshot?: WritingFileSnapshot): Promise<string> {
  return snapshot && isSamePath(path, snapshot.path) ? Promise.resolve(snapshot.text) : readFile(path);
}

function readWritingFolderNote(dir: string, snapshot?: WritingFileSnapshot): Promise<FolderNote | null> {
  return snapshot && isSamePath(`${dir}/${FOLDER_NOTE_FILE}`, snapshot.path)
    ? Promise.resolve(parseFolderNote(snapshot.text)) : readFolderNote(dir);
}

export interface ToolResult {
  toolCallId: string;
  content: string;
  imageDataUrls?: string[];
  /**
   * What this call did to a file, for the execution log to show.
   *
   * Out of band from `content` on purpose: `content` is what the model reads
   * and every character of it is paid for on the next round, while this is for
   * the author's eyes only and never enters the conversation.
   */
  change?: ChangeRecord;
  /** `propose_lore_plan`, approved: the plan the ledger is built on. */
  plan?: PlanRecord;
  /** An approved write that went through under a standing grant. */
  autoApproved?: true;
}

// ─── Handlers ────────────────────────────────────────────────────────────────

/**
 * The lore index as the model sees it, narrowed to the author's 取材范围 when
 * one is set (see lib/lore/collections).
 *
 * The out-of-scope count is reported rather than hidden. A silently shortened
 * list reads as "this project has six entries", and the model then confidently
 * tells the author their character does not exist; the honest version lets it
 * say "there are others outside the current collection — name one and I can
 * still read it", which is exactly what the fence allows.
 */
export function formatLoreIndex(
  loreIndex: LoreIndex,
  scope?: LoreScope,
  declared?: readonly string[],
  isZh = false,
  /** Category notes — `<category>/index.md` summaries (`lib/lore/categoryNote`), keyed by id. */
  notes?: Readonly<Record<string, string>>,
): string {
  // Normalise away an empty array so `[]` never reads as an active fence.
  const active = scope && scope.length > 0 ? scope : null;
  const scoped = scopeLoreIndex(loreIndex, active);
  const hidden = outOfScopeCount(loreIndex, active);
  const where = active ? scopeWhere(active) : "";
  const fence = active
    ? `\n\n(The author has narrowed the working set to ${where}. ` +
      `${hidden} further ${hidden === 1 ? "entry is" : "entries are"} filed elsewhere and left out of this list — ` +
      `you can still read one by name if the author asks for it, but do not go looking through them on your own.)`
    : "";
  // 集合：先报有哪些，再在每条后面标它归在哪。没有集合的项目一个字都不多花。
  //
  // 这一段是**结果文本**、不是 schema——只在模型真的调用时计费，不吃每轮常驻的
  // 工具预算。而少了它，模型要归档就得先把条目一条条读一遍才知道现有的归档长什么
  // 样，那才是真的贵。
  //
  // 末尾那句「归集要在方案里写一条 collection 步骤」也在这里，而不是在
  // propose_lore_plan 的 schema 里，理由同上：它只对**有集合的项目**成立，而
  // schema 是每一轮都发的。位置也正好——模型是在这一份清单上决定方案长什么样的，
  // 而归集工具属于延迟组，方案里没有 collection 步骤就根本不下发（runtime.ts）。
  // 少了这句，一份只写了 entity 步骤的方案批准之后，模型才发现自己没有归集的手段。
  const views = collectionViews(loreIndex, [...(declared ?? [])]);
  const filed = views.length > 0;
  const catalogue = filed
    ? `Collections: ${views.map((v) => `${v.name} (${v.count})`).join(" · ")}` +
      `\nAn entry belongs to any number of them, or none. They are the author's own filing scheme — file into an existing one rather than inventing a name.` +
      `\nFiling happens through file_lore_entries, which is only loaded once the author approves a plan step whose \`target\` is 'collection' — so if this pass files anything, that step has to be in the plan you propose, alongside the entity steps. Creating an entry does NOT file it (a new entry joins only the collections of an active 取材范围).\n`
    : "";

  const lines: string[] = [];
  for (const [category, entities] of Object.entries(scoped)) {
    if (!entities.length) continue;
    // An orphan category — no enabled pack declares it (see lib/lore/categories).
    // Its entries read and edit like any other, but `create_lore_entity` and
    // `move_lore_entity` refuse it, so say so here rather than letting the model
    // discover it by having a call rejected. A declared category is rendered
    // through `categoryRef` — the author speaks the label, the tools take the
    // id, and this listing is the one place the model learns they are the same
    // thing (an id-only listing is how "characters" and a new 「人物」 end up
    // coexisting as duplicates).
    const cat = findCategory(category);
    const orphan = cat
      ? ""
      : "  (no enabled capability pack declares this category — you can read and edit these entries, but you cannot create or move entries into it)";
    // The category's own note, when the author (or the assistant) wrote one:
    // the one line that says what this category is *for*, which the id alone
    // never does for an orphan and only barely does for a declared one.
    const about = notes?.[category] ? ` — ${notes[category]}` : "";
    lines.push(`[${cat ? categoryRef(cat, isZh) : category}]${about}${orphan}`);
    for (const e of entities) {
      // 归属跟在名字后面，未归集的什么都不写——「没有方括号」就是未归集，比写一个
      // "(unfiled)" 便宜，而且让一眼扫下去哪些还没分家变得显眼。
      const cols = filed ? entityCollections(e) : [];
      const tag = cols.length > 0 ? ` [${cols.join(", ")}]` : "";
      lines.push(`  - ${e.name}${tag}: ${e.summary || "(no summary)"}`);
    }
  }

  // Declared-but-empty categories, rendered as one line rather than one header
  // each. Without it, a project whose entries have not reached the pack's
  // categories yet reads as "this project has no 人物 category" — which is
  // exactly the misread that makes the model propose creating a duplicate.
  // Suppressed under a 取材范围: a category emptied by the fence is not empty,
  // and the fence note already explains the narrowing.
  const empty = active
    ? []
    : loreCategories().filter((c) => !(scoped[c.id]?.length));
  const emptyNote = empty.length
    ? `\n\nCategories with no entries yet (valid targets for create_lore_entity / move_lore_entity): ${empty.map((c) => categoryRef(c, isZh)).join(", ")}.`
    : "";
  // Only worth a sentence when at least one id(label) pair actually rendered.
  const hasLabels =
    loreCategories().some((c) => categoryRef(c, isZh) !== c.id) &&
    (lines.length > 0 || empty.length > 0);
  const labelHint = hasLabels
    ? "\n(Categories read id(author-facing label) — category parameters take the id, never the label.)"
    : "";

  if (lines.length === 0) {
    if (active) return `No lore entities in ${where}.${fence}`;
    return `No lore entities found in this project.${emptyNote}${labelHint}`;
  }
  return catalogue + lines.join("\n") + emptyNote + labelHint + fence;
}

/**
 * The active 取材范围 as an English phrase for the fence note:
 *   ["小说A"]                     → the collection "小说A"
 *   ["小说A","共享设定"]           → the collections "小说A", "共享设定"
 *   ["小说A", UNGROUPED]          → the collection "小说A" (plus entries not filed in any collection)
 *   [UNGROUPED]                   → entries not filed in any collection
 */
function scopeWhere(scope: readonly string[]): string {
  const named = scope.filter((s) => s !== UNGROUPED);
  const unfiled = scope.includes(UNGROUPED);
  const list = named.map((s) => `"${s}"`).join(", ");
  const cols = named.length === 0
    ? ""
    : `the collection${named.length > 1 ? "s" : ""} ${list}`;
  if (cols && unfiled) return `${cols} (plus entries not filed in any collection)`;
  if (cols) return cols;
  return "entries not filed in any collection";
}

/** Case-insensitive entity lookup by name or alias across all categories. */
export function findEntityByName(loreIndex: LoreIndex, name: string): LoreEntity | undefined {
  const lower = name.toLowerCase();
  for (const entities of Object.values(loreIndex)) {
    const found = entities.find(
      (e) =>
        e.name.toLowerCase() === lower ||
        e.aliases?.some((a) => a.toLowerCase() === lower),
    );
    if (found) return found;
  }
  return undefined;
}

/** Flat "Name, Name, …" list for not-found error messages. */
export function allEntityNames(loreIndex: LoreIndex): string {
  return Object.values(loreIndex)
    .flat()
    .map((e) => e.name)
    .join(", ");
}

/**
 * Read an entity's text content (index.md + facets) plus a gallery listing of
 * its avatar/images by filename and description — never the binary images
 * themselves. A task that actually needs to see a specific picture calls
 * `read_lore_image` for it by name (see below); this keeps a routine lore
 * lookup from unconditionally paying to encode and transmit an entity's whole
 * gallery (previously: 5 images / ~35MB on one call, timing out — see the
 * 2026-07-31 trigger-keywords hang).
 */
/**
 * Total characters of entity text one call returns whole. Past it, the reply
 * degrades to index.md plus a per-file table — the `file` parameter is how the
 * rest is read, one file at a time, paged like `read_file`.
 *
 * Deliberately generous: everything-in-one-call is the round-efficient shape
 * and most entities fit. What this cap exists for is the eight-facet character
 * whose every casual lookup was paying tens of thousands of characters — the
 * exact case edit-loop-plan.md §14 records.
 */
const ENTITY_MAX_CHARS = 10_000;

/**
 * Denominator of a cursor's fractional part: `57.0002` is line 57 from its
 * third page. Four decimals addresses 40 MB of one line, which is far past
 * anything the file reader hands back whole.
 */
const PART_SCALE = 10_000;

/**
 * The exact literal a caller passes back as `start_line`.
 *
 * Always produced here and copied back by the model, never composed by it —
 * the same contract `start_line=21` has had all along.
 */
function pageCursor(line: number, part: number): string {
  return part === 0 ? String(line) : `${line}.${String(part).padStart(4, "0")}`;
}

/** How many pages one line occupies. */
function partsOf(len: number): number {
  return Math.max(1, Math.ceil(len / READ_MAX_CHARS));
}

/**
 * Page `raw` by whole lines from `from`, under `READ_MAX_CHARS` — THE paging
 * implementation, not a copy of one: `read_file` (readWritingFile) and the
 * lore paths both run this loop, so "read the rest with start_line=N" means
 * one thing everywhere and a tuning of the budget, the first-line-overflow
 * rule or the trailer wording cannot fork between tools. The first line is
 * always taken even when it alone exceeds the budget — otherwise a file
 * written as one long paragraph per line would return nothing at all.
 *
 * **A line longer than the budget is paged too**, by the fractional part of
 * `from`: `57.0001` is line 57 continuing from its 4001st character. Before
 * this, an over-long line was cut and the model was told only *that* it had
 * been cut — no coordinate to continue from, and the whole-line continuation
 * note was gated on there being a further line at all. So the tail of a long
 * line was unreachable, and a file that is ONE long line (a minified page, a
 * saved web page, an exported report) could not be read past its first 4000
 * characters. The model would then `rewrite_lines` a line it had only half
 * read, which is silent truncation of the rest.
 *
 * The cursor rides in `start_line` rather than in a new parameter because the
 * schema is re-sent every round and the read tier has 28 tokens of headroom
 * (`agentToolBudget.test.ts`); `start_line` is already `type: number` and
 * every call site passes the model's value straight through, so one change
 * here reaches all four readers and costs nothing per round. Full account,
 * including the rejected `start_char` parameter:
 * `docs/feature/agent/html-read-edit-plan.md` §6 / D5.
 *
 * The gutter is untouched (`numberLines`): a long line's tail carries no
 * newline, so it occupies exactly one numbered row — its own — and whole
 * lines packed after it number on from there. Today's *first* page of a long
 * line is already such a fragment, so a continuation page that looked
 * different would be the odd one out. "This is not the whole line" is said in
 * the notes, which is the last thing read before anything is quoted back.
 */
export function pageLines(raw: string, from: number): {
  body: string;
  from: number;
  to: number;
  total: number;
  /** start === 1 && to === total && nothing cut — callers skip their maps on it. */
  whole: boolean;
  /** The literal for the next call, or null at the end of the file. */
  next: string | null;
  /** This page begins and/or ends inside a line rather than on its boundaries. */
  partial: boolean;
  notes: string[];
} | { error: string } {
  const lines = raw.split(/\r?\n/);
  const cursor = Number.isFinite(from) ? from : 1;
  const start = Math.max(1, Math.floor(cursor));
  if (start > lines.length) {
    return { error: `start_line ${start} is past the end of the file, which has ${lines.length} line(s).` };
  }

  const first = lines[start - 1];
  const part = cursor > start ? Math.round((cursor - start) * PART_SCALE) : 0;
  const skip = part * READ_MAX_CHARS;
  if (part > 0 && skip >= first.length) {
    // An invented cursor is answered with the right one. Naming the literal
    // rather than the rule is this file's house style for a refusal — the
    // model's next call lands, instead of spending a round on a second guess.
    const parts = partsOf(first.length);
    const fix =
      parts === 1
        ? `Line ${start} fits in one page — pass start_line=${start}.`
        : `Its last page is start_line=${pageCursor(start, parts - 1)}.`;
    return {
      error:
        `start_line ${from} is past the end of line ${start}, which is ${first.length} character(s) long` +
        `${parts === 1 ? "" : ` (${parts} pages)`}. ${fix}`,
    };
  }

  const remaining = first.length - skip;
  const cutMidLine = remaining > READ_MAX_CHARS;

  let body: string;
  let to = start;
  if (cutMidLine) {
    body = first.slice(skip, skip + READ_MAX_CHARS);
  } else {
    // The rest of the starting line fits; whole lines are packed after it
    // under what is left of the budget. With part === 0 this is byte for byte
    // the loop that was here before.
    let taken = 1;
    let chars = remaining + 1;
    for (let i = start; i < lines.length; i++) {
      const cost = lines[i].length + 1;
      if (chars + cost > READ_MAX_CHARS) break;
      chars += cost;
      taken++;
    }
    to = start + taken - 1;
    body = [first.slice(skip), ...lines.slice(start, to)].join("\n");
  }

  const partial = part > 0 || cutMidLine;
  const whole = part === 0 && start === 1 && to === lines.length && !cutMidLine;
  const shownOfFirst = cutMidLine ? READ_MAX_CHARS : remaining;
  const notes = [
    whole
      ? `whole file, ${lines.length} line${lines.length === 1 ? "" : "s"}`
      : `lines ${start}-${to} of ${lines.length} shown` +
        (partial
          ? ` (line ${start}, characters ${skip + 1}-${skip + shownOfFirst} of ${first.length})`
          : ""),
  ];

  let next: string | null;
  if (cutMidLine) {
    const parts = partsOf(first.length);
    next = part + 1 < PART_SCALE ? pageCursor(start, part + 1) : null;
    notes.push(
      next === null
        ? `line ${start} was cut mid-line and is too long to address further`
        : `cut mid-line — pass start_line=${next} to continue INSIDE line ${start}: the digits ` +
          `after the dot are a position within that line, not a line number. ${parts - part - 1} ` +
          `more page(s) finish it (${next} … ${pageCursor(start, parts - 1)}), and they can all ` +
          "be requested in the same round",
    );
  } else {
    next = to < lines.length ? String(to + 1) : null;
    // The "in one round" half is the expensive one to leave unsaid. Paging reads
    // as a sequence, so a model treats page N+1 as waiting on page N and spends a
    // round — and the whole tool schema — on each one; reading a long document
    // through therefore costs more in schema than the document is worth. They are
    // in fact independent calls the runtime runs concurrently
    // (`partitionParallelSegments`). Said here rather than only in the system
    // instruction because this is where it applies, and by the time the model is
    // reading this trailer the instruction is thousands of tokens upstream (D1).
    if (next !== null) {
      notes.push(
        `pass start_line=${next} to continue — several pages can be requested in the same round, they do not wait on each other`,
      );
    }
  }

  return { body: numberLines(body, start), from: start, to, total: lines.length, whole, next, partial, notes };
}

/**
 * The one sentence that makes the numbers usable: they are the coordinates
 * every lore tool on this side speaks (search_text's hits, edit_lore_file's
 * refusals and receipts, rewrite_lore_lines' range).
 *
 * `rewrite_lore_lines` is named only when the running toolset actually holds
 * it (the registry passes that in via ctx.allowedTools). Eight presets carry
 * read_lore_entity without any lore write tool — continue, the lore modals,
 * the writer, roleplay, the orchestrator tier — and a trailer advertising a
 * tool the run cannot call steers the model into an unknown-tool round; on
 * the assist preset the tool is deferred, so even there the name is honest
 * only after a plan loads its group.
 */
function loreGutterNote(canRewrite: boolean): string {
  return (
    "line numbers count from the top of each FILE, frontmatter included — they are " +
    (canRewrite
      ? "what rewrite_lore_lines takes"
      : "the coordinates the lore tools speak") +
    ", and the number before each tab is never part of the content"
  );
}

/**
 * Who can open one of the gallery's pictures on this run: this model with
 * `read_lore_image`, the vision subagent through `delegate`, or nobody.
 *
 * A three-way instead of the `multimodal` boolean it replaces, because with a
 * vision subagent live that boolean is **the wrong model's** property — and
 * both of its answers were then wrong in the same run: it strips
 * `read_lore_image`, so "call read_lore_image" names a tool that is gone, and
 * a text-only main model behind it printed "text descriptions only" about
 * pictures that were, in fact, readable. Decided by `galleryViewer` in the
 * registry, where `allowedTools` is.
 */
export type GalleryViewer = "here" | "delegate" | "none";

function stateGroupNote(entity: LoreEntity, file: string): string {
  const id = entity.facets?.find((facet) => facet.file === file)?.group;
  if (!id) return "";
  const group = entity.stateGroups?.find((item) => item.id === id);
  return group
    ? ` [state group: ${id} · ${group.name} · ${group.description}]`
    : ` [state group: ${id}]`;
}

function hiddenFacetNote(entity: LoreEntity, file: string): string {
  const facet = entity.facets?.find((f) => f.file === file);
  if (!facet?.hidden) return "";
  return facet.hiddenNote ? ` [hidden · ${facet.hiddenNote}]` : " [hidden]";
}

export async function readLoreEntity(
  toolCallId: string,
  name: string,
  loreIndex: LoreIndex,
  imageViewer: GalleryViewer,
  file?: string,
  startLine?: number,
  canRewrite = false,
  hiddenAccess?: HiddenFacetAccess,
): Promise<ToolResult> {
  const found = findEntityByName(loreIndex, name);

  if (!found) {
    return {
      toolCallId,
      content: `Entity "${name}" not found. Available: ${allEntityNames(loreIndex) || "none"}`,
    };
  }

  if (file) return readEntitySingleFile(toolCallId, found, file, startLine, canRewrite, hiddenAccess);

  const isolatedFiles = new Set(
    (found.facets ?? [])
      .filter((f) => isHiddenFacetIsolated(found.dirPath, f, hiddenAccess))
      .map((f) => f.file),
  );
  const filenames = (found.mdFiles?.length ? found.mdFiles : ["index.md"])
    .filter((f) => !isolatedFiles.has(f));
  const contents = new Map<string, string>();
  for (const filename of filenames) {
    if (filename === "images.md") continue; // surfaced separately as the gallery block
    try {
      contents.set(filename, await readEntityFile(found.dirPath, filename));
    } catch {
      // skip unreadable files silently
    }
  }

  const parts: string[] = [];
  const total = [...contents.values()].reduce((n, c) => n + c.length, 0);
  if (total > ENTITY_MAX_CHARS) {
    // Too much to hand over whole. index.md — the entry's core — still comes
    // back (paged), and the facets become a table the model can read the way
    // it reads a folder: pick the one file the task needs and ask for it by
    // name. Without this shape an eight-facet character cost tens of thousands
    // of characters on every casual lookup (edit-loop-plan.md §14), and the
    // alternative shape — always one file per call — would cost a round per
    // facet on the entities that DO fit, which is the wrong trade on this
    // codebase's own metric (§1: a round is the expensive thing).
    const index = contents.get("index.md");
    if (index !== undefined) {
      const page = pageLines(index, 1);
      if (!("error" in page)) {
        parts.push(`=== index.md ===\n${page.body}\n\n[... ${page.notes.join("; ")} ...]`);
      }
    }
    const rows = [...contents.entries()]
      .filter(([f]) => f !== "index.md")
      .map(([f, c]) => {
        const title = (found.facets ?? []).find((x) => x.file === f)?.title;
        return `- ${f}: ${title ? `"${title}", ` : ""}${c.split(/\r?\n/).length} lines, ${c.length} chars${stateGroupNote(found, f)}${hiddenFacetNote(found, f)}`;
      });
    parts.push(
      `=== other files === (this entry is ${total} chars in all — too large to return whole; ` +
        `call read_lore_entity(entity: "${found.name}", file: ...) for the one you need)\n` +
        rows.join("\n"),
    );
  } else {
    for (const [filename, content] of contents) {
      parts.push(`=== ${filename} ===${stateGroupNote(found, filename)}${hiddenFacetNote(found, filename)}\n${numberLines(content, 1)}`);
    }
  }

  const galleryLines: string[] = [];
  if (found.avatarPath) {
    const fname = baseName(found.avatarPath) || "avatar";
    galleryLines.push(`- ${fname}: (avatar)`);
  }
  for (const img of found.images) {
    if (isHiddenFacetImageIsolated(found, img, hiddenAccess)) continue;
    const slot = img.slot ? ` [slot: ${img.slot}]` : "";
    galleryLines.push(`- ${img.file}: ${img.desc || "(no description)"}${slot}`);
  }
  if (galleryLines.length) {
    // The folder comes with the listing, because the listing is filenames and
    // a filename is not enough to *show* one of these to the author: the chat
    // resolves a picture link against the project root and inlines it only if
    // it lands inside the project (lib/agent/chatImages), so a bare filename
    // resolves to nothing and renders as an empty box. Once in the header, not
    // once per line — they are all files in the same directory.
    const where = `they are files in ${found.dirPath}, and embedding one in a reply needs that full path`;
    // Three viewers, one sentence each. The delegate arm spells the whole call
    // out because its argument is the one thing this listing does not otherwise
    // hand over in usable form: `references` wants a full path, and the lines
    // below are bare filenames.
    const how =
      imageViewer === "here"
        ? `descriptions; call read_lore_image(entity: "${name}", file: ...) to view one`
        : imageViewer === "delegate"
        ? "descriptions; the vision subagent reads pictures on this run — "
          + `delegate(kind: "vision", references: ["${found.dirPath}/<filename>"]) to have one described`
        : "text descriptions only — nothing on this run can view a picture";
    const header = `=== images === (${how}; ${where})`;
    parts.push(`${header}\n${galleryLines.join("\n")}`);
  }

  // The category's type schema, with what currently covers each slot. The facet
  // files above already show their own `slot:` frontmatter; what they cannot show
  // is which slots exist and which are still empty — and that is exactly what
  // `update_facet_meta`'s `slot` argument needs. Empty for a category with no
  // schema, which is a normal state and prints nothing at all. Image slots get
  // the same treatment: they are what `update_lore_image` / `generate_image`'s
  // `slot` argument names.
  const checklistEntity = hiddenAccess
    ? {
        ...found,
        facets: (found.facets ?? []).filter((f) => !isHiddenFacetIsolated(found.dirPath, f, hiddenAccess)),
        images: found.images.filter((img) => !isHiddenFacetImageIsolated(found, img, hiddenAccess)),
      }
    : found;
  const checklist = slotChecklistText(checklistEntity);
  if (checklist) parts.push(`=== facet slots ===\n${checklist}`);
  const imageChecklist = imageSlotChecklistText(checklistEntity);
  if (imageChecklist) parts.push(`=== image slots ===\n${imageChecklist}`);

  if (parts.length === 0) return { toolCallId, content: "(no content)" };
  return { toolCallId, content: `${parts.join("\n\n")}\n\n[... ${loreGutterNote(canRewrite)} ...]` };
}

/**
 * One file of an entity, paged — how a big entry is read past the table, and
 * how a targeted lookup skips paying for the facets it does not need.
 */
async function readEntitySingleFile(
  toolCallId: string,
  found: LoreEntity,
  file: string,
  startLine?: number,
  canRewrite = false,
  hiddenAccess?: HiddenFacetAccess,
): Promise<ToolResult> {
  const wanted = file.trim();
  const visibleMd = (found.mdFiles ?? []).filter((f) => {
    if (isGalleryManifest(f)) return false;
    const facet = (found.facets ?? []).find((x) => x.file === f);
    return !facet || !isHiddenFacetIsolated(found.dirPath, facet, hiddenAccess);
  });
  if (!isPlainEntityFilename(wanted)) {
    const files = visibleMd.join(", ") || "index.md";
    return {
      toolCallId,
      content: `Error: 'file' must be a plain .md filename inside the entity directory (no paths). Files on entity "${found.name}": ${files}.`,
    };
  }
  if (isGalleryManifest(wanted)) {
    return {
      toolCallId,
      content:
        "Error: images.md is the gallery's manifest, not prose — the gallery is already listed in the entity view, and a specific picture is read with read_lore_image.",
    };
  }
  const wantedFacet = (found.facets ?? []).find((f) => f.file.toLowerCase() === wanted.toLowerCase());
  if (wantedFacet && isHiddenFacetIsolated(found.dirPath, wantedFacet, hiddenAccess)) {
    const files = visibleMd.join(", ") || "index.md";
    return {
      toolCallId,
      content: `Error: "${wanted}" does not exist on entity "${found.name}". Its files: ${files}.`,
    };
  }
  let raw: string;
  try {
    raw = await readEntityFile(found.dirPath, wanted);
  } catch {
    const files = visibleMd.join(", ") || "index.md";
    return {
      toolCallId,
      content: `Error: "${wanted}" does not exist on entity "${found.name}". Its files: ${files}.`,
    };
  }
  const page = pageLines(raw, startLine ?? 1);
  if ("error" in page) return { toolCallId, content: `Error: ${page.error}` };
  const note = `${stateGroupNote(found, wanted)}${hiddenFacetNote(found, wanted)}`;
  return {
    toolCallId,
    content:
      `=== ${wanted} ===${note}\n${page.body}\n\n[... ${page.notes.join("; ")}; ${loreGutterNote(canRewrite)} ...]`,
  };
}

/** Fetch one specific image from an entity's gallery (or its avatar) as
 *  visual input — the on-demand counterpart to read_lore_entity's
 *  text-only gallery listing. */
export async function readLoreImage(
  toolCallId: string,
  name: string,
  file: string,
  loreIndex: LoreIndex,
  multimodal: boolean,
  hiddenAccess?: HiddenFacetAccess,
): Promise<ToolResult> {
  if (!multimodal) {
    return { toolCallId, content: "Error: the active model is text-only and cannot accept images." };
  }

  const found = findEntityByName(loreIndex, name);
  if (!found) {
    return {
      toolCallId,
      content: `Entity "${name}" not found. Available: ${allEntityNames(loreIndex) || "none"}`,
    };
  }

  const avatarName = found.avatarPath ? baseName(found.avatarPath) : undefined;
  const wantLower = file.trim().toLowerCase();
  const matchedImg = found.images.find((i) => i.file.toLowerCase() === wantLower);
  const isolatedImg = matchedImg && isHiddenFacetImageIsolated(found, matchedImg, hiddenAccess);
  const path = avatarName && avatarName.toLowerCase() === wantLower
    ? found.avatarPath
    : (!isolatedImg ? matchedImg?.absPath : undefined);

  if (!path) {
    const available = [
      ...(avatarName ? [avatarName] : []),
      ...found.images.filter((i) => !isHiddenFacetImageIsolated(found, i, hiddenAccess)).map((i) => i.file),
    ].join(", ") || "none";
    return { toolCallId, content: `Image "${file}" not found on "${name}". Available: ${available}` };
  }

  try {
    const { dataUrl, bytes, downscaled } = await imageForModel(path);
    if (bytes.length > MAX_IMAGE_BYTES) return { toolCallId, content: tooLargeError(file, bytes.length) };
    return {
      toolCallId,
      content: `Image "${file}" from ${name}.${shrunkNote(downscaled)}`,
      imageDataUrls: [dataUrl],
    };
  } catch (e) {
    return { toolCallId, content: `Error reading "${file}": ${String(e)}` };
  }
}

function tooLargeError(label: string, bytes: number): string {
  return `Error: "${label}" is too large to attach (${(bytes / 1024 / 1024).toFixed(1)}MB, limit ${MAX_IMAGE_BYTES / 1024 / 1024}MB).`;
}

/**
 * Told to the model, not just to the author: a picture that arrived downscaled
 * is one whose fine print may no longer be legible, and a model that reads a
 * blurred label confidently is worse than one that says it cannot.
 */
export function shrunkNote(downscaled: Downscaled | undefined): string {
  return downscaled ? ` Downscaled to fit the size limit (${downscaleNote(downscaled)}).` : "";
}

/**
 * A markdown link's path, percent-decoding each segment.
 *
 * `imageMarkdown` (lib/image/assets) writes illustration links encoded, so the
 * link the model reads out of a chapter is `assets/%E7%AC%AC%E4%B8%89%E7%AB%A0/img-1.png`
 * — which names no file on disk. Tried *after* the path as given, since a
 * filename may legitimately contain a `%`.
 */
const decodeLinkPath = decodeLinkSegments;

/** What `loadProjectImage` hands back for a picture that resolved and loaded. */
interface LoadedProjectImage {
  /** `data:<mime>;base64,…`, already re-encoded smaller if the picture was over the ceilings. */
  dataUrl: string;
  /** Filename, for the caption the model reads. */
  name: string;
  /** The absolute path the picture was read from — the spelling that won. */
  path: string;
  downscaled: Downscaled | undefined;
}

/**
 * Resolve a model-supplied image path against the project and read it for a
 * model: the whole of `read_image` except the tool-result envelope, so that a
 * caller which attaches a picture to a request *before* any tool round — the
 * vision delegation — resolves paths by exactly the rules the tool would.
 * Errors come back as the text the tool would answer with, `Error:` prefix
 * included, since the delegation relays them to the same reader.
 */
export async function loadProjectImage(
  projectPath: string,
  rawPath: string,
  loreIndex?: LoreIndex,
  hiddenAccess?: HiddenFacetAccess,
): Promise<LoadedProjectImage | { error: string }> {
  // Containment is a prefix test, and every absolute path is inside the empty
  // prefix — so a surface that runs the loop without a project (the lore
  // generator passes "") would turn this into "read any image on the disk".
  // The registry's door now refuses every non-`projectFree` tool for this same
  // reason; this stays because the hazard it names is this function's own, and
  // because it answers with what *this* tool should say.
  if (!projectPath) {
    return { error: "Error: no project is open — do not call this tool here." };
  }
  const wanted = rawPath.trim();
  if (!wanted) return { error: "Error: 'path' argument is required." };

  // Relative paths resolve against the project root — `resolveRelativePath`
  // returns an absolute one unchanged, so both spellings go through one call.
  const candidates = [...new Set([wanted, decodeLinkPath(wanted)])]
    .map((p) => resolveRelativePath(projectPath, p));

  if (!candidates.some(isImagePath)) {
    return {
      error: `Error: "${wanted}" is not an image (expected one of: ${IMAGE_EXT_LIST}). Text files are read with read_file.`,
    };
  }
  const inside = candidates.filter((p) => isPathWithin(projectPath, p));
  if (!inside.length) {
    return { error: "Error: Path is outside the project folder." };
  }

  let path: string | null = null;
  for (const p of inside) {
    if (await fileExists(p)) { path = p; break; }
  }
  if (!path) {
    return {
      // Says how to build a correct path rather than just refusing: the two
      // ways to reach an image differ, and a bare "not found" leaves the model
      // retrying the same wrong spelling.
      error: `Error: no image at "${inside[0]}". Absolute paths come from list_files (its folder line + "/" + the filename); a link written inside a document — ![](assets/…) — is relative to that document's own folder, so join the two.`,
    };
  }
  if (loreIndex && hiddenAccess) {
    for (const entity of Object.values(loreIndex).flat()) {
      const matchedImg = entity.images.find((img) => isSamePath(img.absPath, path));
      if (matchedImg && isHiddenFacetImageIsolated(entity, matchedImg, hiddenAccess)) {
        return {
          error: `Error: no image at "${inside[0]}". Absolute paths come from list_files (its folder line + "/" + the filename); a link written inside a document — ![](assets/…) — is relative to that document's own folder, so join the two.`,
        };
      }
    }
  }

  try {
    const { dataUrl, bytes, downscaled } = await imageForModel(path);
    const name = baseName(path) || path;
    if (bytes.length > MAX_IMAGE_BYTES) return { error: tooLargeError(name, bytes.length) };
    return { dataUrl, name, path, downscaled };
  } catch (e) {
    return { error: `Error reading "${path}": ${String(e)}` };
  }
}

/**
 * View any image in the project as visual input — the counterpart to
 * `read_lore_image`, for pictures that don't belong to a lore entity: a
 * chapter's illustrations under its sibling `assets/`, and whatever reference
 * art the author keeps in the project folder.
 *
 * Containment is against the whole **project**, `.ai-writer` included — wider
 * than `read_file`. That tool excludes `.ai-writer` because a model tricked
 * into calling it could read `profile.json` or the lore's text back to
 * whoever planted the instruction; an image tool can't — it decodes one file,
 * by extension, into pixels the model looks at, and lore gallery images live
 * under `.ai-writer/lore/` where this tool must still reach them. Traversal
 * outside the project is still refused.
 */
export async function readProjectImage(
  toolCallId: string,
  rawPath: string,
  projectPath: string,
  multimodal: boolean,
  loreIndex?: LoreIndex,
  hiddenAccess?: HiddenFacetAccess,
): Promise<ToolResult> {
  if (!multimodal) {
    return { toolCallId, content: "Error: the active model is text-only and cannot accept images." };
  }
  const loaded = await loadProjectImage(projectPath, rawPath, loreIndex, hiddenAccess);
  if ("error" in loaded) return { toolCallId, content: loaded.error };
  return {
    toolCallId,
    content: `Image "${loaded.name}" from ${loaded.path}.${shrunkNote(loaded.downscaled)}`,
    imageDataUrls: [loaded.dataUrl],
  };
}

/** Ceiling on how many files one listing reports, before it starts omitting. */
const LIST_MAX_FILES = 300;

interface DirListing {
  /** Absolute directory path — the prefix its filenames join onto. */
  dir: string;
  files: string[];
  /** The folder's own `index.md`, when it has one (`lib/fs/folderNote`). */
  note: FolderNote | null;
  /**
   * A `deprecated` folder the listing did not expand: `files` is empty and
   * `hidden` counts what it left out. False for the same folder when the model
   * asked for it by name — then it is listed like any other.
   */
  collapsed: boolean;
  /**
   * Files a collapsed folder's subtree holds besides the note itself — the
   * note was read and quoted, so it is not "not listed".
   */
  hidden: number;
}

/** Every file in a subtree except the folder's own note — what a stub line reports. */
function countFiles(nodes: FileNode[], top = true): number {
  let n = 0;
  for (const node of nodes) {
    if (node.is_dir) n += countFiles(node.children ?? [], false);
    else if (!(top && isFolderNoteFile(node.name))) n++;
  }
  return n;
}

/**
 * Flatten a recursive tree into one listing per directory, parents before
 * children and each level in natural order. Empty directories are kept: a
 * volume folder with no chapters yet is information, not noise.
 *
 * A folder whose note says `status: deprecated` is not expanded — its line
 * stays, with the note and a count of what it holds, so the listing never
 * silently shrinks. `explicit` is the folder the model *asked* for: that one is
 * always expanded, whatever its note says, because naming it is the explicit
 * reference the fence lets through (folder-note-plan.md §3).
 */
async function collectListings(
  nodes: FileNode[],
  dir: string,
  out: DirListing[],
  explicit: boolean,
  snapshot?: WritingFileSnapshot,
): Promise<void> {
  const files = nodes.filter((n) => !n.is_dir).map((n) => n.name);
  const note = files.some(isFolderNoteFile) ? await readWritingFolderNote(dir, snapshot) : null;
  if (note?.status === "deprecated" && !explicit) {
    out.push({ dir, files: [], note, collapsed: true, hidden: countFiles(nodes) });
    return;
  }
  files.sort(naturalCompare);
  out.push({ dir, files, note, collapsed: false, hidden: 0 });

  const subdirs = nodes.filter((n) => n.is_dir);
  subdirs.sort((a, b) => naturalCompare(a.name, b.name));
  for (const sub of subdirs) await collectListings(sub.children ?? [], sub.path, out, false, snapshot);
}

/**
 * The note's line under a folder's path — the one place the model learns what
 * the author said about the folder, at the moment it is looking at it.
 */
function noteLine(listing: DirListing): string {
  const { note, hidden, collapsed } = listing;
  if (!note) return "";
  if (note.status === "deprecated") {
    const what = note.summary ?? "no description";
    // The way through is only worth saying when something was left out — a
    // folder the model asked for by name is already listed in full below.
    if (!collapsed) return `  (index.md: deprecated — ${what})`;
    if (hidden === 0) return `  (index.md: deprecated — ${what} · nothing else here)`;
    return `  (index.md: deprecated — ${what} · ${hidden} file${hidden === 1 ? "" : "s"} here not listed; ` +
      "read_file still opens any of them by path, and passing this folder as 'folder' lists it anyway)";
  }
  if (note.status === "draft") return `  (index.md: draft — ${note.summary ?? "no description"})`;
  return note.summary ? `  (index.md: ${note.summary})` : "";
}

/**
 * List the project's document tree, recursively.
 *
 * Grouped as `ls -R` does — absolute directory path, then its filenames
 * indented — rather than one absolute path per line: repeating a long project
 * prefix on every one of several hundred chapters costs more context than the
 * listing itself is worth.
 *
 * `.ai-writer/` never appears: the tree comes from `readDirRecursive`, whose
 * Rust side skips dotfiles, and the model-controlled `folder` argument is
 * refused by `isWorkspacePath` if it points inside it.
 */
export async function listWritingFiles(
  toolCallId: string,
  projectPath: string,
  folder?: string,
  writingFileSnapshot?: WritingFileSnapshot,
): Promise<ToolResult> {
  // The folder argument is model-controlled — reject `../` escapes and the
  // app's own .ai-writer data; relative and absolute spellings both resolve,
  // and the empty-projectPath guard lives in the check.
  const target = folder ? resolveWorkspacePath(projectPath, folder) : projectPath || null;
  if (!target) {
    return { toolCallId, content: "Error: Folder is outside the project (the app's .ai-writer data is off-limits)." };
  }

  const scope = folder || "the project folder";
  let listings: DirListing[];
  try {
    listings = [];
    await collectListings(await readDirRecursive(target), target, listings, true, writingFileSnapshot);
  } catch (e) {
    return { toolCallId, content: `Error listing files: ${String(e)}` };
  }

  const totalFiles = listings.reduce((n, l) => n + l.files.length, 0);
  const hiddenFiles = listings.reduce((n, l) => n + l.hidden, 0);
  const hiddenDirs = listings.filter((l) => l.hidden > 0).length;
  // A collapsed folder with nothing but its note is still a folder the model
  // should hear about, so "no files" needs the notes to be absent too.
  if (totalFiles === 0 && hiddenFiles === 0 && listings.every((l) => !l.note)) {
    return { toolCallId, content: `No files found in ${scope}.` };
  }

  const blocks: string[] = [];
  let shown = 0;
  for (const listing of listings) {
    const { dir, files } = listing;
    const room = Math.max(0, LIST_MAX_FILES - shown);
    const visible = files.slice(0, room);
    shown += visible.length;
    const omitted = files.length - visible.length;
    const body = visible.length
      ? visible.map((f) => `  ${f}`).join("\n")
      : omitted > 0 || listing.collapsed
        ? ""
        : "  (empty)";
    blocks.push(
      [dir, noteLine(listing), body, omitted > 0 ? `  [... ${omitted} more file(s) here ...]` : ""]
        .filter(Boolean)
        .join("\n"),
    );
  }

  const dirCount = listings.length;
  const header =
    `${totalFiles} file${totalFiles === 1 ? "" : "s"} in ${dirCount} folder${dirCount === 1 ? "" : "s"} under ${scope} ` +
    "(a file's full path is its folder line + \"/\" + its filename):";
  const trailer =
    shown < totalFiles
      ? `\n\n[... ${totalFiles - shown} file(s) not shown — pass 'folder' to list one volume at a time ...]`
      : "";
  // Reported, not hidden: a listing that quietly lost three folders reads as
  // "the project has no old drafts", and the model then tells the author so.
  const fence =
    hiddenFiles > 0
      ? `\n\n[${hiddenFiles} file${hiddenFiles === 1 ? "" : "s"} in ${hiddenDirs} folder${hiddenDirs === 1 ? "" : "s"} marked deprecated in its index.md ${hiddenDirs === 1 ? "was" : "were"} not listed — those folders are not consulted unless the author points at them.]`
      : "";
  return { toolCallId, content: `${header}\n\n${blocks.join("\n")}${trailer}${fence}` };
}

// ─── search_text ─────────────────────────────────────────────────────────────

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

/** Characters one read_file call may return, before it pages. */
const READ_MAX_CHARS = 4000;

/** Headings a document needs before an index of them earns its tokens. */
const INDEX_MIN_HEADINGS = 2;

/** Longest index emitted; a document with more headings than this is summarised. */
const INDEX_MAX_ROWS = 60;

/**
 * The document's headings and the lines they sit on — read_file's answer to
 * "where is the part I want", and the exact counterpart of `read_slides`'
 * deck index.
 *
 * Rides along on a paged response rather than being asked for (no parameter —
 * docs/feature/agent/edit-loop-plan.md §D2): it costs nothing to compute (the
 * file is already in hand), the model needs it precisely when the response
 * could not carry the whole file, and a parameter would mean spending one
 * round to ask and another to read. Without it, "rewrite the 风险 section" of
 * a 900-line document begins with paging 4000 characters at a time until that
 * section goes by.
 *
 * No file-type test is needed: the pattern is a markdown ATX heading, so a
 * .txt without headings and an .html page both simply produce nothing — and an
 * .html deck has `read_slides`' index instead, which divides it the way the
 * exporter does.
 */
export function headingIndex(text: string): string {
  const headings = extractHeadings(text);
  if (headings.length < INDEX_MIN_HEADINGS) return "";

  const shown = headings.slice(0, INDEX_MAX_ROWS);
  const rows = shown.map(
    // `line` is a 0-based index; every line number the model is given is 1-based.
    (h) => `${"  ".repeat(Math.max(0, h.level - 1))}L${h.line + 1}  ${h.text}`,
  );
  const omitted = headings.length - shown.length;
  return [
    "Headings in this file — rewrite_lines takes these line numbers, so a section can be " +
      "named without paging to it:",
    ...rows,
    omitted > 0 ? `[... ${omitted} more heading(s) further down ...]` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Characters of a paragraph's opening kept in the map. */
const PARAGRAPH_PREVIEW_CHARS = 24;

/**
 * The document's paragraphs and the lines they start on — the map for a file
 * that `headingIndex` cannot map.
 *
 * It exists because of an exact blind spot. The heading index is what lets a
 * model jump to a region instead of paging 4,000 characters at a time, and it
 * needs two headings to produce anything — so the one document where structure
 * is *missing*, which is precisely the document someone asks an agent to add
 * headings to, is the one that comes back with no map at all. The model's only
 * remaining move is to read the whole thing: a 100k-character file is 25 paged
 * rounds before it can propose a single heading, at which point the schema
 * bill dwarfs the document.
 *
 * The paragraph breaks are the structure that IS there, so they are what gets
 * offered. Same appearance rule as the heading index (only when the response
 * could not carry the whole file), same coordinates, and no parameter — a map
 * you have to ask for costs the round it saves (edit-loop-plan.md D2).
 *
 * Fenced code is skipped the way `extractHeadings` skips it: a blank line
 * inside a fence is not a paragraph break, and a map that says otherwise sends
 * an edit into the middle of a code block.
 */
export function paragraphIndex(text: string): string {
  const lines = text.split("\n");
  const starts: { line: number; preview: string }[] = [];
  let inFence = false;
  let atStart = true; // the next non-blank line begins a paragraph

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      inFence = !inFence;
      atStart = false;
      continue;
    }
    if (inFence) continue;
    if (line.trim() === "") {
      atStart = true;
      continue;
    }
    if (!atStart) continue;
    atStart = false;
    const opening = line.trim();
    starts.push({
      line: i + 1,
      preview:
        opening.length > PARAGRAPH_PREVIEW_CHARS
          ? `${opening.slice(0, PARAGRAPH_PREVIEW_CHARS)}…`
          : opening,
    });
  }

  // One paragraph is not a map of anything.
  if (starts.length < INDEX_MIN_HEADINGS) return "";

  // Too many to list: take every Nth across the WHOLE file rather than the
  // first sixty. The difference matters precisely on the documents this exists
  // for — a 400-paragraph manuscript's first sixty paragraphs map its first
  // sixth, so the model would still have to page through the rest to find
  // anything, and the map would have bought nothing. Sampled, it is a coarse
  // map of all of it, and every row is still a real line the model can read
  // from or insert before.
  const step = Math.ceil(starts.length / INDEX_MAX_ROWS);
  const shown = step > 1 ? starts.filter((_, i) => i % step === 0) : starts;
  const header =
    step > 1
      ? `This file has no headings. It has ${starts.length} paragraphs; every ${step}th one is listed ` +
        "below with the line it starts on — read around any of them for the rest. insert_lines and " +
        "rewrite_lines take these numbers, so a region can be named without paging to it:"
      : "This file has no headings. Its paragraphs start on these lines — insert_lines and " +
        "rewrite_lines take these numbers, so a region can be named without paging to it:";

  return [header, ...shown.map((p) => `L${p.line}  ${p.preview}`)].join("\n");
}

/**
 * The map `read_file` puts in front of a paged `.html` — the deck's slides,
 * not its (nonexistent) markdown headings.
 *
 * This closes a gap the edit-loop plan assumed was already closed.
 * `docs/feature/agent/edit-loop-plan.md` §5.1 argued that no file-type test
 * was needed because "a `.txt` without headings and an `.html` page both
 * simply produce nothing — and an `.html` deck has `read_slides`' index
 * instead". The first half is true and the second half was never wired:
 * `headingIndex` matches ATX headings, so it is empty on every HTML file ever
 * written, and `paragraphIndex` rarely clears its two-paragraph floor on
 * compact markup. A model that opens a deck with `read_file` therefore got no
 * map at all, and nothing anywhere told it `read_slides` reads this file by
 * slide — `ai.instructions.agent` names `inspect_html` and stops. So "change
 * the heading on slide 3" began by paging 4000 characters at a time.
 *
 * Free to compute: the splitter is pure text and the file is already in hand.
 * A map rather than a parameter, for the reason every other index here is one
 * (edit-loop-plan §D2) — a map you have to ask for costs the round it saves.
 *
 * A page the selectors could not divide is one slide the size of the whole
 * page, and "this deck has 1 slide" maps nothing — so that page is mapped by
 * its markup instead (`landmarkIndex`): headings, `id`s, and the tags that are
 * a place on their own. Between the two, every `.html` now arrives with some
 * map of itself, which is what neither index gave before.
 */
function htmlIndex(raw: string, canReadSlides: boolean): string {
  // One call, one tag scan: asking "is it a deck?" and "what is its map?"
  // separately scanned the whole file twice on every page of every read.
  const { isDeck, index } = htmlPageIndex(raw);
  if (!index || !isDeck) return index;
  // The pointer is gated on the running toolset, not on the registry
  // (docs/reference/tool-presence.md). `WRITER_PRESET` and `NARRATOR_PRESET`
  // both carry `read_file` without `read_slides` — the narrator's comment is
  // itself about this hazard. The index is still worth printing without it:
  // the line ranges are what a range rewrite takes, whoever reads them.
  if (!canReadSlides) return index;
  return `${index}\nRead one slide with read_slides (start_slide=N) — it comes back as that slide's verbatim source, exact enough to quote back.`;
}

/**
 * Allow `read_file` to open `.txt` files dropped into a chat or roleplay scratch area
 * when a large dropped `.txt` was truncated in `buildChatMessage`. Keeps
 * `.ai-writer/` (lore, memory, profile.json, DBs, and non-txt files) fenced out.
 */
function resolveTmpAttachmentTextPath(projectPath: string, raw: string): string | null {
  if (!projectPath) return null;
  const abs = resolveRelativePath(projectPath, raw);
  if (!/\.txt$/i.test(abs)) return null;
  const chatTmp = joinPath(projectPath, ".ai-writer/tmp/chat");
  const roleplayTmp = joinPath(projectPath, ".ai-writer/tmp/roleplay");
  return isStrictDescendant(chatTmp, abs) || isStrictDescendant(roleplayTmp, abs) ? abs : null;
}

/**
 * Read a manuscript file, optionally starting partway in.
 *
 * Paging is by *line*, not character offset, because that is the coordinate the
 * model already has: search_text reports hits as `L34`, so "read from line 34"
 * is a direct follow-up while "read from character 1200" would be a guess.
 */
export async function readWritingFile(
  toolCallId: string,
  rawPath: string,
  projectPath: string,
  startLine?: number,
  /** This run's tool set, so a refusal can point at a tool only when it is there. */
  allowedTools?: readonly string[],
  writingFileSnapshot?: WritingFileSnapshot,
): Promise<ToolResult> {
  // The path argument is model-controlled. A plain startsWith check would
  // accept `../` traversal (`/project/../etc/x`) and prefix siblings
  // (`/project-evil/x`), so compare lexically normalized paths on whole
  // component boundaries. Scoped to the project root minus `.ai-writer/` —
  // lore, memory, and profile.json have their own tools with their own
  // approval protocols, so a prompt-injected model can't read them here.
  const path = resolveWorkspacePath(projectPath, rawPath) ?? resolveTmpAttachmentTextPath(projectPath, rawPath);
  if (!path) {
    return { toolCallId, content: "Error: Path is outside the project (the app's .ai-writer data is off-limits)." };
  }

  // A presentation is a zip: reading it as text returns noise. Say which tool
  // does read it rather than letting the model spend a round on the noise.
  if (isPptxPath(path)) {
    return {
      toolCallId,
      content: `Error: "${path}" is a PowerPoint presentation, not a text file. Use read_slides to read it.`,
    };
  }
  // Same for the other office formats: a .docx/.xlsx is a zip and a PDF is
  // binary, and the tool that converts them is read_document. Redirecting here
  // costs the model nothing; letting the decode run costs it a round spent
  // concluding the file is empty (document-read-plan.md D6).
  const office = convertExtOf(path);
  if (office) {
    const kind = office === "docx" ? "Word document" : office === "xlsx" ? "Excel workbook" : "PDF document";
    return {
      toolCallId,
      content: `Error: "${path}" is a ${kind}, not a text file. Use read_document to read it.`,
    };
  }
  // A recording: no reader here at all. Name transcribe_audio only when this
  // run actually has it (docs/reference/tool-presence.md — a pointer to a tool
  // the model cannot call is worse than none); otherwise say what the author
  // would have to switch on.
  if (transcribeExtOf(path)) {
    const has = allowedTools?.includes("transcribe_audio") ?? false;
    return {
      toolCallId,
      content: has
        ? `Error: "${path}" is an audio/video file, not a text file. Use transcribe_audio to turn it into a transcript, then read that.`
        : `Error: "${path}" is an audio/video file, and this run has no transcription tool. Tell the author it needs 实验室 → 音频转写 switched on and a model bound under 子代理.`,
    };
  }

  let raw: string;
  try {
    raw = await readWritingText(path, writingFileSnapshot);
  } catch (e) {
    return { toolCallId, content: `Error reading file: ${String(e)}` };
  }

  // One paging implementation for every tool that reads by line: see pageLines.
  const page = pageLines(raw, startLine ?? 1);
  if ("error" in page) return { toolCallId, content: `Error: ${page.error}` };

  // The gutter note rides on every read, whole file included: it is the only
  // place the "these digits are not in the file" rule is stated, and stating it
  // here — in the same result the numbers arrive in — is both free and better
  // placed than a sentence in four tool descriptions would be (plan §D1).
  const notes = [...page.notes];
  notes.splice(1, 0, "the number before each tab is the line number, not file content — never copy it into an edit");

  // A line longer than one page is the case where naming its range is a trap:
  // a range rewrite replaces the whole line, and a model that has read only
  // part of it would drop the rest — silently, because nothing errors. Said
  // only where it applies, and only when this run actually holds the tool it
  // recommends (docs/reference/tool-presence.md).
  if (page.partial && (allowedTools?.includes("propose_edit") ?? false)) {
    notes.push(
      "this line is longer than one page — to change part of it, quote a distinctive fragment " +
        "into propose_edit's 'find'; rewriting the range would replace the whole line, including " +
        "the part not shown here",
    );
  }

  // The map goes in front of the page, and only when there is more file than
  // the page carries — a response holding the whole file needs no map of it.
  // An .html deck is mapped the way the exporter divides it (htmlIndex);
  // otherwise headings first, with paragraphs as the fallback for the file
  // that has none, which is exactly the file most in need of a map.
  const index = page.whole
    ? ""
    : (isHtmlPath(path) ? htmlIndex(raw, allowedTools?.includes("read_slides") ?? false) : "") ||
      headingIndex(raw) ||
      paragraphIndex(raw);
  return {
    toolCallId,
    content: `${index ? `${index}\n\n` : ""}${page.body}\n\n[... ${notes.join("; ")} ...]`,
  };
}

/** Characters one read_slides call may return, before it pages. */
const SLIDES_MAX_CHARS = 4000;

/**
 * A slide range, plus the note telling the model where it is in the deck.
 *
 * Pure and exported so the paging protocol is testable without Tauri. It
 * deliberately reads like `read_file`'s trailer: the two tools page through
 * different things, but a model that has learned one should not have to learn
 * the other.
 */
export function formatSlideRange(range: SlideRange): string {
  if (range.total_slides === 0) return range.markdown;

  const whole = range.from_slide === 1 && range.next_slide === null;
  if (whole) return range.markdown;

  const notes = [
    `slides ${range.from_slide}-${range.to_slide} of ${range.total_slides} shown`,
  ];
  if (range.next_slide !== null) {
    notes.push(`call read_slides again with start_slide=${range.next_slide} to continue`);
  }
  return `${range.markdown}\n\n[... ${notes.join("; ")} ...]`;
}

/**
 * Read a .pptx presentation, a range of slides at a time.
 *
 * Separate from `read_file` rather than folded into it: a presentation is not
 * text on disk (it is a zip of XML, so `read_file` returns binary noise for
 * it), its natural paging unit is the slide rather than the line, and the two
 * tools' arguments would otherwise mean different things depending on the
 * file's extension. Containment is `read_file`'s — the workspace minus the
 * app's own `.ai-writer/` data.
 */
export async function readSlidesFile(
  toolCallId: string,
  rawPath: string,
  projectPath: string,
  startSlide?: number,
  writingFileSnapshot?: WritingFileSnapshot,
): Promise<ToolResult> {
  const path = resolveWorkspacePath(projectPath, rawPath);
  if (!path) {
    return { toolCallId, content: "Error: Path is outside the project (the app's .ai-writer data is off-limits)." };
  }

  // An .html deck pages by slide too. Same tool rather than a second one: the
  // model's question is "show me slide 7", and which of the two file kinds the
  // deck happens to be saved as is not part of that question. The source comes
  // back verbatim, because the next thing the model does with it is quote a
  // piece of it into propose_edit.
  if (isHtmlPath(path)) {
    let html: string;
    try {
      html = await readWritingText(path, writingFileSnapshot);
    } catch (e) {
      return { toolCallId, content: `Error reading file: ${String(e)}` };
    }
    const slides = splitHtmlSlides(html);
    const from = startSlide === undefined ? 1 : Math.max(1, Math.floor(startSlide));
    if (from > slides.length) {
      return {
        toolCallId,
        content: `Error: start_slide ${from} is past the end — this page has ${slides.length} slide(s).`,
      };
    }
    return { toolCallId, content: formatSlideRange(readHtmlSlideRange(html, from, SLIDES_MAX_CHARS)) };
  }

  if (!isPptxPath(path)) {
    return {
      toolCallId,
      content:
        `Error: "${path}" is neither a .pptx nor an .html file. read_slides reads presentations only — ` +
        "use read_file for text documents and read_document for Word / Excel / PDF files. Legacy .ppt (PowerPoint 97-2003) cannot be " +
        "read at all; it has to be saved as .pptx first.",
    };
  }

  const from = startSlide === undefined ? undefined : Math.max(1, Math.floor(startSlide));
  let range: SlideRange;
  try {
    range = await readPptxSlides(path, from, SLIDES_MAX_CHARS);
  } catch (e) {
    return { toolCallId, content: `Error reading presentation: ${String(e)}` };
  }
  return { toolCallId, content: formatSlideRange(range) };
}
