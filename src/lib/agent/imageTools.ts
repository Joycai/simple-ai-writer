import { withImageFamily } from "../ai/imageFamily";
/**
 * The agent's image tools (L2 — every call blocks on the author's approval).
 *
 * Both tools stop at a *proposal*: they resolve the destination, price the
 * run, and hand the author a card. Nothing is drawn and nothing is paid for
 * until that card is approved — see lib/image/illustrate.ts for the other
 * half.
 *
 * Approval is not optional here the way it is for lore writes. A bad lore edit
 * is recoverable from a backup; a picture the author didn't want has already
 * cost them money by the time they see it.
 */

import { imageSelectedSpec } from "../image";
import { resolveConn } from "../ai/conn";
import { isGroupSelection } from "../ai/modelGroups";
import { imageCostFor } from "../ai/configDb";
import { keepsTransparentBackground } from "../ai/imageDialects";
import { fileExists } from "../fs/fileio";
import { IMAGE_EXT_LIST, isImagePath } from "../fs/images";
import { dirName, resolveWorkspacePath } from "../paths";
import type { LoreEntity, LoreImage } from "../lore";
import { categoryImageSlots, findImageSlot } from "../profile/active";
import type { IllustrateProposal, ToolContext } from "./registry";
import { subAgentModel } from "./subagentModel";
import type { ToolResult } from "./tools";
import { syncLore } from "./writeTools";
import { baseName } from "../paths";

let proposalCounter = 0;

/**
 * Resolve the model the imagegen subagent is bound to, with a usable error if
 * absent.
 *
 * The subagent binding (Settings → 子代理) and nothing else — no fallback to
 * "whatever image model exists", which is what this replaced. `routeTools`
 * strips these tools whenever the binding is unusable, so under normal flow
 * this cannot return null; the error path survives for a surface that skips
 * routing, and it must name the actual switch rather than send the author
 * hunting through model settings.
 */
export function activeImageModel(ctx: ToolContext) {
  const settings = ctx.appState?.aiSettings();
  return settings ? subAgentModel("imagegen", settings.models, settings.subAgents, settings.providers, settings.modelGroups) : null;
}

/**
 * Shared body: everything both tools do once they know what to draw and where
 * to put it.
 */
