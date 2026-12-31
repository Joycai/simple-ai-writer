import { readFile } from "../../fs/fileio";
import {
  clipContextLine,
  countLines,
  describeEditTarget,
  findOccurrences,
  insertionLanding,
  locateMatches,
  occurrenceAt,
  sliceLines,
  type Insertion,
} from "../editApply";
import { echoRegion } from "../lineEcho";
import type { ToolContext } from "../registry";
import type { ToolResult } from "../tools";
import { nextProposalSeq } from "./shared";
import { manuscriptTarget, writeReceipt, appliedReceipt, editReceipt } from "./manuscriptReceipt";

/** Count non-overlapping occurrences of `find` in `text`. */
export async function proposeEditTool(
  toolCallId: string,
  args: {
    path?: string;
    find?: string;
    replace?: string;
    occurrence?: number;
    replace_all?: boolean;
    reason?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const checked = manuscriptTarget(toolCallId, "propose_edit", args.path, ctx);
  if ("refusal" in checked) return checked.refusal;
  const path = checked.path;
  if (typeof args.find !== "string" || !args.find) {
    return { toolCallId, content: "Error: 'find' argument is required (the exact text to replace)." };
  }
  if (typeof args.replace !== "string") {
    return { toolCallId, content: "Error: 'replace' argument is required." };
  }

  let content: string;
  try {
    content = await readFile(path);
  } catch (e) {
    return { toolCallId, content: `Error reading file: ${String(e)}` };
  }
  const positions = findOccurrences(content, args.find);
  const occurrences = positions.length;
  if (occurrences === 0) {
    return {
      toolCallId,
      content: "Error: 'find' text not found in the file. Re-read the file and copy the target text exactly.",
    };
  }

  const all = args.replace_all === true;
  const nth = args.occurrence === undefined ? undefined : Math.floor(Number(args.occurrence));
  if (all && nth !== undefined) {
    return {
      toolCallId,
      content: "Error: pass either 'occurrence' (one of them) or replace_all=true (every one), not both.",
    };
  }
  if (nth !== undefined && (!Number.isFinite(nth) || nth < 1)) {
    return { toolCallId, content: "Error: 'occurrence' must be a whole number ≥ 1 (1 = the first match)." };
  }
  if (nth !== undefined && nth > occurrences) {
    return {
      toolCallId,
      content: `Error: 'find' occurs ${occurrences} time(s) in the file, so occurrence ${nth} does not exist.`,
    };
  }
  // Ambiguity is only an error when the call has not resolved it. Saying which
  // of the three ways out applies is the whole point — the old bare refusal
  // left rewrite_document as the model's only move on a repetitive file.
  if (occurrences > 1 && !all && nth === undefined) {
    return {
      toolCallId,
      content:
        `Error: 'find' text occurs ${occurrences} times, so this call does not say which one you mean. ` +
        "Either include more surrounding text so it is unique, or pass occurrence=N (1-based) for one of them, " +
        "or replace_all=true to change all of them.",
    };
  }

  // A file with a single match is the plain case however it was addressed —
  // normalising here keeps the card and the apply path from having to spell
  // out "occurrence 1 of 1".
  const target = occurrences === 1 ? undefined : all ? ("all" as const) : (nth ?? 1);

  const decision = await ctx.requestApproval!({
    kind: "edit",
    id: `edit-${nextProposalSeq()}`,
    path,
    find: args.find,
    replace: args.replace,
    occurrences,
    matches: locateMatches(content, args.find, positions),
    target,
    reason: args.reason?.trim() || undefined,
  });

  if (!decision.approved) {
    return {
      toolCallId,
      content: `The author REJECTED this edit${decision.reason ? ` — reason: ${decision.reason}` : "."} Do not retry the same change; adjust per the reason or move on.`,
    };
  }
  const scope = describeEditTarget(occurrences, target);
  return {
    toolCallId,
    ...(await writeReceipt(ctx, decision, path, content)),
    content:
      `Edit approved and applied${scope ? ` (${scope})` : ""}.` +
      (decision.backupPath ? ` Previous version backed up to ${decision.backupPath}.` : "") +
      (await editReceipt(path, content, args.find, target)),
  };
}

// ─── rewrite_lines ───────────────────────────────────────────────────────────

/**
 * Replace a range of lines — the chunked path `rewrite_document` never had.
 *
 * `rewrite_document` takes the whole new body as one tool argument, so the
 * file it is most needed for is the file it cannot finish: a long HTML page
 * re-laid-out in one reply runs past the model's output cap, and a tool call
 * cut off there writes NOTHING — the dozen `read_file` calls that preceded it
 * are spent for nothing too. Creation already had the answer to this
 * (`create_file` a skeleton, then `append_file` per section); revision did
 * not, and `propose_edit` cannot express "restructure this whole region"
 * without quoting every original line into `find`.
 *
 * So: the model names a line range it has already read and sends only the
 * replacement. The tool reads that range off disk and builds an ordinary
 * **edit** proposal from it — same card, same approval, same apply path,
 * including the occurrence bookkeeping that refuses a file which moved on
 * while the card was waiting. Nothing here is a new kind of write; the only
 * new thing is that the model no longer has to say the old text out loud.
 *
 * A full re-layout is then K of these, each one landing on disk, so a
 * truncation costs one chunk instead of the whole document.
 */
export async function rewriteLinesTool(
  toolCallId: string,
  args: { path?: string; start_line?: number; end_line?: number; content?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "rewrite_lines", args.path, ctx);
  if ("refusal" in target) return target.refusal;
  if (typeof args.content !== "string") {
    return {
      toolCallId,
      content: "Error: 'content' argument is required (the replacement text for those lines; an empty string deletes them).",
    };
  }

  const from = Math.floor(Number(args.start_line));
  const to = Math.floor(Number(args.end_line));
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) {
    return {
      toolCallId,
      content: "Error: 'start_line' and 'end_line' must be whole numbers with start_line ≥ 1 and end_line ≥ start_line (read_file's trailer reports the numbers).",
    };
  }

  let original: string;
  try {
    original = await readFile(target.path);
  } catch (e) {
    return { toolCallId, content: `Error reading file: ${String(e)}` };
  }

  const slice = sliceLines(original, from, to);
  if (!slice) {
    return {
      toolCallId,
      content: `Error: start_line ${from} is past the end of the file, which has ${countLines(original)} line(s).`,
    };
  }
  // An empty file has one line of nothing, and an empty `find` can never be
  // located — the proposal would be unappliable. Starting a file is a
  // different tool's job.
  if (slice.text === "") {
    return {
      toolCallId,
      content: `Error: ${target.path} is empty, so there are no lines to replace. Use append_file to write into it.`,
    };
  }

  // Welding guard: the range carries the terminator of its last line, so a
  // replacement without one would run the following line onto this text. The
  // model is not asked to remember that — it is the kind of detail that goes
  // wrong once per long document and shows up as a corrupted heading.
  let replacement = args.content;
  if (slice.text.endsWith("\n") && replacement !== "" && !replacement.endsWith("\n")) {
    replacement += "\n";
  }
  if (replacement === slice.text) {
    return { toolCallId, content: `Lines ${from}-${slice.to} already read exactly like that — nothing to do.` };
  }

  const { occurrences, index, positions } = occurrenceAt(original, slice.text, slice.start);
  const decision = await ctx.requestApproval!({
    kind: "edit",
    id: `edit-${nextProposalSeq()}`,
    path: target.path,
    find: slice.text,
    replace: replacement,
    occurrences,
    matches: locateMatches(original, slice.text, positions),
    target: occurrences === 1 ? undefined : index,
    range: { from, to: slice.to },
    reason: args.reason?.trim() || undefined,
  });

  if (!decision.approved) {
    return {
      toolCallId,
      content: `The author REJECTED this rewrite${decision.reason ? ` — reason: ${decision.reason}` : "."} Do not resend the same content; adjust per the reason or move on.`,
    };
  }
  const grew = replacement.length - slice.text.length;
  return {
    toolCallId,
    ...(await writeReceipt(ctx, decision, target.path, original)),
    content:
      `Rewrote lines ${from}-${slice.to} of ${target.path} (${slice.text.length} → ${replacement.length} chars, ` +
      `${grew >= 0 ? "+" : ""}${grew}). The rest of the file is untouched.` +
      (decision.auto ? " Applied under a standing grant — nobody read it." : "") +
      (decision.backupPath ? ` Previous version backed up to ${decision.backupPath}.` : "") +
      (await appliedReceipt(target.path, original, from, slice.to)),
  };
}

