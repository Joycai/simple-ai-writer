import {
  collectionViews,
  entityCollections,
  imageSlotChecklistText,
  isGalleryManifest,
  isHiddenFacetImageIsolated,
  isHiddenFacetIsolated,
  isPlainEntityFilename,
  outOfScopeCount,
  readEntityFile,
  scopeLoreIndex,
  slotChecklistText,
  UNGROUPED,
  type HiddenFacetAccess,
  type LoreEntity,
  type LoreIndex,
  type LoreScope,
} from "../lore";
import { findCategory, loreCategories } from "../profile/active";
import { categoryRef } from "../profile/model";
import { baseName } from "../paths";
import { numberLines } from "./lineEcho";
import type { ToolResult } from "./tools";
import { pageLines } from "./readPages";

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
export function scopeWhere(scope: readonly string[]): string {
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