async function proposeIllustration(
  toolCallId: string,
  ctx: ToolContext,
  spec: {
    prompt: string;
    note: string;
    dest: IllustrateProposal["dest"];
    destination: string;
    path: string;
    aspect?: string;
    resolution?: string;
    quality?: string;
    negative?: string;
    sourcePath?: string;
    refPaths?: string[];
    /** The raw `keep_transparency` argument — a model may send the boolean as a string. */
    keepTransparency?: boolean | string;
    reason?: string;
  },
): Promise<ToolResult> {
  if (!ctx.requestApproval) {
    return {
      toolCallId,
      content: "Error: this surface cannot review image generation — do not call this tool here.",
    };
  }
  const storedModel = activeImageModel(ctx);
  const model = storedModel && withImageFamily(storedModel);
  if (!model) {
    return {
      toolCallId,
      content: "Error: the image-generation subagent is not usable. Tell the author to enable it and bind an image model in Settings → 子代理.",
    };
  }

  const negative = spec.negative?.trim();
  const comfyRoute = model.caps?.route === "comfyui";
  const keepOff = spec.keepTransparency === false || spec.keepTransparency === "false";
  // Said out loud only when the agent asked to keep it and the app will not
  // ask for it: the result may well come back opaque, and without this the
  // run could tell the author their cut-out survived. Worded as "not
  // requested", not "opaque" — a ComfyUI workflow with its own matting node
  // can still return transparency the app knows nothing about. Two reasons known before the card — the
  // model cannot, or references ride along (the mode takes exactly one input,
  // illustrate.ts). A source that turns out not to be a transparent PNG is
  // not one: then there was nothing to keep.
  const transparencyIgnored = spec.keepTransparency !== undefined && !keepOff
    ? !keepsTransparentBackground(model.caps)
      ? `"${model.name}" cannot keep a background transparent`
      : spec.sourcePath && spec.refPaths?.length
        ? "a transparent background can only be kept with no references alongside"
        : null
    : null;

  const settings = ctx.appState?.aiSettings();
  const binding = settings?.subAgents.imagegen?.modelId;
  const referenceCount = (spec.sourcePath ? 1 : 0) + (spec.refPaths?.length ?? 0);
  const groupResolution = settings && isGroupSelection(binding) ? resolveConn(settings.models, settings.providers, binding ?? null, settings.modelGroups, (candidate) => {
    const effective = withImageFamily(candidate);
    return effective.type === "image"
      && (!referenceCount || (effective.caps?.edit !== false && (effective.caps?.maxRefs ?? Infinity) >= referenceCount));
  }) : undefined;
  const group = groupResolution?.ok ? groupResolution.modelGroup : undefined;
  if (isGroupSelection(binding) && !group) {
    return { toolCallId, content: "Error: the selected image model group has no available member for this image request." };
  }
  const members = group?.candidates.map(({ model }) => {
    const candidate = withImageFamily(model);
    return { id: model.id, name: model.name, costUsd: imageCostFor(candidate, 1, undefined, imageSelectedSpec(candidate.caps, spec)) };
  });
  const proposal: IllustrateProposal = {
    kind: "illustrate",
    id: `illustrate-${++proposalCounter}`,
    path: spec.path,
    prompt: spec.prompt,
    destination: spec.destination,
    dest: spec.dest,
    note: spec.note,
    modelId: model.id,
    modelName: group?.name ?? model.name,
    ...(group && members ? { modelGroup: { id: group.id, name: group.name, members } } : {}),
    // 规格一并交上去：按尺寸 / 质量分档的组，不带规格会在卡上估成 $0。
    costUsd: members ? members.reduce((sum, member) => sum + member.costUsd, 0) : imageCostFor(model, 1, undefined, imageSelectedSpec(model.caps, spec)),
    aspect: spec.aspect,
    resolution: spec.resolution,
    quality: spec.quality,
    // Only the comfyui route has a negative-conditioning field on the wire.
    // Filtered here rather than at apply time so the card cannot show the
    // author a line that is about to be discarded — and never folded into the
    // prompt for the other routes, which is the mistake that draws the very
    // thing being excluded.
    ...(negative && comfyRoute ? { negative } : {}),
    sourcePath: spec.sourcePath,
    ...(spec.refPaths?.length ? { refPaths: spec.refPaths } : {}),
    ...(keepOff ? { keepTransparency: false as const } : {}),
    reason: spec.reason,
  };

  // A model declared incapable of taking input images cannot honour a
  // reference — say so before the card, not after the money.
  if (spec.refPaths?.length && model.caps?.edit === false) {
    return {
      toolCallId,
      content: `Error: the image model "${model.name}" is declared as not accepting input images, in the current app configuration. This is not a verdict about every endpoint for this model. Ask the author to check the bound model's input-image setting; do not drop references and substitute text-only generation without their agreement.`,
    };
  }
  // The limit is on input images, and an edit's source is one of them: it
  // rides the same field as the references (illustrate.ts). Counting only the
  // references let an edit with a full set through the card and into a 400
  // the author had already approved.
  const maxRefs = model.caps?.maxRefs;
  const inputs = (spec.sourcePath ? 1 : 0) + (spec.refPaths?.length ?? 0);
  if (maxRefs && inputs > maxRefs) {
    const given = spec.sourcePath
      ? `${inputs} were given, counting the picture being changed`
      : `${inputs} were given`;
    return {
      toolCallId,
      content: `Error: the image model "${model.name}" takes at most ${maxRefs} input image(s); ${given}. Keep the most important reference(s).`,
    };
  }

  // The wait that matters here is on the far side of the approval: drawing is
  // minutes, and until the picture lands this call is parked in this promise.
  const decision = await ctx.requestApproval(proposal, ctx.onProgress);
  if (!decision.approved) {
    return {
      toolCallId,
      content: `The author REJECTED this image${decision.reason ? ` — reason: ${decision.reason}` : "."} Do not retry the same prompt; adjust per the reason or move on.`,
    };
  }
  // The picture is in the gallery on disk and in the store, but not yet in
  // this run's snapshot — and the snapshot is what read_lore_entity and
  // set_lore_avatar answer from, so without this the model is told a file
  // exists that its next call cannot find (the same gap syncLore closed for
  // create_lore_entity). Last, after the apply, like every write tool.
  if (spec.dest.kind === "lore") {
    const dir = spec.dest.entityDir;
    const entity = Object.values(ctx.loreIndex).flat().find((e) => e.dirPath === dir);
    await syncLore(ctx, entity);
  }
  // The applied outcome rides back on backupPath — see agentStore's
  // illustrate case, which puts the report there rather than inventing a
  // second channel through ApprovalDecision.
  return {
    toolCallId,
    content: (decision.backupPath ?? "Image generated and saved.")
      // Same wording the write tools use: "approved" must not read as "the
      // author checked my work" when a counted batch grant skipped the card.
      + (decision.auto ? "\nApplied under a standing grant — nobody read it." : "")
      // Silence here would have the model keep spending tokens on a field that
      // reaches nothing — and, worse, trusting that the picture excludes what
      // it listed.
      + (negative && !comfyRoute
        ? `\nNote: 'negative' was ignored — "${model.name}" is not a local ComfyUI model, so it has no negative conditioning. Put what matters into the prompt itself.`
        : "")
      + (transparencyIgnored
        ? `\nNote: 'keep_transparency' was ignored — ${transparencyIgnored}, so keeping it was not requested. Do not tell the author the transparency was kept.`
        : ""),
  };
}

