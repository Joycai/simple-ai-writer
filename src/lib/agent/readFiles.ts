import { isHtmlPath } from "../fs/images";
import { isPptxPath, readPptxSlides, type SlideRange } from "../fs/pptx";
import { convertExtOf } from "../import";
import { transcribeExtOf } from "../asr/formats";
import { htmlPageIndex, readHtmlSlideRange, splitHtmlSlides } from "../pptx/htmlSlides";
import { isStrictDescendant, joinPath, resolveRelativePath, resolveWorkspacePath } from "../paths";
import { extractHeadings } from "../fs/markdown";
import type { ToolResult } from "./tools";
import { type WritingFileSnapshot, readWritingText } from "./readSnapshot";
import { pageLines } from "./readPages";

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
