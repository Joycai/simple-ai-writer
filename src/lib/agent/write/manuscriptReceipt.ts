import { readDir, readFile } from "../../fs/fileio";
import { changeAfterWrite } from "../backup";
import { countLines, findOccurrences } from "../editApply";
import { echoRegion, lineOfOffset, shiftNote } from "../lineEcho";
import type { ApprovalDecision, ToolContext } from "../registry";
import { resolveWorkspacePath, baseName, dirName } from "../../paths";
import { headingIndex, type ToolResult } from "../tools";

/**
 * Shared preamble for every manuscript proposal: a trimmed path that is really
 * inside the project (and not inside `.ai-writer/`), and a live approval
 * channel to block on. Returns the error result to hand straight back to the
 * model when either is missing.
 */
export function manuscriptTarget(
  toolCallId: string,
  tool: string,
  rawPath: string | undefined,
  ctx: ToolContext,
): { path: string } | { refusal: ToolResult } {
  const raw = rawPath?.trim();
  if (!raw) {
    return { refusal: { toolCallId, content: "Error: 'path' argument is required." } };
  }
  // Project files only — .ai-writer is the app's data; lore/memory have their
  // own (L1) tools with their own approval protocols, and letting a document
  // tool write there would bypass the lore plan gate wholesale. A relative path
  // is rebased on the project root first (see resolveWorkspacePath).
  const path = resolveWorkspacePath(ctx.projectPath, raw);
  if (!path) {
    return {
      refusal: {
        toolCallId,
        content: `Error: ${tool} only works on files inside the project folder (the app's .ai-writer data is off-limits — use the lore/memory tools for that).`,
      },
    };
  }
  if (!ctx.requestApproval) {
    return {
      refusal: {
        toolCallId,
        content: `Error: this surface cannot review manuscript changes — do not call ${tool} here.`,
      },
    };
  }
  return { path };
}

/**
 * Whether `path` exists, and whether it is a directory — read from the parent's
 * listing, since fs_exists cannot tell the two apart and `delete_chapter` must
 * refuse folders.
 */
export async function statEntry(path: string): Promise<{ isDir: boolean } | null> {
  const parent = dirName(path);
  if (!parent) return null;
  try {
    const entries = await readDir(parent);
    const name = baseName(path);
    const hit = entries.find((e) => e.name === name);
    return hit ? { isDir: hit.isDirectory } : null;
  } catch {
    return null;
  }
}

/**
 * What an approved manuscript write hands the execution log (设计稿 02h 1j): the
 * change as it landed — read back, because the approval applied it and the log
 * should show what is on disk, not what was proposed — and whether a standing
 * grant let it through unread.
 *
 * Out of band from the result text, like the lore writes' records: the model
 * does not need a second copy of what it just wrote, and the author does.
 */
export async function writeReceipt(
  ctx: ToolContext,
  decision: ApprovalDecision,
  path: string,
  before?: string,
): Promise<Pick<ToolResult, "change" | "autoApproved">> {
  if (!decision.approved) return {};
  return {
    change: await changeAfterWrite({
      projectPath: ctx.projectPath,
      path,
      before,
      backupPath: decision.backupPath,
    }),
    ...(decision.auto ? { autoApproved: true as const } : {}),
  };
}

/** Turn an approval decision into the result text the model reads. */
export function reportDecision(
  toolCallId: string,
  decision: ApprovalDecision,
  done: string,
  /** An approved write's record, for the log. */
  extra?: Pick<ToolResult, "change">,
): ToolResult {
  if (!decision.approved) {
    return {
      toolCallId,
      content:
        `The author REJECTED this change${decision.reason ? ` — reason: ${decision.reason}` : "."} ` +
        "Do not retry the same change; adjust per the reason or move on.",
    };
  }
  return {
    toolCallId,
    ...extra,
    ...(decision.auto ? { autoApproved: true as const } : {}),
    content:
      `${done}` +
      (decision.backupPath ? ` The previous state was backed up to ${decision.backupPath}.` : "") +
      (decision.auto
        ? " NOTE: this was auto-approved under a standing grant — the author did not review it. Hold yourself to the same standard you would if they had."
        : ""),
  };
}