// ─── insert_lines ────────────────────────────────────────────────────────────

/**
 * Insertion points one call may carry.
 *
 * Generous, because the whole point is that a document's structure arrives as
 * one list and one card: 60 headings over a long manuscript is the case this
 * tool was written for, not an abuse of it. What the cap is really for is the
 * degenerate shape — a model inserting a blank line between every paragraph of
 * a 5,000-line file — where the card stops being reviewable and the argument
 * list stops fitting in a reply. Splitting into several calls costs a card
 * each, which is the right price for work that large.
 */
const MAX_INSERTIONS = 100;

/** Rows of "old line → new line" the receipt prints before it summarises. */
const INSERT_RECEIPT_ROWS = 40;

/** Insertions echoed with their surrounding lines; past this, numbers only. */
const INSERT_ECHO_MAX = 3;

/**
 * Add structure to a document without re-sending it.
 *
 * The shape this completes: `append_file` decoupled per-call size from file
 * size at the *end* of a file, and this does it in the middle. Everything else
 * on the manuscript side needs the old text in hand — `propose_edit` quotes it
 * into `find`, `rewrite_lines` replaces it, `rewrite_document` carries all of
 * it — so "put a heading here" was previously priced as "re-emit the section
 * you are putting it in front of". On the document this tool exists for (long,
 * unstructured, being given headings) that is the whole file, twice, plus the
 * paraphrase risk of every re-typed character.
 *
 * The model therefore sends coordinates and new text only. Bottom-up
 * application is the mechanism rather than an instruction (see
 * `applyInsertions`), so the numbers it read stay usable across the whole list.
 */
