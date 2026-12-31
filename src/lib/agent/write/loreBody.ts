import { readEntityFile } from "../../lore";
import { isMajorRewrite } from "../destructive";
import { backupFile, changeOf } from "../backup";
import {
  applyFindReplace,
  countLines,
  describeEditTarget,
  findOccurrences,
  sliceLines,
  type EditTarget,
} from "../editApply";
import { lineOfOffset } from "../lineEcho";
import type { ToolContext } from "../registry";
import type { ToolResult } from "../tools";
import { syncLore, gate, pauseForStep, rewritePreview } from "./planGate";
import { appliedReceipt } from "./manuscript";
import {
  checkEntityFilename,
  splitFrontmatter,
  requireEntity,
  facetFileList,
  refreshFacetInSnapshot,
  writeLoreBodyEdit,
} from "./loreSnapshot";

export async function appendLoreFileTool(
  toolCallId: string,
  args: { entity?: string; file?: string; content?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const found = requireEntity(toolCallId, ctx, args.entity);
  if ("toolCallId" in found) return found;
  const entity = found;

  const checked = checkEntityFilename(toolCallId, args.file ?? "index.md");
  if (typeof checked !== "string") return checked;
  const file = checked;

  const addition = (args.content ?? "").trim();
  if (!addition) {
    return { toolCallId, content: "Error: 'content' argument is required (the text to add at the end)." };
  }
  // A whole file where a section was asked for. Appended, its frontmatter would
  // sit stranded in the middle of the body — markdown the scanner reads as
  // prose and the author reads as corruption. The model meant update_lore_file.
  if (addition.startsWith("---")) {
    return {
      toolCallId,
      content:
        "Error: 'content' starts with a frontmatter delimiter, so it looks like a complete file. Send ONLY the new text — " +
        "the existing frontmatter and body stay exactly where they are. Use update_lore_file to replace a whole file.",
    };
  }

  let raw: string;
  try {
    raw = await readEntityFile(entity.dirPath, file);
  } catch {
    return {
      toolCallId,
      content:
        `Error: "${file}" does not exist in entity "${entity.name}" (its files: ${facetFileList(entity)}). ` +
        "Create it with update_lore_file, which takes the complete content including frontmatter.",
    };
  }

  const gated = gate(toolCallId, ctx, "update", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  // One blank line between what was there and what arrives, always. The
  // manuscript-side append_file makes the model spell out its own separator,
  // which is right for prose where the join is the author's decision; here the
  // payload is structure (a new `##` section, another list item) and a missing
  // blank line silently welds it onto the last paragraph.
  const next = `${raw.replace(/\s+$/, "")}\n\n${addition}\n`;
  const backupPath = await backupFile(ctx.projectPath, `${entity.dirPath}/${file}`);
  await writeLoreBodyEdit(entity, file, raw, next);
  refreshFacetInSnapshot(entity, file, next);

  await syncLore(ctx, entity);
  // Where the entry now ends. Nothing above the addition moved, so one number
  // is the whole update — the same answer append_file gives on the manuscript
  // side (edit-loop-plan.md §5.3), and the coordinate search_text reports for
  // a knowledge-base hit.
  const endLine = await loreEndLine(entity.dirPath, file);
  return {
    toolCallId,
    content:
      `Appended ${addition.length} chars to the end of ${file} on entity "${entity.name}". ` +
      `Everything already in the file is unchanged.` +
      (endLine ? ` It now ends at line ${endLine}.` : "") +
      (backupPath ? ` Previous version backed up to ${backupPath}.` : "") +
      ` Plan step: ${gated.step.detail}.`,
    change: changeOf({
      projectPath: ctx.projectPath,
      path: `${entity.dirPath}/${file}`,
      entity: entity.name,
      before: raw,
      after: next,
      backupPath,
    }),
  };
}

/** An entry file's last line number, or 0 if it cannot be read back. */
async function loreEndLine(dirPath: string, file: string): Promise<number> {
  try {
    return countLines(await readEntityFile(dirPath, file));
  } catch {
    return 0;
  }
}

export async function editLoreFileTool(
  toolCallId: string,
  args: {
    entity?: string;
    file?: string;
    find?: string;
    replace?: string;
    occurrence?: number;
    replace_all?: boolean;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const found = requireEntity(toolCallId, ctx, args.entity);
  if ("toolCallId" in found) return found;
  const entity = found;

  const checked = checkEntityFilename(toolCallId, args.file ?? "index.md");
  if (typeof checked !== "string") return checked;
  const file = checked;

  const find = typeof args.find === "string" ? args.find : "";
  if (!find) {
    return { toolCallId, content: "Error: 'find' argument is required — the exact text to replace, copied from the file." };
  }
  if (typeof args.replace !== "string") {
    return { toolCallId, content: "Error: 'replace' argument is required (pass an empty string to delete the found text)." };
  }
  const replace = args.replace;
  if (replace === find) {
    return { toolCallId, content: "Error: 'replace' is identical to 'find', so nothing would change." };
  }

  let raw: string;
  try {
    raw = await readEntityFile(entity.dirPath, file);
  } catch {
    return {
      toolCallId,
      content: `Error: "${file}" does not exist in entity "${entity.name}" (its files: ${facetFileList(entity)}).`,
    };
  }

  // The match is looked for in the body alone, and the head is put back
  // untouched: metadata has its own tools precisely because find/replace over
  // YAML is how a facet silently stops being injected.
  const { head, body } = splitFrontmatter(raw);
  const positions = findOccurrences(body, find);
  if (positions.length === 0) {
    return {
      toolCallId,
      content:
        `Error: that 'find' text does not appear in the body of ${file}. ` +
        (head.includes(find)
          ? "It is in the frontmatter, which this tool never touches — use update_lore_meta (index.md) or update_facet_meta (a facet) for metadata."
          : "Read the file with read_lore_entity and copy the snippet exactly, whitespace and line breaks included."),
    };
  }

  const target = resolveEditTarget(toolCallId, args, positions.length, () =>
    // The lines are the *file's*, frontmatter counted — the same coordinates
    // search_text reports for a knowledge-base hit. Naming them turns an
    // ambiguity refusal into something the model can act on in this same
    // round, instead of a read to find out where the other matches were.
    positions.map((at) => lineOfOffset(raw, head.length + at)).join(", "),
  );
  if (typeof target === "object") return target;

  const gated = gate(toolCallId, ctx, "update", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  // Sliced rather than String.replace: a replacement containing `$&` or `$1`
  // would otherwise be expanded as a pattern reference, silently writing
  // something other than what was approved. Shared with propose_edit's apply
  // step, so "the third occurrence" means the same thing on both sides of the
  // app — `positions.length` is passed as the count because counting and
  // applying happen in the same call here, with no card in between for the
  // author to invalidate.
  const next = head + applyFindReplace(body, find, replace, positions.length, target);
  if (isMajorRewrite(raw, next)) {
    const skipped = await pauseForStep(
      toolCallId, ctx, gated.step,
      rewritePreview(`${entity.dirPath}/${file}`, entity, file, raw, next),
    );
    if (skipped) return skipped;
  }
  const backupPath = await backupFile(ctx.projectPath, `${entity.dirPath}/${file}`);
  await writeLoreBodyEdit(entity, file, raw, next);
  refreshFacetInSnapshot(entity, file, next);

  await syncLore(ctx, entity);
  const which = describeEditTarget(positions.length, target);
  return {
    toolCallId,
    content:
      `Replaced ${find.length} chars with ${replace.length} in ${file} on entity "${entity.name}"` +
      `${which ? ` (${which})` : ""}. The rest of the file, and its frontmatter, are unchanged.` +
      (backupPath ? ` Previous version backed up to ${backupPath}.` : "") +
      ` Plan step: ${gated.step.detail}.` +
      (await loreEditReceipt(entity.dirPath, file, raw, head.length, find, positions, target)),
    change: changeOf({
      projectPath: ctx.projectPath,
      path: `${entity.dirPath}/${file}`,
      entity: entity.name,
      before: raw,
      after: next,
      backupPath,
    }),
  };
}

/**
 * Which occurrence(s) an edit means, or the refusal to hand back.
 *
 * The three ways out of an ambiguous `find` are `propose_edit`'s, deliberately:
 * a model that has learned "make it unique, or say which one, or say all of
 * them" on the manuscript should not have to learn a different answer for the
 * knowledge base. Before this, the knowledge base had only the first of the
 * three, so repeated text — the same phrase in two facets' worth of prose, a
 * name in a timeline — was not addressable at all and the only way through was
 * `update_lore_file` re-emitting the whole entry.
 */
function resolveEditTarget(
  toolCallId: string,
  args: { occurrence?: number; replace_all?: boolean },
  hits: number,
  where: () => string,
): EditTarget | ToolResult {
  const all = args.replace_all === true;
  const nth = typeof args.occurrence === "number" ? args.occurrence : undefined;

  if (all && nth !== undefined) {
    return {
      toolCallId,
      content: "Error: pass either 'occurrence' or replace_all=true, not both.",
    };
  }
  if (nth !== undefined && (!Number.isInteger(nth) || nth < 1 || nth > hits)) {
    return {
      toolCallId,
      content:
        `Error: 'occurrence' must be a whole number between 1 and ${hits} — that text appears ${hits} time(s) ` +
        `in this file (on line(s) ${where()}).`,
    };
  }
  if (hits > 1 && !all && nth === undefined) {
    return {
      toolCallId,
      content:
        `Error: that 'find' text appears ${hits} times in this file, on line(s) ${where()}. ` +
        "Say which one you mean: include enough surrounding text to make 'find' unique, pass 'occurrence' " +
        "for the Nth, or pass replace_all=true to change every one.",
    };
  }
  return all ? "all" : nth;
}

/**
 * What the entry now says where the edit landed — the knowledge base's half of
 * §4.3.
 *
 * Until this existed a lore edit came back as "Replaced 12 chars with 15", from
 * which the model can tell that *something* was written and nothing about
 * whether the sentence it now sits in reads correctly. On the manuscript side
 * that gap was worth a whole extra round; here it was worth the same round and
 * additionally hid the failure mode that matters most in an entry — a snippet
 * that matched inside a neighbouring sentence and welded two of them together.
 *
 * Line numbers count the frontmatter, because those are the coordinates
 * everything else on this side reports (search_text's knowledge-base hits) and
 * two numbering schemes for one file is worse than none.
 */
async function loreEditReceipt(
  dirPath: string,
  file: string,
  before: string,
  headLength: number,
  find: string,
  positions: number[],
  target: EditTarget,
): Promise<string> {
  // Several places changed at once: the shifts accumulate down the file, so
  // there is no single region to show and no single number that describes what
  // moved. Saying so is the honest answer (propose_edit gives the same one).
  if (target === "all" && positions.length > 1) {
    return (
      ` ${positions.length} places changed, so line numbers below the first one have all moved —` +
      " read the entry again before relying on them."
    );
  }
  const at = positions[typeof target === "number" ? target - 1 : 0];
  if (at === undefined) return "";
  const from = lineOfOffset(before, headLength + at);
  const to = lineOfOffset(before, headLength + at + Math.max(0, find.length - 1));
  return appliedReceipt(`${dirPath}/${file}`, before, from, to);
}

/**
 * Replace a line region of an entity file — `rewrite_lines` for the knowledge
 * base (edit-loop-plan.md §14 L3). Same coordinate system as everything else
 * on this side: line numbers count the whole file, frontmatter included, and
 * come from `read_lore_entity`'s numbering. The frontmatter itself is refused
 * — a line-range rewrite over YAML is how a facet silently stops being
 * injected, which is the same reason `edit_lore_file` matches the body only.
 */
export async function rewriteLoreLinesTool(
  toolCallId: string,
  args: { entity?: string; file?: string; start_line?: number; end_line?: number; content?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const found = requireEntity(toolCallId, ctx, args.entity);
  if ("toolCallId" in found) return found;
  const entity = found;

  const checked = checkEntityFilename(toolCallId, args.file ?? "index.md");
  if (typeof checked !== "string") return checked;
  const file = checked;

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
      content: "Error: 'start_line' and 'end_line' must be whole numbers with start_line ≥ 1 and end_line ≥ start_line (read_lore_entity numbers the lines).",
    };
  }

  let raw: string;
  try {
    raw = await readEntityFile(entity.dirPath, file);
  } catch {
    return {
      toolCallId,
      content: `Error: "${file}" does not exist in entity "${entity.name}" (its files: ${facetFileList(entity)}).`,
    };
  }

  // The frontmatter's line span. `head` keeps the closing delimiter's whole
  // line, so its line count is exactly the lines a region may not touch.
  const { head } = splitFrontmatter(raw);
  const headLines = head === "" ? 0 : head.split("\n").length - (head.endsWith("\n") ? 1 : 0);
  if (from <= headLines) {
    return {
      toolCallId,
      content:
        `Error: lines 1-${headLines} of ${file} are its frontmatter, which this tool never touches — ` +
        "use update_lore_meta (index.md) or update_facet_meta (a facet) for metadata. The body starts " +
        `at line ${headLines + 1}.`,
    };
  }

  const slice = sliceLines(raw, from, to);
  if (!slice) {
    return {
      toolCallId,
      content: `Error: start_line ${from} is past the end of the file, which has ${countLines(raw)} line(s).`,
    };
  }
  // Same welding guard as the manuscript tool: the range carries its last
  // line's terminator, and a replacement without one would run the following
  // line onto this text.
  let replacement = args.content;
  if (slice.text.endsWith("\n") && replacement !== "" && !replacement.endsWith("\n")) {
    replacement += "\n";
  }
  if (replacement === slice.text) {
    return { toolCallId, content: `Lines ${from}-${slice.to} already read exactly like that — nothing to do.` };
  }

  const gated = gate(toolCallId, ctx, "update", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  const next = raw.slice(0, slice.start) + replacement + raw.slice(slice.start + slice.text.length);
  if (isMajorRewrite(raw, next)) {
    const skipped = await pauseForStep(
      toolCallId, ctx, gated.step,
      rewritePreview(`${entity.dirPath}/${file}`, entity, file, raw, next),
    );
    if (skipped) return skipped;
  }
  const backupPath = await backupFile(ctx.projectPath, `${entity.dirPath}/${file}`);
  await writeLoreBodyEdit(entity, file, raw, next);
  refreshFacetInSnapshot(entity, file, next);

  await syncLore(ctx, entity);
  return {
    toolCallId,
    content:
      `Rewrote lines ${from}-${slice.to} of ${file} on entity "${entity.name}".` +
      (backupPath ? ` Previous version backed up to ${backupPath}.` : "") +
      ` Plan step: ${gated.step.detail}.` +
      (await appliedReceipt(`${entity.dirPath}/${file}`, raw, from, slice.to)),
    change: changeOf({
      projectPath: ctx.projectPath,
      path: `${entity.dirPath}/${file}`,
      entity: entity.name,
      before: raw,
      after: next,
      backupPath,
    }),
  };
}