/**
 * Resolve one `references` entry to an absolute image path.
 *
 * Two spellings are accepted, because they are the two ways the agent learns
 * that a picture exists: a workspace path (list_files, a document asset), or a
 * bare gallery filename (read_lore_entity lists those without paths). A bare
 * name is looked up in the destination entity's gallery first, then across
 * every gallery — refusing an ambiguous match rather than picking one, since a
 * wrong reference quietly steers the whole generation.
 */
async function resolveReference(
  ctx: ToolContext,
  raw: string,
  destEntityDir: string | undefined,
  /** Parameter being resolved, so the error names what the model actually wrote. */
  field: "references" | "source" = "references",
): Promise<{ path?: string; error?: string }> {
  const name = raw.trim();
  if (!name) return { error: `Error: '${field}' contains an empty entry.` };
  if (!isImagePath(name)) {
    return { error: `Error: ${field === "source" ? "'source'" : `reference "${name}"`} is not an image file (accepted: ${IMAGE_EXT_LIST}).` };
  }

  // A workspace path wins when it exists — it is the unambiguous spelling.
  const asPath = resolveWorkspacePath(ctx.projectPath, name);
  if (asPath && (await fileExists(asPath))) return { path: asPath };

  // Bare gallery filename. `file` fields never contain separators, so a path
  // that failed the existence check cannot accidentally match here.
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  const wanted = base.toLowerCase();
  const hits: { entityName: string; absPath: string }[] = [];
  for (const entity of Object.values(ctx.loreIndex).flat()) {
    const img = entity.images.find((i) => i.file.toLowerCase() === wanted);
    if (img) hits.push({ entityName: entity.name, absPath: img.absPath });
  }
  const inDest = destEntityDir ? hits.find((h) => h.absPath.startsWith(destEntityDir)) : undefined;
  if (inDest) return { path: inDest.absPath };
  if (hits.length === 1) return { path: hits[0].absPath };
  if (hits.length > 1) {
    return {
      error: `Error: "${name}" exists in more than one gallery (${hits.map((h) => h.entityName).join(", ")}). Give the full path instead.`,
    };
  }
  return { error: `Error: no image "${name}" found — give a project path, or a gallery filename from read_lore_entity.` };
}

/**
 * The gallery a name belongs to, if any — matched on the filename alone.
 *
 * Only ever used to write a better error: `edit_image` cannot reach a gallery
 * picture (they live under `.ai-writer/`, which `resolveWorkspacePath`
 * refuses), so when its `source` resolves to nothing, "you meant the other
 * tool, and here is the call" is the answer far more often than "that path is
 * wrong". A first match is enough for that — this decides wording, never
 * where a picture is filed, so the ambiguity `resolveReference` has to refuse
 * does not arise.
 */
function galleryImageNamed(
  ctx: ToolContext,
  raw: string,
): { entity: LoreEntity; image: LoreImage } | null {
  const wanted = (raw.replace(/\\/g, "/").split("/").pop() ?? raw).trim().toLowerCase();
  if (!wanted) return null;
  for (const entity of Object.values(ctx.loreIndex).flat()) {
    const image = entity.images.find((i) => i.file.toLowerCase() === wanted);
    if (image) return { entity, image };
  }
  return null;
}