/**
 * The map of a file the model just created: how many lines it came to, and
 * where its headings landed.
 *
 * A create is the one write whose content the model knows perfectly and whose
 * *coordinates* it does not know at all. The next call is usually
 * `append_file` (positionless, needs nothing) — but when it is `rewrite_lines`
 * into the skeleton just written, the model has no line numbers, and the only
 * way to get them is to read back a file it wrote itself. That read is a whole
 * round of tool schema for text already in the conversation.
 *
 * Measured from the file rather than counted off the argument, for the same
 * reason §4.3's shift is: a trailing newline has more than one place to be off
 * by one, and being off by one here is silent. The index is `read_file`'s own,
 * so a section is named the same way whether the model read the file or made
 * it (edit-loop-plan.md §5.1).
 */
export async function createdMap(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path);
  } catch {
    return ""; // the file is written; not being able to describe it is not an error
  }
  const lines = countLines(text);
  const index = headingIndex(text);
  return ` It is ${lines} line${lines === 1 ? "" : "s"} long.` + (index ? `\n\n${index}` : "");
}

/**
 * What an approved write hands back instead of "re-read before naming another
 * range": where the change now sits, what moved, and what the file says there.
 *
 * The shift is measured from the file — `countLines(after) - countLines(before)`
 * — rather than reasoned about from the text that was sent. That is not
 * fastidiousness: a replacement's line span depends on whether it ends in a
 * newline, whether the slice it replaced did, and whether the tool restored a
 * terminator the model omitted, and each of those is a place to be off by one.
 * An off-by-one here is silent and lands the *next* edit on the wrong lines.
 * The file already knows the answer.
 *
 * Read back rather than reconstructed for the same reason: this shows what
 * actually landed, which is the only version that can catch an apply that did
 * something other than what the model expected.
 *
 * Best-effort by design — a failed read must never turn a write that succeeded
 * into a tool result that reads like a failure, so it degrades to nothing at
 * all. The line before it already reports the range that was rewritten.
 */
export async function appliedReceipt(
  path: string,
  before: string,
  from: number,
  oldTo: number,
): Promise<string> {
  let after: string;
  try {
    after = await readFile(path);
  } catch {
    return "";
  }
  const shift = countLines(after) - countLines(before);
  const newTo = oldTo + shift;
  return ` ${shiftNote(from, newTo, shift)}\n\n${echoRegion(after, from, newTo)}`;
}

/**
 * The same receipt for `propose_edit`, which names its target by text rather than
 * by line — so where the change landed has to be derived from the occurrence.
 *
 * `replace_all` over several occurrences is the one case that gets no receipt and
 * an explicit instruction to re-read: the shifts accumulate down the file, so
 * there is no single region to show and no single number that describes what
 * moved. Saying so is the honest answer; inventing one would be the dangerous
 * one, because a wrong line range does not fail — it edits the wrong place.
 */
export async function editReceipt(
  path: string,
  before: string,
  find: string,
  target: number | "all" | undefined,
): Promise<string> {
  const positions = findOccurrences(before, find);
  if (target === "all" && positions.length > 1) {
    return (
      ` ${positions.length} places changed, so line numbers below the first one have all moved —` +
      " read the file again before naming a line range."
    );
  }
  const at = positions[target === "all" || target === undefined ? 0 : target - 1];
  if (at === undefined) return "";

  // Everything before the occurrence is untouched, so its offset means the
  // same thing in both versions of the file — which is what lets the region be
  // located in the old text and the shift be measured from the new.
  return appliedReceipt(
    path,
    before,
    lineOfOffset(before, at),
    lineOfOffset(before, at + Math.max(0, find.length - 1)),
  );
}

// ─── propose_edit ────────────────────────────────────────────────────────────
