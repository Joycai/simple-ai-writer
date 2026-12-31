import { categoryFacetSlots, findFacetSlot } from "../../profile/active";
import {
  RESERVED_ENTITY_FILES,
  facetFileName,
  isPlainEntityFilename,
  parseFacetMeta,
  readEntityFile,
  saveFacetFile,
  withSlotDefaults,
  type FacetMeta,
  type LoreEntity,
  type LoreFacet,
} from "../../lore";
import { parseFrontmatter } from "../../fs/markdown";
import { publishLoreChanges } from "../../lore/stateGroups";
import { removeFile } from "../../fs/fileio";
import { backupFile, changeAfterWrite, changeOf, snapshotFile } from "../backup";
import type { ToolContext } from "../registry";
import { allEntityNames, findEntityByName, type ToolResult } from "../tools";
import { syncLore, gate } from "./planGate";

// ─── update_facet_meta / delete_lore_file (facet-level surgery) ──────────────

/**
 * Validate a model-supplied filename as a facet/attachment inside the entity
 * dir. The argument is model-controlled, so anything that could navigate out
 * ('/', '\', '..') is refused, as are the two app-managed reserved names.
 */
export function checkFacetFilename(toolCallId: string, file: string | undefined): ToolResult | string {
  const f = file?.trim();
  if (!f) {
    return { toolCallId, content: "Error: 'file' argument is required (the facet's .md filename inside the entity directory)." };
  }
  if (!isPlainEntityFilename(f)) {
    return { toolCallId, content: "Error: 'file' must be a plain .md filename inside the entity directory (no paths)." };
  }
  // Case-insensitive: the filesystems the app ships on are, so "Index.md" IS index.md.
  if (RESERVED_ENTITY_FILES.includes(f.toLowerCase())) {
    return {
      toolCallId,
      content: `Error: ${f} is app-managed and not a facet — use update_lore_file for index.md, and update_lore_image / delete_lore_image for the gallery.`,
    };
  }
  return f;
}

/** Drop a file from the run's entity snapshot (see relocateInSnapshot). */
function forgetFileInSnapshot(entity: LoreEntity, file: string): void {
  entity.mdFiles = (entity.mdFiles ?? []).filter((f) => f !== file);
  entity.facets = (entity.facets ?? []).filter((f) => f.file !== file);
}

/**
 * Resolve a model-supplied slot id against *this entity's* category schema.
 *
 * Checked per entity rather than as a global enum because a slot only means
 * anything inside the schema that declares it, and the error is where the model
 * learns which ones those are — no per-entity enum can reach the wire, since
 * tool schemas are built per preset, not per run.
 *
 * Returns the declared id (casing normalised), `null` for "no slot", or the
 * refusal to hand straight back.
 */
function resolveFacetSlotArg(
  toolCallId: string,
  entity: LoreEntity,
  raw: unknown,
): ToolResult | string | null {
  const wanted = typeof raw === "string" ? raw.trim() : "";
  if (!wanted) return null;
  const slot = findFacetSlot(entity.category, wanted);
  if (slot) return slot.id;
  const declared = categoryFacetSlots(entity.category);
  return {
    toolCallId,
    content: declared.length === 0
      ? `Error: category "${entity.category}" declares no facet slots, so 'slot' cannot be set here. Pass an empty string to clear it, or omit it.`
      : `Error: "${wanted}" is not a facet slot of category "${entity.category}". Its slots are: ${declared.map((sl) => sl.id).join(", ")}. Pass an empty string to clear the slot instead.`,
  };
}

function facetTriggerHint(meta: FacetMeta): string {
  return meta.mode === "auto" && !meta.group && meta.keys.length === 0
    ? " NOTE: add keywords to enable automatic keyword matching for this ungrouped facet."
    : "";
}