export async function insertLinesTool(
  toolCallId: string,
  args: { path?: string; insertions?: unknown; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "insert_lines", args.path, ctx);
  if ("refusal" in target) return target.refusal;

  const raw = Array.isArray(args.insertions) ? args.insertions : null;
  if (!raw || raw.length === 0) {
    return {
      toolCallId,
      content:
        "Error: 'insertions' must be a non-empty array of {line, text} — every place to insert, in one call.",
    };
  }
  if (raw.length > MAX_INSERTIONS) {
    return {
      toolCallId,
      content:
        `Error: ${raw.length} insertions in one call, which is past the ${MAX_INSERTIONS} limit — the author ` +
        "could not review that as one card. Send the document's structure in several calls, top to bottom; " +
        "line numbers do not shift between calls as long as you work from the bottom of the file upwards.",
    };
  }

  let original: string;
  try {
    original = await readFile(target.path);
  } catch (e) {
    return { toolCallId, content: `Error reading file: ${String(e)}` };
  }

  const lines = original.split(/\r?\n/);
  const lineCount = countLines(original);
  if (original === "") {
    return {
      toolCallId,
      content: `Error: ${target.path} is empty, so there are no lines to insert before. Use append_file to write into it.`,
    };
  }

  const insertions: Insertion[] = [];
  const seen = new Map<number, number>();
  for (const [i, item] of raw.entries()) {
    const entry = (item ?? {}) as Record<string, unknown>;
    const line = Math.floor(Number(entry.line));
    if (!Number.isFinite(line) || line < 1) {
      return {
        toolCallId,
        content: `Error: insertion ${i + 1} has line "${String(entry.line)}" — it must be a whole number ≥ 1 (read_file numbers the lines).`,
      };
    }
    if (line > lineCount) {
      return {
        toolCallId,
        content:
          `Error: insertion ${i + 1} names line ${line}, but the file has ${lineCount} line(s). ` +
          "Text goes in BEFORE the line you name, so the last usable number is " + lineCount +
          " — to add at the very end of the file, use append_file.",
      };
    }
    if (typeof entry.text !== "string" || entry.text === "") {
      return {
        toolCallId,
        content: `Error: insertion ${i + 1} is missing 'text' — the lines to insert. To remove lines instead, use rewrite_lines with an empty 'content'.`,
      };
    }
    const clash = seen.get(line);
    if (clash !== undefined) {
      return {
        toolCallId,
        content:
          `Error: insertions ${clash + 1} and ${i + 1} both target line ${line}, so their order is undefined. ` +
          "Combine them into one entry whose 'text' carries both pieces in the order you want them.",
      };
    }
    seen.set(line, i);
    insertions.push({ line, text: entry.text });
  }

  const landing = insertionLanding(insertions);
  const context = landing.map((l) => ({
    before: clipContextLine(lines[l.line - 2]),
    after: clipContextLine(lines[l.line - 1]),
  }));

  const decision = await ctx.requestApproval!({
    kind: "insert",
    id: `insert-${nextProposalSeq()}`,
    path: target.path,
    // Sorted, so the card reads down the document and the receipt below
    // indexes the same way the author saw it.
    insertions: landing.map((l) => ({
      line: l.line,
      text: insertions.find((ins) => ins.line === l.line)!.text,
    })),
    context,
    lineCount,
    reason: args.reason?.trim() || undefined,
  });

  if (!decision.approved) {
    return {
      toolCallId,
      content:
        `The author REJECTED these insertions${decision.reason ? ` — reason: ${decision.reason}` : "."} ` +
        "Nothing was written. Adjust per the reason or move on; do not resend the same list.",
    };
  }

  const added = landing.reduce((n, l) => n + l.added, 0);
  return {
    toolCallId,
    ...(await writeReceipt(ctx, decision, target.path, original)),
    content:
      `Inserted ${landing.length} piece(s) into ${target.path}, ${added} new line(s) in all. ` +
      "Nothing that was already in the file changed." +
      (decision.auto ? " Applied under a standing grant — nobody read it." : "") +
      (decision.backupPath ? ` Previous version backed up to ${decision.backupPath}.` : "") +
      (await insertReceipt(target.path, original, landing)),
  };
}

