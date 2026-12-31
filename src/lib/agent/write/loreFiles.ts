import { loreCategoryIds } from "../../profile/active";
import {
  concreteScopeCollections,
  createEntityWithContent,
  normalizeCollections,
  sameCollection,
  parseFacetMeta,
  readEntityFile,
  saveEntityMetaAndBody,
  slugifyEntityId,
  uniqueEntityId,
  writeEntityFile,
  type CategoryId,
} from "../../lore";
import { parseFrontmatter } from "../../fs/markdown";
import { publishLoreChanges } from "../../lore/stateGroups";
import { isMajorRewrite } from "../destructive";
import { changeAfterWrite, changeOf, snapshotFile } from "../backup";
import type { ToolContext } from "../registry";
import { allEntityNames, findEntityByName, type ToolResult } from "../tools";
import { withAlias } from "./shared";
import {
  syncLore,
  MERGE_ALIAS_HINT,
  NO_CATEGORY_TOOL_HINT,
  gate,
  pauseForStep,
  rewritePreview,
  currentText,
} from "./planGate";
import { checkEntityFilename, splitFrontmatter, requireEntity, refreshFacetInSnapshot } from "./loreSnapshot";
export { checkEntityFilename, requireEntity, facetFileList } from "./loreSnapshot";
export { appendLoreFileTool, editLoreFileTool, rewriteLoreLinesTool } from "./loreBody";
export { checkFacetFilename, createLoreFacetTool, updateFacetMetaTool, deleteLoreFileTool } from "./loreFacets";

/**
 * Lore writes on an entry's files: creating an entry or facet, updating / appending to / editing its files, facet surgery.
 *
 * Part of the L1/L2 write tools, split out of `writeTools.ts` by section
 * (docs/feature/code-structure-plan.md P6); `writeTools.ts` re-exports the
 * tools, so importers keep one address. The policy every handler follows is
 * in that file's header.
 */


// ─── create_lore_entity ──────────────────────────────────────────────────────