/**
 * Keep only tier values the dialects actually speak. The schema enum already
 * constrains a well-behaved model; this is the backstop for one that ad-libs
 * ("2048x2048" as a resolution), which would otherwise ride into the wire.
 */
function tierOf(value: string | undefined, allowed: readonly string[]): string | undefined {
  return value && allowed.includes(value) ? value : undefined;
}
const RESOLUTION_TIERS = ["1K", "2K", "4K"] as const;
const QUALITY_TIERS = ["low", "medium", "high"] as const;

/** Resolve the whole `references` list, or explain the first failure. */
async function resolveReferences(
  ctx: ToolContext,
  refs: string[] | undefined,
  destEntityDir?: string,
): Promise<{ paths: string[]; error?: string }> {
  const paths: string[] = [];
  for (const raw of refs ?? []) {
    const { path, error } = await resolveReference(ctx, raw, destEntityDir);
    if (error) return { paths: [], error };
    if (path && !paths.includes(path)) paths.push(path);
  }
  return { paths };
}

/** Draw a new picture for a lore entity or a manuscript document. */
export async function generateImageTool(
  toolCallId: string,
  args: {
    // `note` is the parameter's pre-1.28 spelling; `desc` is the name the
    // gallery field actually has (images.md, update_lore_image).
    prompt?: string; desc?: string; note?: string; entity?: string; path?: string; slot?: string;
    references?: string[]; aspect?: string; resolution?: string; quality?: string; negative?: string;
    reason?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const prompt = args.prompt?.trim();
  if (!prompt) return { toolCallId, content: "Error: 'prompt' is required — describe what is visible in the picture." };
  const note = (args.desc ?? args.note)?.trim() || prompt.slice(0, 80);
  const tiers = {
    resolution: tierOf(args.resolution, RESOLUTION_TIERS),
    quality: tierOf(args.quality, QUALITY_TIERS),
  };

  if (args.entity) {
    const { entity, categories } = findEntity(ctx, args.entity);
    if (!entity) {
      return { toolCallId, content: entityLookupError(args.entity, categories) };
    }
    // Same contract as update_lore_image's slot: only one the entity's own
    // category declares, refused (not dropped) otherwise — a silently discarded
    // slot would file the picture as unclassified with nothing saying why.
    let slot: string | null = null;
    const wantedSlot = args.slot?.trim();
    if (wantedSlot) {
      const match = findImageSlot(entity.category, wantedSlot);
      if (!match) {
        const declared = categoryImageSlots(entity.category);
        return {
          toolCallId,
          content: declared.length === 0
            ? `Error: category "${entity.category}" declares no image slots — omit 'slot'.`
            : `Error: "${wantedSlot}" is not an image slot of category "${entity.category}". Its image slots are: ${declared.map((s) => s.id).join(", ")}. Omit 'slot' if none fits.`,
        };
      }
      slot = match.id;
    }
    const refs = await resolveReferences(ctx, args.references, entity.dirPath);
    if (refs.error) return { toolCallId, content: refs.error };
    return proposeIllustration(toolCallId, ctx, {
      prompt, note, aspect: args.aspect, ...tiers, negative: args.negative, reason: args.reason,
      refPaths: refs.paths,
      dest: { kind: "lore", entityName: entity.name, entityDir: entity.dirPath, slot },
      destination: entity.name,
      path: entity.dirPath,
    });
  }
  if (args.slot?.trim()) {
    return { toolCallId, content: "Error: 'slot' only applies with 'entity' — a document illustration has no gallery slot." };
  }

  const rawPath = args.path?.trim();
  if (!rawPath) {
    return { toolCallId, content: "Error: give either 'entity' (file it in that entity's gallery) or 'path' (a document in the project)." };
  }
  // `resolveWorkspacePath` accepts the project root itself — and
  // `saveDocumentAsset` would then compute a group from its name and write the
  // picture to `<proj>/../assets/…`, outside the project entirely. The `.md`
  // requirement is what refuses directories, so keep it.
  const path = resolveWorkspacePath(ctx.projectPath, rawPath);
  if (!path || !/\.md$/i.test(path)) {
    return { toolCallId, content: "Error: 'path' must be a .md document inside the project folder." };
  }
  if (!(await fileExists(path))) {
    return { toolCallId, content: `Error: no document at "${path}". Call list_files to see the real paths.` };
  }
  const refs = await resolveReferences(ctx, args.references);
  if (refs.error) return { toolCallId, content: refs.error };
  return proposeIllustration(toolCallId, ctx, {
    prompt, note, aspect: args.aspect, ...tiers, negative: args.negative, reason: args.reason,
    refPaths: refs.paths,
    dest: { kind: "document", docPath: path },
    destination: baseName(path) || path,
    path,
  });
}

/**
 * Redraw an image FILE in the project.
 *
 * The other half of this pair is `redrawLoreImageTool`, and the split is the
 * point. For a long time there was one tool, `edit_image`, whose schema only
 * accepted an entity plus a gallery filename — so "change this picture", said
 * about a picture the author had in the project, reached the one editor the
 * model could see and came back refused with an error about lore galleries.
 * Widening that tool to cover both was tried and rejected: it needed a
 * destination ladder and an inference about what the source turned out to be,
 * which is a second way to be wrong rather than a fix. Two tools, each
 * refusing the other's input BY NAME, is what makes the choice checkable —
 * a gallery picture has an entry and a bare filename, a file has a path.
 *
 * The result lands beside the source, or beside the document named by `path`.
 * The source is never overwritten: it may already be referenced elsewhere, and
 * replacing it is a destructive act nobody approved.
 */
export async function editImageTool(
  toolCallId: string,
  args: {
    source?: string; path?: string; instruction?: string; references?: string[];
    aspect?: string; resolution?: string; quality?: string; negative?: string;
    desc?: string; note?: string; reason?: string; keep_transparency?: boolean | string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const instruction = args.instruction?.trim();
  if (!instruction) return { toolCallId, content: "Error: 'instruction' is required — say what to change." };

  const rawSource = args.source?.trim();
  if (!rawSource) {
    return {
      toolCallId,
      content: "Error: 'source' is required — the path of the image file to change, as list_files spells it. For a picture in an entry's gallery use redraw_lore_image instead.",
    };
  }
  if (!isImagePath(rawSource)) {
    return { toolCallId, content: `Error: 'source' must be an image file (accepted: ${IMAGE_EXT_LIST}).` };
  }
  const sourcePath = resolveWorkspacePath(ctx.projectPath, rawSource);
  // A gallery picture is unreachable here by construction —
  // `resolveWorkspacePath` refuses `.ai-writer/` — so a name that fails is
  // worth one lookup before the error, because "it is a gallery picture" is by
  // far the likeliest reason and the fix is a different tool, not a better
  // path. Naming that tool is what turns a dead end into one wasted round.
  if (!sourcePath || !(await fileExists(sourcePath))) {
    const gallery = galleryImageNamed(ctx, rawSource);
    if (gallery) {
      return {
        toolCallId,
        content: `Error: "${gallery.image.file}" is a picture in ${gallery.entity.name}'s gallery, not a file this tool can take. Call redraw_lore_image(entity: "${gallery.entity.name}", file: "${gallery.image.file}") instead.`,
      };
    }
    return { toolCallId, content: `Error: no image at "${rawSource}". Call list_files to see the real paths.` };
  }

  let dest: IllustrateProposal["dest"];
  let destination: string;
  let destPath: string;
  const rawDoc = args.path?.trim();
  if (rawDoc) {
    const docPath = resolveWorkspacePath(ctx.projectPath, rawDoc);
    if (!docPath || !/\.md$/i.test(docPath)) {
      return {
        toolCallId,
        content: "Error: 'path' must be a .md document inside the project folder — it says where the RESULT is filed, not which picture to change ('source' does that).",
      };
    }
    if (!(await fileExists(docPath))) {
      return { toolCallId, content: `Error: no document at "${docPath}". Call list_files to see the real paths.` };
    }
    dest = { kind: "document", docPath };
    destination = baseName(docPath) || docPath;
    destPath = docPath;
  } else {
    // Beside the source: the destination that needs no guessing, and the
    // reason the author can hand over a loose image without first deciding
    // where the result belongs.
    const dir = dirName(sourcePath);
    dest = { kind: "file", dir };
    destination = baseName(dir) || dir;
    destPath = dir;
  }

  const refs = await resolveReferences(ctx, args.references);
  if (refs.error) return { toolCallId, content: refs.error };

  return proposeIllustration(toolCallId, ctx, {
    prompt: instruction,
    note: (args.desc ?? args.note)?.trim() || instruction.slice(0, 80),
    aspect: args.aspect,
    resolution: tierOf(args.resolution, RESOLUTION_TIERS),
    quality: tierOf(args.quality, QUALITY_TIERS),
    negative: args.negative,
    reason: args.reason,
    // The source already rides as an input image; listing it again as a
    // reference would send the same picture twice and spend one of the model's
    // `maxRefs` slots on it.
    refPaths: refs.paths.filter((p) => p !== sourcePath),
    keepTransparency: args.keep_transparency,
    dest,
    destination,
    path: destPath,
    sourcePath,
  });
}

/**
 * Redraw one picture in an entry's gallery, back into the same gallery.
 *
 * The gallery half of the pair (see `editImageTool` for why there are two).
 * The result is a NEW gallery entry inheriting the original's slot — a
 * redrawn portrait is still a portrait, and update_lore_image reclassifies it
 * if not.
 */
export async function redrawLoreImageTool(
  toolCallId: string,
  args: {
    entity?: string; file?: string; instruction?: string; references?: string[];
    aspect?: string; resolution?: string; quality?: string; negative?: string;
    desc?: string; note?: string; reason?: string; keep_transparency?: boolean | string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const instruction = args.instruction?.trim();
  if (!instruction) return { toolCallId, content: "Error: 'instruction' is required — say what to change." };
  if (!args.entity || !args.file) {
    return {
      toolCallId,
      content: "Error: 'entity' and 'file' are required — read_lore_entity lists an entry's gallery. To change an image file elsewhere in the project use edit_image with its path.",
    };
  }
  // A path here is the mirror of a gallery filename in edit_image's `source`,
  // and gets the same treatment: name the other tool rather than fail on a
  // filename lookup that was never going to match.
  if (/[\\/]/.test(args.file)) {
    return {
      toolCallId,
      content: `Error: 'file' is a gallery filename, not a path. If "${args.file}" is an image file in the project, call edit_image(source: "${args.file}") instead.`,
    };
  }
  const { entity, categories } = findEntity(ctx, args.entity);
  if (!entity) {
    return { toolCallId, content: entityLookupError(args.entity, categories) };
  }
  const image = entity.images.find((i) => i.file === args.file);
  if (!image) {
    return {
      toolCallId,
      content: `Error: "${entity.name}" has no gallery image named "${args.file}". Call read_lore_entity for the exact filenames.`,
    };
  }

  const refs = await resolveReferences(ctx, args.references, entity.dirPath);
  if (refs.error) return { toolCallId, content: refs.error };

  return proposeIllustration(toolCallId, ctx, {
    prompt: instruction,
    note: (args.desc ?? args.note)?.trim() || image.desc || instruction.slice(0, 80),
    aspect: args.aspect,
    resolution: tierOf(args.resolution, RESOLUTION_TIERS),
    quality: tierOf(args.quality, QUALITY_TIERS),
    negative: args.negative,
    reason: args.reason,
    refPaths: refs.paths.filter((p) => p !== image.absPath),
    keepTransparency: args.keep_transparency,
    dest: { kind: "lore", entityName: entity.name, entityDir: entity.dirPath, slot: image.slot },
    destination: entity.name,
    path: entity.dirPath,
    sourcePath: image.absPath,
  });
}

/**
 * Look one entity up by name across every category.
 *
 * Returns the ambiguity rather than resolving it: two entities can share a
 * name across categories (a character and the place named after them is the
 * everyday case), and taking whichever came first files the picture in the
 * wrong gallery with nothing to indicate it happened.
 */
function findEntity(ctx: ToolContext, name: string) {
  const wanted = name.trim().toLowerCase();
  const hits = Object.values(ctx.loreIndex)
    .flat()
    .filter((e) => e.name.toLowerCase() === wanted);
  return { entity: hits.length === 1 ? hits[0] : null, categories: hits.map((e) => e.category) };
}

/** The error text for a name that matched nothing, or matched too much. */
function entityLookupError(name: string, categories: string[]): string {
  if (categories.length > 1) {
    return `Error: "${name}" exists in more than one category (${categories.join(", ")}). Say which one you mean.`;
  }
  return `Error: no lore entity named "${name}". Call list_lore_entities first.`;
}