/**
 * create_lore_facet — the only tool that brings a facet into existence.
 *
 * It exists because the alternative was silent. A facet IS its frontmatter: a
 * `facet` title is what parseFacetMeta looks for, and a file without one is an
 * inert attachment that never reaches the injector. Every other write tool
 * either refuses a new file or writes exactly the bytes the model sent, so
 * "split this entry into facets" ran through update_lore_file, arrived without
 * that frontmatter, came back as `Wrote 出征装束.md`, and injected nothing —
 * a failure the author meets on the entry page weeks later, not in the run.
 * Generating the frontmatter here is what makes the outcome match the request.
 *
 * Two shapes, decided by `file`:
 *   - omitted — a brand-new facet, named after its title (collision-safe)
 *   - given   — promote an existing attachment, the agent's counterpart to the
 *               entry page's 「转为特征」 button. Its body is carried through
 *               verbatim when `content` is omitted: the text is already the
 *               author's, and re-sending it through the model is the one way to
 *               have it quietly paraphrased.
 */
export async function createLoreFacetTool(
  toolCallId: string,
  args: {
    entity?: string;
    title?: string;
    content?: string;
    file?: string;
    slot?: string;
    keys?: string[];
    group?: string;
    priority?: number;
    mode?: string;
    hidden?: boolean;
    hidden_note?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const entityName = args.entity?.trim();
  if (!entityName) return { toolCallId, content: "Error: 'entity' argument is required." };
  const entity = findEntityByName(ctx.loreIndex, entityName);
  if (!entity) {
    return {
      toolCallId,
      content: `Error: entity "${entityName}" not found. Available: ${allEntityNames(ctx.loreIndex) || "none"}`,
    };
  }

  const title = args.title?.trim();
  if (!title) {
    return {
      toolCallId,
      content: "Error: 'title' argument is required — what this facet is (an outfit, a form, a stretch of backstory). It names the file and heads the card the author reads.",
    };
  }

  // The filename is settled before anything is written: the plan gate below may
  // authorise exactly one file, and it has to be told which.
  let file: string;
  let existingBody: string | null = null;
  let existingRaw: string | null = null;
  if (args.file !== undefined) {
    const checked = checkFacetFilename(toolCallId, args.file);
    if (typeof checked !== "string") return checked;
    file = checked;
    try {
      const raw = await readEntityFile(entity.dirPath, file);
      if (parseFacetMeta(raw, file)) {
        return {
          toolCallId,
          content:
            `Error: "${file}" of entity "${entity.name}" is already a facet — this tool only creates one. ` +
            `Retune its metadata with update_facet_meta, rewrite its body with update_lore_file, or omit 'file' to add a separate facet.`,
        };
      }
      existingRaw = raw;
      existingBody = parseFrontmatter(raw).content; // an attachment: promote it
    } catch {
      // Nothing there yet — a plain create under the name the model chose.
    }
  } else {
    file = await facetFileName(entity.dirPath, title);
  }

  const body = args.content?.trim() ? args.content : existingBody;
  if (body === null || !body.trim()) {
    return {
      toolCallId,
      content: existingBody === null
        ? "Error: 'content' argument is required — the facet's body markdown (no frontmatter; it is generated from the other arguments)."
        : `Error: "${file}" has no text to promote — pass 'content' with the facet's body.`,
    };
  }

  if ("keys" in args && !Array.isArray(args.keys)) {
    return { toolCallId, content: "Error: 'keys' must be an array of strings." };
  }
  const keys = (args.keys ?? []).map((k) => String(k).trim()).filter(Boolean);

  const slot = resolveFacetSlotArg(toolCallId, entity, args.slot);
  if (slot !== null && typeof slot !== "string") return slot;

  const priority = "priority" in args ? Number(args.priority) : 0;
  if (!Number.isFinite(priority)) {
    return { toolCallId, content: "Error: 'priority' must be a number." };
  }
  const mode = args.mode ?? "auto";
  if (mode !== "auto" && mode !== "always" && mode !== "manual") {
    return { toolCallId, content: "Error: 'mode' must be one of: auto, always, manual." };
  }
  if ("hidden" in args && args.hidden !== undefined && typeof args.hidden !== "boolean") {
    return { toolCallId, content: "Error: 'hidden' must be a boolean." };
  }
  if ("hidden_note" in args && args.hidden_note !== undefined && typeof args.hidden_note !== "string") {
    return { toolCallId, content: "Error: 'hidden_note' must be a string." };
  }
  const hidden = args.hidden === true;
  const hiddenNote = hidden && args.hidden_note?.trim() ? args.hidden_note.trim() : undefined;

  // Only what the model left neutral is filled from the slot's defaults, so a
  // decision it actually made survives (see withSlotDefaults).
  const meta: FacetMeta = withSlotDefaults(
    {
      title, slot, keys, group: args.group?.trim() || null, priority, mode,
      ...(hidden ? { hidden: true, ...(hiddenNote ? { hiddenNote } : {}) } : {}),
    },
    entity.category, entity.stateGroups,
  );

  // Gated as "update" on the entity — the entity itself already exists — and a
  // plan that said "create the outfit facet" satisfies it too (plan.ts).
  const gated = gate(toolCallId, ctx, "update", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  // Only a promotion has a previous version to keep.
  const snap = existingBody === null
    ? null
    : await snapshotFile(ctx.projectPath, `${entity.dirPath}/${file}`);
  const backupPath = snap?.path ?? null;
  const published = await saveFacetFile(entity.dirPath, file, meta, body, existingRaw);
  meta.group = published.group;
  if (published.definitions) entity.stateGroups = published.definitions;

  if (!(entity.mdFiles ?? []).includes(file)) (entity.mdFiles ??= []).push(file);
  const snapshot: LoreFacet = { file, ...meta, slot: meta.slot ?? null, charCount: body.length };
  const at = (entity.facets ?? []).findIndex((f) => f.file === file);
  if (at >= 0) entity.facets[at] = snapshot;
  else (entity.facets ??= []).push(snapshot);

  await syncLore(ctx, entity);
  return {
    toolCallId,
    content:
      `${existingBody === null ? "Created" : "Promoted the attachment"} ${file} on entity "${entity.name}" as facet "${meta.title}": ` +
      `slot=${meta.slot ?? "none"}, keys=[${meta.keys.join(", ")}], group=${meta.group ?? "none"}, priority=${meta.priority}, mode=${meta.mode}` +
      (meta.hidden ? `, hidden=true${meta.hiddenNote ? ` (${meta.hiddenNote})` : ""}` : "") + "." +
      (existingBody !== null && !args.content?.trim() ? " Its text was carried through unchanged." : "") +
      facetTriggerHint(meta) +
      (backupPath ? ` Previous version backed up to ${backupPath}.` : "") +
      ` Plan step: ${gated.step.detail}. The lore index has been refreshed.`,
    change: await changeAfterWrite({
      projectPath: ctx.projectPath,
      path: `${entity.dirPath}/${file}`,
      entity: entity.name,
      before: snap?.text,
      backupPath,
    }),
  };
}

export async function updateFacetMetaTool(
  toolCallId: string,
  args: {
    entity?: string;
    file?: string;
    title?: string;
    slot?: string | null;
    keys?: string[];
    group?: string | null;
    priority?: number;
    mode?: string;
    hidden?: boolean;
    hidden_note?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const entityName = args.entity?.trim();
  if (!entityName) return { toolCallId, content: "Error: 'entity' argument is required." };
  const entity = findEntityByName(ctx.loreIndex, entityName);
  if (!entity) {
    return {
      toolCallId,
      content: `Error: entity "${entityName}" not found. Available: ${allEntityNames(ctx.loreIndex) || "none"}`,
    };
  }

  const checked = checkFacetFilename(toolCallId, args.file);
  if (typeof checked !== "string") return checked;
  const file = checked;

  // Read from disk rather than trusting the run snapshot. Belt and braces since
  // syncLore landed, but still the correct behaviour on its own terms: the
  // frontmatter on disk is the source of truth, and the body below has to be
  // carried through verbatim. It also remains the only thing that works on a
  // surface with no rescan.
  let raw: string;
  try {
    raw = await readEntityFile(entity.dirPath, file);
  } catch {
    const known = (entity.mdFiles ?? []).filter((f) => !RESERVED_ENTITY_FILES.includes(f));
    return {
      toolCallId,
      content: `Error: "${file}" does not exist in entity "${entity.name}". Its facet files are: ${known.join(", ") || "none"}. Create one with create_lore_facet.`,
    };
  }

  const current = parseFacetMeta(raw, file);
  if (!current) {
    return {
      toolCallId,
      content:
        `Error: "${file}" is not a facet — it has no \`facet\` field in its frontmatter, so it is an inert attachment that is never injected. ` +
        `Turn it into one with create_lore_facet(entity, title, file: "${file}"), which keeps its text; use update_lore_file to rewrite the text itself.`,
    };
  }

  const touches = ["title", "slot", "keys", "group", "priority", "mode", "hidden", "hidden_note"].filter((k) => k in args);
  if (touches.length === 0) {
    return {
      toolCallId,
      content: "Error: pass at least one of title / slot / keys / group / priority / mode / hidden / hidden_note — this tool only edits facet metadata, not the body (use update_lore_file for the text).",
    };
  }

  const next: FacetMeta = {
    title: args.title?.trim() || current.title,
    // Carried when untouched: dropping it would silently unclassify the facet.
    slot: current.slot,
    keys: current.keys,
    group: current.group,
    priority: current.priority,
    mode: current.mode,
    ...(current.hidden ? { hidden: true } : {}),
    ...(current.hidden && current.hiddenNote ? { hiddenNote: current.hiddenNote } : {}),
    imageIds: current.imageIds,
    modelImageIds: current.modelImageIds,
  };
  if ("slot" in args) {
    // "" clears the classification; anything else is normalised to the casing
    // the entity's own category declares.
    const slot = resolveFacetSlotArg(toolCallId, entity, args.slot);
    if (slot !== null && typeof slot !== "string") return slot;
    next.slot = slot;
  }
  if ("keys" in args) {
    if (!Array.isArray(args.keys)) {
      return { toolCallId, content: "Error: 'keys' must be an array of strings." };
    }
    next.keys = args.keys.map((k) => String(k).trim()).filter(Boolean);
  }
  if ("group" in args) {
    const g = typeof args.group === "string" ? args.group.trim() : "";
    next.group = g || null;
  }
  if ("priority" in args) {
    const p = Number(args.priority);
    if (!Number.isFinite(p)) return { toolCallId, content: "Error: 'priority' must be a number." };
    next.priority = p;
  }
  if ("mode" in args) {
    if (args.mode !== "auto" && args.mode !== "always" && args.mode !== "manual") {
      return { toolCallId, content: "Error: 'mode' must be one of: auto, always, manual." };
    }
    next.mode = args.mode;
  }
  if ("hidden" in args && args.hidden !== undefined) {
    if (typeof args.hidden !== "boolean") {
      return { toolCallId, content: "Error: 'hidden' must be a boolean." };
    }
    if (args.hidden) next.hidden = true;
    else {
      next.hidden = false;
      delete next.hiddenNote;
    }
  }
  if ("hidden_note" in args && args.hidden_note !== undefined) {
    if (typeof args.hidden_note !== "string") {
      return { toolCallId, content: "Error: 'hidden_note' must be a string." };
    }
    const trimmed = args.hidden_note.trim();
    if (next.hidden && trimmed) next.hiddenNote = trimmed;
    else delete next.hiddenNote;
  }

  // Gated as "update" like update_lore_file — same tool-vs-plan-wording gap,
  // same fix: checkPlan also accepts a "create" step here when this is metadata
  // for a facet the plan called newly-created (plan.ts).
  const gated = gate(toolCallId, ctx, "update", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  // Only the frontmatter is rewritten — the body is carried through verbatim,
  // which is the whole point: retuning keys must not risk the model quietly
  // paraphrasing the prose on its way past.
  const body = parseFrontmatter(raw).content;
  const backupPath = await backupFile(ctx.projectPath, `${entity.dirPath}/${file}`);
  const published = await saveFacetFile(entity.dirPath, file, next, body, raw);
  next.group = published.group;
  if (published.definitions) entity.stateGroups = published.definitions;

  const at = (entity.facets ?? []).findIndex((f) => f.file === file);
  // `slot` is optional on FacetMeta and definite on LoreFacet — the run's index
  // must say "unclassified", not "unknown".
  const snapshot: LoreFacet = {
    file,
    ...next,
    hidden: next.hidden ? true : undefined,
    slot: next.slot ?? null,
    charCount: body.length,
  };
  if (at >= 0) entity.facets[at] = snapshot;
  else (entity.facets ??= []).push(snapshot);

  await syncLore(ctx, entity);
  return {
    toolCallId,
    content:
      `Updated facet metadata of ${file} ("${next.title}") on entity "${entity.name}": ` +
      `slot=${next.slot ?? "none"}, keys=[${next.keys.join(", ")}], group=${next.group ?? "none"}, priority=${next.priority}, mode=${next.mode}` +
      (next.hidden ? `, hidden=true${next.hiddenNote ? ` (${next.hiddenNote})` : ""}` : ", hidden=false") + `. ` +
      `The body was left untouched.` +
      facetTriggerHint(next) +
      (backupPath ? ` Previous version backed up to ${backupPath}.` : "") +
      ` Plan step: ${gated.step.detail}.`,
    // Only the frontmatter moved, and that is exactly what the record shows —
    // the body being byte-identical either side is the claim worth being able
    // to check.
    change: await changeAfterWrite({
      projectPath: ctx.projectPath,
      path: `${entity.dirPath}/${file}`,
      entity: entity.name,
      before: raw,
      backupPath,
    }),
  };
}

export async function deleteLoreFileTool(
  toolCallId: string,
  args: { entity?: string; file?: string; reason?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const entityName = args.entity?.trim();
  if (!entityName) return { toolCallId, content: "Error: 'entity' argument is required." };
  const entity = findEntityByName(ctx.loreIndex, entityName);
  if (!entity) {
    return {
      toolCallId,
      content: `Error: entity "${entityName}" not found. Available: ${allEntityNames(ctx.loreIndex) || "none"}`,
    };
  }

  const checked = checkFacetFilename(toolCallId, args.file);
  if (typeof checked !== "string") return checked;
  const file = checked;

  // "delete" has no create/update ambiguity to paper over (unlike the write
  // tools above) — an exact match is correct here, deliberately not routed
  // through the same fallback.
  const gated = gate(toolCallId, ctx, "delete", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  // The backup IS the recovery path here, so a missing source is an error
  // rather than a no-op — silently "succeeding" would let the model report a
  // deletion the author can never inspect.
  const targetPath = `${entity.dirPath}/${file}`;
  const snap = await snapshotFile(ctx.projectPath, targetPath);
  if (!snap) {
    const known = (entity.mdFiles ?? []).filter((f) => !RESERVED_ENTITY_FILES.includes(f));
    return {
      toolCallId,
      content: `Error: "${file}" does not exist in entity "${entity.name}". Its facet files are: ${known.join(", ") || "none"}.`,
    };
  }
  const backupPath = snap.path;
  if (parseFacetMeta(snap.text, file)) {
    await publishLoreChanges(entity.dirPath, [{ file, expected: snap.text, content: null, remove: true }]);
  } else {
    await removeFile(targetPath);
  }
  forgetFileInSnapshot(entity, file);

  await syncLore(ctx, entity);
  return {
    toolCallId,
    content:
      `Deleted ${file} from entity "${entity.name}". Backed up to ${backupPath} first, so it can be restored. ` +
      `Plan step: ${gated.step.detail}.`,
    change: changeOf({
      projectPath: ctx.projectPath,
      path: targetPath,
      entity: entity.name,
      before: snap.text,
      backupPath,
    }),
  };
}
