import {
  RESERVED_ENTITY_FILES,
  isGalleryManifest,
  isPlainEntityFilename,
  parseFacetMeta,
  writeEntityFile,
  type LoreEntity,
} from "../../lore";
import { publishLoreChanges } from "../../lore/stateGroups";
import type { ToolContext } from "../registry";
import { allEntityNames, findEntityByName, type ToolResult } from "../tools";

/**
 * Validate a model-supplied filename as a writable file inside the entity dir.
 * The argument is model-controlled, so anything that could navigate ('/', '\',
 * '..') is refused, as is the app-managed gallery file. index.md IS allowed
 * here — `checkFacetFilename` is the stricter variant for the tools that may
 * only touch facets.
 */
export function checkEntityFilename(toolCallId: string, raw: unknown): ToolResult | string {
  const file = String(raw ?? "").trim();
  if (!isPlainEntityFilename(file)) {
    return {
      toolCallId,
      content: "Error: 'file' must be a plain .md filename inside the entity directory (no paths).",
    };
  }
  if (isGalleryManifest(file)) {
    return {
      toolCallId,
      content:
        "Error: images.md is app-managed and cannot be written directly — change the gallery with update_lore_image / delete_lore_image / copy_lore_file / generate_image instead.",
    };
  }
  return file;
}

// ─── update_lore_meta / append_lore_file / edit_lore_file ────────────────────

/**
 * Surgical alternatives to `update_lore_file`.
 *
 * Whole-file replacement is the only *complete* write — every change can be
 * expressed as "send the new file" — but it is the wrong instrument for the
 * three commonest edits, and expensively so. To fix one line of `summary`, to
 * add a paragraph, or to correct one sentence, the model must first read the
 * entity back and then re-emit every character of it: the content is paid for
 * twice, and each re-emitted character is one the model can quietly paraphrase
 * on the way past. That is the failure the author never catches, because the
 * diff they would have to read is the whole file.
 *
 * So the split `update_facet_meta` already made for facet metadata is made for
 * the rest of an entity:
 *
 *   update_lore_meta  — index.md frontmatter only; the body is carried through
 *   append_lore_file  — adds at the end; nothing existing is re-sent at all
 *   edit_lore_file    — one unique find/replace inside the body
 *
 * All three read from disk and put the frontmatter block back byte-for-byte
 * (`splitFrontmatter`) or regenerate it from typed fields (update_lore_meta).
 * That is what makes the structural validation `update_lore_file` performs
 * unnecessary here rather than merely skipped: a write that cannot reach the
 * frontmatter cannot change a category, cannot drop a `name`, and cannot
 * deactivate a facet by losing its `facet:` field.
 */

/**
 * Split a lore file into its frontmatter block and everything after it, such
 * that `head + body === raw`.
 *
 * Deliberately not `parseFrontmatter`, which trimStart()s the body and hands
 * back parsed data: these tools need the head as the *original bytes*, so
 * putting it back cannot reformat YAML the author hand-wrote.
 */
export function splitFrontmatter(raw: string): { head: string; body: string } {
  if (!raw.startsWith("---")) return { head: "", body: raw };
  const end = raw.indexOf("\n---", 4);
  if (end === -1) return { head: "", body: raw };
  // Keep the remainder of the closing delimiter's line with the head, so the
  // body starts at a line boundary.
  const nl = raw.indexOf("\n", end + 4);
  const cut = nl === -1 ? raw.length : nl + 1;
  return { head: raw.slice(0, cut), body: raw.slice(cut) };
}

/** Resolve a model-supplied entity name, or the error to hand straight back. */
export function requireEntity(
  toolCallId: string,
  ctx: ToolContext,
  raw: string | undefined,
): LoreEntity | ToolResult {
  const name = raw?.trim();
  if (!name) return { toolCallId, content: "Error: 'entity' argument is required." };
  const entity = findEntityByName(ctx.loreIndex, name);
  if (!entity) {
    return {
      toolCallId,
      content: `Error: entity "${name}" not found. Available: ${allEntityNames(ctx.loreIndex) || "none"}`,
    };
  }
  return entity;
}

/** The entity's own .md files, for the "which files are there?" error text. */
export function facetFileList(entity: LoreEntity): string {
  const known = (entity.mdFiles ?? []).filter((f) => !RESERVED_ENTITY_FILES.includes(f));
  return known.join(", ") || "none";
}

/**
 * Re-derive a facet's cached body length after a body-only write, so the run
 * snapshot's token estimates don't lag the file. Re-parsing rather than
 * measuring by hand keeps `charCount` defined in exactly one place
 * (`parseFacetMeta`), which is where the UI reads it from.
 */
export function refreshFacetInSnapshot(entity: LoreEntity, file: string, raw: string): void {
  const at = (entity.facets ?? []).findIndex((f) => f.file === file);
  if (at < 0) return;
  const parsed = parseFacetMeta(raw, file);
  if (parsed) entity.facets[at] = parsed;
}

/** A body-only rewrite must not overwrite a concurrent facet association edit. */
export async function writeLoreBodyEdit(entity: LoreEntity, file: string, raw: string, content: string): Promise<void> {
  if (file !== "index.md" && parseFacetMeta(raw, file)) {
    await publishLoreChanges(entity.dirPath, [{ file, expected: raw, content }]);
  } else {
    await writeEntityFile(entity.dirPath, file, content);
  }
}