export async function createLoreEntityTool(
  toolCallId: string,
  args: { name?: string; category?: string; summary?: string; aliases?: string[]; content?: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  const name = args.name?.trim();
  if (!name) return { toolCallId, content: "Error: 'name' argument is required." };

  const categoryIds = loreCategoryIds();
  const category = args.category as CategoryId;
  if (!category || !categoryIds.includes(category)) {
    return {
      toolCallId,
      content: `Error: 'category' must be one of: ${categoryIds.join(", ")}. ${NO_CATEGORY_TOOL_HINT}`,
    };
  }

  const content = args.content?.trim();
  if (!content) {
    return {
      toolCallId,
      content:
        "Error: 'content' argument is required — the entity's body markdown (do not include frontmatter; it is generated from the other arguments).",
    };
  }

  const existing = findEntityByName(ctx.loreIndex, name);
  if (existing) {
    return {
      toolCallId,
      content: `Error: an entity named "${existing.name}" already exists (category: ${existing.category}). Use update_lore_file to modify it instead.`,
    };
  }

  const gated = gate(toolCallId, ctx, "create", name);
  if ("refusal" in gated) return gated.refusal;

  const aliases = (args.aliases ?? []).map((a) => String(a).trim()).filter(Boolean);
  const summary = args.summary?.trim() ?? "";
  const entityId = await uniqueEntityId(ctx.projectPath, category, slugifyEntityId(name));
  // Filed into every real collection in the active 取材范围: an entry created
  // inside a narrowed working set that lands 未归集 would vanish from the very
  // list the model just read (see ToolContext.loreScope). A scope of only
  // 未归集 (or none) files it nowhere — which is already in scope.
  const collections = concreteScopeCollections(ctx.loreScope ?? null);
  const dirPath = await createEntityWithContent(
    ctx.projectPath, category, entityId, name, aliases, summary, content,
    { collections },
  );

  // Insert into the run snapshot before resyncing, mirroring what
  // relocateInSnapshot does for move/delete. syncLore overwrites this with disk
  // truth a line later on any surface that can rescan — this is what keeps the
  // new entity resolvable on one that cannot, or when the rescan fails.
  (ctx.loreIndex[category] ??= []).push({
    id: entityId, category, dirPath, name, aliases, summary, collections,
    // refs stays empty even if the body the model just wrote cites something:
    // syncLore's rescan is what fills it, same as facets. Guessing here would
    // be a second parser to keep in step with `readEntity`'s.
    avatarPath: null, mdFiles: ["index.md"], images: [], facets: [], refs: [],
  });
  await syncLore(ctx);
  return {
    toolCallId,
    content:
      `Created lore entity "${name}" (category: ${category}) at ${dirPath}. ` +
      `Plan step: ${gated.step.detail}. The lore index has been refreshed.`,
    // The entry as it actually landed: the frontmatter around the model's text
    // is composed down in the lore layer, so nothing up here holds the file.
    change: await changeAfterWrite({
      projectPath: ctx.projectPath,
      path: `${dirPath}/index.md`,
      entity: name,
    }),
  };
}

// ─── update_lore_file ────────────────────────────────────────────────────────

/** 一行能读的归属，给拒绝信息用；未归集说成 none 而不是一对空方括号。 */
function collectionLine(names: readonly string[]): string {
  return names.length ? names.map((c) => `"${c}"`).join(", ") : "none";
}

export async function updateLoreFileTool(
  toolCallId: string,
  args: { entity?: string; file?: string; content?: string },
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

  const checked = checkEntityFilename(toolCallId, args.file ?? "index.md");
  if (typeof checked !== "string") return checked;
  const file = checked;

  let content = args.content ?? "";
  if (!content.trim()) {
    return { toolCallId, content: "Error: 'content' argument is required (the complete new file content)." };
  }
  const replacing = await currentText(entity.dirPath, file);
  const previousFacet = file !== "index.md" && replacing !== null ? parseFacetMeta(replacing, file) : null;
  const sentFacet = file !== "index.md" ? parseFacetMeta(content, file) : null;

  // ── Structural validation before any disk write ──
  if (file === "index.md") {
    const { data } = parseFrontmatter(content);
    // 盘上现在写着什么，是这三条纪律（改名 / 换分类 / 归属与封面）的唯一依据：
    // `ctx.loreIndex` 是运行开始时的快照，同一次运行里的 file_lore_entries、或者
    // 作者在别处的一次归集，改的都是盘上这一行。读不出来就退回快照——没有 index.md
    // 的条目照样存在（扫描器允许），不该因此拒绝一次写入。
    let onDisk: Record<string, unknown> = {};
    try {
      onDisk = parseFrontmatter(await readEntityFile(entity.dirPath, "index.md")).data;
    } catch {
      onDisk = { collections: entity.collections ?? [], cover: entity.cover ?? null };
    }
    if (typeof data.name !== "string" || !data.name.trim()) {
      return {
        toolCallId,
        content:
          "Error: index.md must start with YAML frontmatter containing at least `name` (plus `aliases`, `category`, `summary`). Send the complete file including frontmatter.",
      };
    }
    if (typeof data.category === "string" && data.category !== entity.category) {
      return {
        toolCallId,
        content: `Error: changing the category (${entity.category} → ${data.category}) is not supported by this tool — keep \`category: ${entity.category}\`.`,
      };
    }
    // A rename through a whole-file write would bypass everything
    // move_lore_entity does on purpose: the clash check against other entities'
    // names/aliases, keeping the old name as an alias, and relocating the
    // folder. Same funnel discipline as the category line above.
    if (data.name.trim() !== entity.name) {
      return {
        toolCallId,
        content: `Error: renaming (${entity.name} → ${data.name.trim()}) is not supported by this tool — keep \`name: ${entity.name}\` and use move_lore_entity to rename (it checks name clashes and keeps the old name as an alias).`,
      };
    }
    // The dict flag marks a translation dictionary — the author's own switch in
    // the entry editor, which no agent write may flip (same policy as
    // update_lore_meta, which carries it through untouched).
    const wantsDict = data.dict === true || data.dict === "true";
    if (wantsDict !== !!entity.dict) {
      return {
        toolCallId,
        content: `Error: the \`dict\` flag is set by the author in the entry editor and cannot be changed by the agent — ${entity.dict ? "keep `dict: true`" : "omit the `dict` line"}.`,
      };
    }
    // 归属和封面不是正文，agent 也没有在这里改它们的正当路子：归属走方案门下的
    // file_lore_entries，封面只有作者在 lightbox 里设。而重发整份 frontmatter 时
    // 漏掉一行是最容易发生的事——漏掉的后果是这一条静静掉出它所有的集合。所以照
    // `dict` 的老规矩拒绝，并把该照抄的那一行原样交回去。
    const diskCollections = normalizeCollections(onDisk.collections);
    const sentCollections = normalizeCollections(data.collections);
    if (
      sentCollections.length !== diskCollections.length ||
      !diskCollections.every((c, i) => sameCollection(c, sentCollections[i]))
    ) {
      return {
        toolCallId,
        content:
          `Error: this write would change the entry's collections (${collectionLine(diskCollections)} → ${collectionLine(sentCollections)}). ` +
          "Filing is the author's, and it goes through file_lore_entries — never through a whole-file write. " +
          "If you do not have that tool, it is because it loads only once the author approves a plan step whose `target` is 'collection': call propose_lore_plan again with that step, then file. " +
          (diskCollections.length
            ? `Resend the file with this line in the frontmatter, exactly: \`collections: [${diskCollections.map((c) => JSON.stringify(c)).join(", ")}]\``
            : "Resend the file with no `collections` line at all."),
      };
    }
    const diskCover = typeof onDisk.cover === "string" && onDisk.cover.trim() ? onDisk.cover.trim() : null;
    const sentCover = typeof data.cover === "string" && data.cover.trim() ? data.cover.trim() : null;
    if (diskCover !== sentCover) {
      return {
        toolCallId,
        content:
          `Error: \`cover\` names the entry's header picture and is set by the author in the gallery lightbox — this tool cannot change it. ` +
          (diskCover ? `Keep \`cover: ${JSON.stringify(diskCover)}\`.` : "Omit the `cover` line."),
      };
    }
    // Same rule as update_lore_meta: only the aliases this write introduces are
    // vetted, so a pre-existing collision never blocks an unrelated edit.
    if (Array.isArray(data.aliases)) {
      const nextAliases = data.aliases.map((a) => String(a).trim()).filter(Boolean);
      const added = nextAliases.filter(
        (a) => !(entity.aliases ?? []).some((b) => b.toLowerCase() === a.toLowerCase()),
      );
      for (const alias of added) {
        const clash = findEntityByName(ctx.loreIndex, alias);
        if (clash && clash !== entity) {
          return {
            toolCallId,
            content: `Error: the alias "${alias}" already resolves to entity "${clash.name}" (category: ${clash.category}) — both would become unresolvable by name. ${MERGE_ALIAS_HINT}`,
          };
        }
      }
    }
  } else if (previousFacet || entity.facets.some((f) => f.file === file)) {
    // Existing facet must remain a parseable facet.
    if (!sentFacet) {
      return {
        toolCallId,
        content:
          `Error: ${file} is a facet file — the new content must keep frontmatter with a \`facet\` title (plus \`keys\`, optional \`group\`/\`priority\`/\`mode\`), otherwise it would stop being injected.`,
      };
    }
  }
  if (sentFacet) {
    const fields = ["imageIds", "modelImageIds"] as const;
    const { data } = parseFrontmatter(content);
    const firstLine = content.indexOf("\n") + 1;
    const eol = content[firstLine - 2] === "\r" ? "\r\n" : "\n";
    const firstField = splitFrontmatter(content).head.split("\n").slice(1)
      .find(line => line.trim() && !line.trimStart().startsWith("#"));
    const indent = firstField?.match(/^[ \t]*/)?.[0] ?? "";
    const carry = fields.filter(field => !(field in data) && previousFacet?.[field]?.length);
    if (carry.length) {
      const lines = carry.map(field => `${indent}${field}: ${JSON.stringify(previousFacet?.[field])}${eol}`).join("");
      content = content.slice(0, firstLine) + lines + content.slice(firstLine);
    }
    const rewritten = carry.length ? parseFacetMeta(content, file) : sentFacet;
    if (fields.some(field => JSON.stringify(rewritten?.[field] ?? []) !== JSON.stringify(previousFacet?.[field] ?? []))) {
      return {
        toolCallId,
        content: "Error: the author manages this facet's image links and sending options. Leave imageIds and modelImageIds unchanged, or omit them to keep them.",
      };
    }
    const effectiveHidden = "hidden" in data
      ? (data.hidden === true || data.hidden === "true")
      : !!previousFacet?.hidden;
    const carryLines: string[] = [];
    if (!("hidden" in data) && previousFacet?.hidden) {
      carryLines.push(`${indent}hidden: true${eol}`);
    }
    if (effectiveHidden && !("hiddenNote" in data) && !("hidden_note" in data) && previousFacet?.hiddenNote) {
      carryLines.push(`${indent}hiddenNote: ${JSON.stringify(previousFacet.hiddenNote)}${eol}`);
    }
    if (carryLines.length) {
      content = content.slice(0, firstLine) + carryLines.join("") + content.slice(firstLine);
    }
  }

  // Gated last, so a step only counts as fulfilled once a write really happens.
  const gated = gate(toolCallId, ctx, "update", entity.name, file);
  if ("refusal" in gated) return gated.refusal;

  // A whole-file write is the one that can quietly replace an entry wholesale.
  if (replacing !== null && isMajorRewrite(replacing, content)) {
    const skipped = await pauseForStep(
      toolCallId, ctx, gated.step,
      rewritePreview(`${entity.dirPath}/${file}`, entity, file, replacing, content),
    );
    if (skipped) return skipped;
  }

  const targetPath = `${entity.dirPath}/${file}`;
  const snap = await snapshotFile(ctx.projectPath, targetPath);
  const backupPath = snap?.path ?? null;
  if (sentFacet) await publishLoreChanges(entity.dirPath, [{ file, expected: replacing, content }]);
  else await writeEntityFile(entity.dirPath, file, content);
  refreshFacetInSnapshot(entity, file, content);

  await syncLore(ctx, entity);
  const suffix = backupPath
    ? `Previous version backed up to ${backupPath}.`
    : "This is a new file (no backup needed).";
  // A new .md that is not a facet is an attachment, and an attachment is never
  // injected. Reporting that plainly is the difference between the model fixing
  // it in the next round and the author finding it on the entry page weeks
  // later — which is exactly how this tool used to swallow "split into facets".
  const inert =
    !backupPath && file !== "index.md" && !parseFacetMeta(content, file)
      ? ` NOTE: ${file} has no \`facet\` frontmatter, so it is an inert ATTACHMENT and will never be injected. ` +
        `If it was meant to be a facet, call create_lore_facet(entity, title, file: "${file}") — it keeps this text and adds the frontmatter.`
      : "";
  return {
    toolCallId,
    content:
      `Wrote ${file} of entity "${entity.name}". ${suffix}` + inert + " " +
      `Plan step: ${gated.step.detail}. The lore index has been refreshed.`,
    change: changeOf({
      projectPath: ctx.projectPath,
      path: targetPath,
      entity: entity.name,
      before: snap?.text,
      after: content,
      backupPath,
    }),
  };
}

export async function updateLoreMetaTool(
  toolCallId: string,
  args: { entity?: string; summary?: string; aliases?: string[]; add_aliases?: string[] },
  ctx: ToolContext,
): Promise<ToolResult> {
  const found = requireEntity(toolCallId, ctx, args.entity);
  if ("toolCallId" in found) return found;
  const entity = found;

  const touches = ["summary", "aliases", "add_aliases"].filter((k) => k in args);
  if (touches.length === 0) {
    return {
      toolCallId,
      content:
        "Error: pass at least one of summary / aliases / add_aliases. This tool edits index.md's frontmatter only — " +
        "for the body use edit_lore_file or append_lore_file, and for the name or category use move_lore_entity (both move the folder).",
    };
  }
  if ("aliases" in args && "add_aliases" in args) {
    return {
      toolCallId,
      content: "Error: pass either 'aliases' (replaces the whole list) or 'add_aliases' (appends to it), not both.",
    };
  }

  // Disk is the source of truth for what the frontmatter currently says, and
  // the body has to be carried through verbatim — same reasoning as
  // update_facet_meta, and the only thing that works on a surface with no
  // rescan. A missing index.md is not an error: the entity exists (it was
  // scanned), so this rebuilds one from the scanned metadata.
  let body = `# ${entity.name}\n`;
  let name = entity.name;
  let aliases = entity.aliases ?? [];
  let summary = entity.summary;
  // 归属与封面同样从盘上读，而不是让 `saveEntityMetaAndBody` 从手上这份 entity 补
  // 默认值：`ctx.loreIndex` 是运行开始时的快照，而同一次运行里的 `file_lore_entries`
  // （以及作者在别处的一次归集）都改的是盘上这一行。信快照的话，改一句简介就会把
  // 那次归集静静写回旧值——作者收不到任何提示。
  let collections = entity.collections ?? [];
  let cover = entity.cover ?? null;
  try {
    const parsed = parseFrontmatter(await readEntityFile(entity.dirPath, "index.md"));
    body = parsed.content;
    if (typeof parsed.data.name === "string" && parsed.data.name.trim()) name = parsed.data.name.trim();
    if (Array.isArray(parsed.data.aliases)) {
      aliases = parsed.data.aliases.map((a) => String(a).trim()).filter(Boolean);
    }
    if (typeof parsed.data.summary === "string") summary = parsed.data.summary;
    collections = normalizeCollections(parsed.data.collections);
    cover = typeof parsed.data.cover === "string" && parsed.data.cover.trim()
      ? parsed.data.cover.trim()
      : null;
  } catch {
    // no index.md — rebuilt below from the scanned metadata
  }

  const aliasesBefore = aliases;
  if ("summary" in args) {
    if (typeof args.summary !== "string") {
      return { toolCallId, content: "Error: 'summary' must be a string." };
    }
    summary = args.summary.trim();
  }
  if ("aliases" in args) {
    if (!Array.isArray(args.aliases)) {
      return { toolCallId, content: "Error: 'aliases' must be an array of strings (it replaces the current list)." };
    }
    aliases = args.aliases.map((a) => String(a).trim()).filter(Boolean);
  }
  if ("add_aliases" in args) {
    if (!Array.isArray(args.add_aliases)) {
      return { toolCallId, content: "Error: 'add_aliases' must be an array of strings." };
    }
    for (const raw of args.add_aliases) {
      const alias = String(raw).trim();
      if (alias) aliases = withAlias(aliases, alias);
    }
  }

  // An alias another entity already answers to would make both unresolvable by
  // name — the same ambiguity move_lore_entity refuses on a rename. Only the
  // aliases this call introduces are checked: a collision that predates the
  // call is not something a summary edit should be blocked on, and refusing it
  // would leave the author no way to fix the entry from here.
  const added = aliases.filter(
    (a) => !aliasesBefore.some((b) => b.toLowerCase() === a.toLowerCase()),
  );
  for (const alias of added) {
    const clash = findEntityByName(ctx.loreIndex, alias);
    if (clash && clash !== entity) {
      return {
        toolCallId,
        content: `Error: the alias "${alias}" already resolves to entity "${clash.name}" (category: ${clash.category}) — both would become unresolvable by name. ${MERGE_ALIAS_HINT}`,
      };
    }
  }

  const gated = gate(toolCallId, ctx, "update", entity.name, "index.md");
  if ("refusal" in gated) return gated.refusal;

  const indexPath = `${entity.dirPath}/index.md`;
  const snap = await snapshotFile(ctx.projectPath, indexPath);
  const backupPath = snap?.path ?? null;
  await saveEntityMetaAndBody(
    ctx.projectPath,
    entity,
    // dict is carried through, never set here: marking a dictionary is the
    // author's explicit act in the entity editor (see EntityMeta.dict).
    // collections / cover are passed **explicitly** from what disk says rather
    // than left to `saveEntityMetaAndBody`'s default: that default reads them
    // off `entity`, which is this run's snapshot and may predate a filing made
    // since it was taken.
    { name, aliases, category: entity.category, summary, dict: entity.dict, collections, cover },
    body,
  );
  entity.aliases = aliases;
  entity.summary = summary;
  entity.collections = collections;
  entity.cover = cover;

  await syncLore(ctx, entity);
  const changed = [
    "summary" in args ? `summary="${summary}"` : null,
    "aliases" in args || "add_aliases" in args ? `aliases=[${aliases.join(", ")}]` : null,
  ].filter(Boolean);
  return {
    toolCallId,
    content:
      `Updated the frontmatter of "${entity.name}": ${changed.join(", ")}. The body was left untouched.` +
      (backupPath ? ` Previous index.md backed up to ${backupPath}.` : "") +
      ` Plan step: ${gated.step.detail}. The lore index has been refreshed.`,
    // Read back rather than composed here: the frontmatter block is regenerated
    // down in the lore layer, and the record is meant to say what landed.
    change: await changeAfterWrite({
      projectPath: ctx.projectPath,
      path: indexPath,
      entity: entity.name,
      before: snap?.text,
      backupPath,
    }),
  };
}