/**
 * Where the insertions actually landed — this kind's version of §4.3's receipt.
 *
 * An insertion pass shifts everything below every insertion point, so without
 * this the model's whole map of the file is stale the moment the card is
 * approved, and a follow-up edit would need the document read again. The
 * arithmetic is `insertionLanding`'s; what happens here is that it is **checked
 * against the file** before being handed over. If the two disagree, the honest
 * answer is to say so and let the model re-read — a confidently wrong line
 * number does not fail, it edits the wrong place (I3).
 */
export async function insertReceipt(
  path: string,
  before: string,
  landing: readonly { line: number; newLine: number; added: number }[],
): Promise<string> {
  let after: string;
  try {
    after = await readFile(path);
  } catch {
    return ""; // the write succeeded; not being able to describe it is not an error
  }

  const measured = countLines(after) - countLines(before);
  const expected = landing.reduce((n, l) => n + l.added, 0);
  if (measured !== expected) {
    return (
      ` The file grew by ${measured} line(s), not the ${expected} these insertions add — ` +
      "something else changed it too, so read it again before naming any line numbers."
    );
  }

  const shown = landing.slice(0, INSERT_RECEIPT_ROWS);
  const rows = shown.map((l) => `  line ${l.line} → now line ${l.newLine}`).join("\n");
  const omitted = landing.length - shown.length;
  const last = landing[landing.length - 1];
  const tail =
    `\nEverything below line ${last.newLine} has moved by +${expected}; nothing above the first ` +
    "insertion moved at all — no need to re-read to name the next range.";

  // A pass of two or three is a targeted change and worth showing; forty is a
  // restructuring, where echoing every region would spend the round this whole
  // tool exists to save.
  const echo =
    landing.length <= INSERT_ECHO_MAX
      ? `\n\n${landing
          .map((l) => echoRegion(after, l.newLine, l.newLine + l.added - 1))
          .join("\n  ⋮\n")}`
      : "";

  return ` Where they landed:\n${rows}` + (omitted > 0 ? `\n  [... ${omitted} more ...]` : "") + tail + echo;
}

// ─── rewrite_document ────────────────────────────────────────────────────────

/**
 * Below this fraction of the original length, a rewrite is refused outright
 * rather than shown as a card.
 *
 * read_file pages at 4000 chars, so the standing hazard is a model that read
 * the first page, reformatted it, and sent that back as "the whole document" —
 * which would delete the rest. The author *could* catch that on the card, but
 * a proposal that is half the file is far more often this bug than a genuine
 * intent, and bouncing it back to the model (which can then finish reading)
 * fixes it without spending the author's attention. Deliberate large cuts
 * still have propose_edit and delete_chapter.
 */
const REWRITE_MIN_RATIO = 0.5;

/**
 * Add text to the end of an existing file.
 *
 * Deliberately the *only* write that never carries the file's existing
 * content. `create_file` and `rewrite_document` both take the whole body as
 * one tool argument, which means the whole body has to fit inside one model
 * reply — a 60k-character HTML page does not, and the failure mode is a
 * truncated tool call that writes nothing after the model spent the output
 * budget generating it. Appending decouples per-call size from file size:
 * skeleton first, then a section per call, each one landing on disk before the
 * next is generated.
 *
 * The file must already exist. Appending to a missing path would be a
 * disguised create — with none of create_file's extension check, and no way
 * for the author's card to say whether they are approving a new file or an
 * addition to one they know.
 */
export async function appendFileTool(
  toolCallId: string,
  args: { path?: string; content?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const target = manuscriptTarget(toolCallId, "append_file", args.path, ctx);
  if ("refusal" in target) return target.refusal;
  if (typeof args.content !== "string" || args.content === "") {
    return {
      toolCallId,
      content: "Error: 'content' argument is required — the text to add at the end of the file.",
    };
  }

  let original: string;
  try {
    original = await readFile(target.path);
  } catch {
    return {
      toolCallId,
      content:
        `Error: "${target.path}" does not exist (or cannot be read). append_file only extends a file that is ` +
        "already there — use create_file (or create_chapter) to start it.",
    };
  }

  const decision = await ctx.requestApproval!({
    kind: "append",
    id: `append-${nextProposalSeq()}`,
    path: target.path,
    content: args.content,
    originalChars: original.length,
    reason: args.reason?.trim() || undefined,
  });

  if (!decision.approved) {
    return {
      toolCallId,
      content: `The author REJECTED this addition${decision.reason ? ` — reason: ${decision.reason}` : "."} Do not resend the same text; adjust per the reason or move on.`,
    };
  }
  // Where the file now ends, because building a deliverable section by section
  // means the next call often edits what this one just wrote — and the whole
  // point of appending is that the model never had to read the file to do it.
  // Nothing above the addition moved, so a line number is all it needs.
  const endLine = await appendedEndLine(target.path);
  return {
    toolCallId,
    ...(await writeReceipt(ctx, decision, target.path, original)),
    content:
      `Appended ${args.content.length} chars to ${target.path} (now ${original.length + args.content.length}).` +
      (endLine ? ` The file now ends at line ${endLine}; nothing before the addition moved.` : "") +
      (decision.auto ? " Applied under a standing grant — nobody read it." : "") +
      (decision.backupPath ? ` Previous version backed up to ${decision.backupPath}.` : ""),
  };
}

/** The file's last line number after an append, or 0 if it cannot be read. */
async function appendedEndLine(path: string): Promise<number> {
  try {
    return countLines(await readFile(path));
  } catch {
    return 0;
  }
}

export async function rewriteDocumentTool(
  toolCallId: string,
  args: { path?: string; content?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const checked = manuscriptTarget(toolCallId, "rewrite_document", args.path, ctx);
  if ("refusal" in checked) return checked.refusal;
  const path = checked.path;
  if (typeof args.content !== "string") {
    return { toolCallId, content: "Error: 'content' argument is required (the complete new file body)." };
  }

  let original: string;
  try {
    original = await readFile(path);
  } catch (e) {
    return { toolCallId, content: `Error reading file: ${String(e)}` };
  }

  if (args.content === original) {
    return { toolCallId, content: "The proposed content is identical to the file — nothing to do." };
  }
  if (original.length > 0 && args.content.length < original.length * REWRITE_MIN_RATIO) {
    return {
      toolCallId,
      content:
        `Error: the proposed content is ${args.content.length} chars but the file is ${original.length} — ` +
        `that would delete most of it. If you only read part of the file, call read_file again with start_line ` +
        `until it reports no more lines, then resend the complete document. To remove a passage on purpose, use propose_edit.`,
    };
  }

  const decision = await ctx.requestApproval!({
    kind: "rewrite",
    id: `rewrite-${nextProposalSeq()}`,
    path,
    content: args.content,
    original,
    reason: args.reason?.trim() || undefined,
  });

  if (!decision.approved) {
    return {
      toolCallId,
      content: `The author REJECTED this rewrite${decision.reason ? ` — reason: ${decision.reason}` : "."} Do not resend the same content; adjust per the reason or move on.`,
    };
  }
  return {
    toolCallId,
    ...(await writeReceipt(ctx, decision, path, original)),
    content:
      `Rewrite approved and applied (${original.length} → ${args.content.length} chars).` +
      (decision.backupPath ? ` Previous version backed up to ${decision.backupPath}.` : ""),
  };
}
