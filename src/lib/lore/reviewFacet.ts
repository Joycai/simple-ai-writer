import { runReview, type ReviewRequest } from "./reviewRequest";
import type { ToolDefinition } from "../ai/types";
import { parseFrontmatter } from "../fs/markdown";
import { findFacetSlot } from "../profile";
import { readEntityFile } from "./entity";
import { slotChecklistText } from "./slots";
import type { LoreEntity } from "./model";
import { buildUserContent, collectEntityImagesForModel, entityGalleryListing, type collectAttachmentContext } from "./aiTask";

type Attachments = Awaited<ReturnType<typeof collectAttachmentContext>>;

const facetTool: ToolDefinition = {
  type: "function",
  function: {
    name: "draft_lore_facet",
    description:
      "Draft ONE new facet (title, trigger keys, injection mode, markdown body) for the knowledge-base entity. Never duplicates existing facets.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short facet name" },
        slot: {
          type: "string",
          description:
            "Which slot of the category's type schema this facet fills, by id — see FACET SLOTS below. Omit when none of them describes it.",
        },
        keys: {
          type: "array",
          items: { type: "string" },
          description: "2-6 concise trigger keywords likely to appear in prose when this facet is relevant",
        },
        mode: {
          type: "string",
          enum: ["auto", "always", "manual"],
          description: "auto = inject when entity + a key match (default); always = inject whenever the entity matches; manual = only when pinned",
        },
        body: { type: "string", description: "The facet's markdown body" },
      },
      required: ["title", "keys", "mode", "body"],
    },
  },
};

export async function draftFacet(
  request: ReviewRequest, entity: LoreEntity, instruction: string, supportsImages: boolean,
  { images, loreRefs, textRefs }: Attachments,
) {
  const { projectPath } = request;
  const galleryListing = entityGalleryListing(entity);
  const idxBody = await readEntityFile(entity.dirPath, "index.md")
    .then((raw) => parseFrontmatter(raw).content)
    .catch(() => "");
  const entityGallery = await collectEntityImagesForModel(entity, supportsImages, {
    projectPath: projectPath ?? undefined,
    existingImages: images,
  });
  const allImages = [...images, ...entityGallery.images];
  const userText = [
    `ENTITY: ${entity.name}`,
    entity.summary ? `SUMMARY: ${entity.summary}` : "",
    `INDEX BODY:\n${idxBody.trim() || "(empty)"}`,
    entity.facets.length > 0
      ? `EXISTING FACETS (do NOT duplicate):\n${entity.facets
          .map((f) => `- ${f.title}${f.slot ? ` [slot: ${f.slot}]` : ""}${f.keys.length ? ` (keys: ${f.keys.join(", ")})` : ""}`)
          .join("\n")}`
      : "",
    // The category's slots, with what already covers each — this is what
    // turns "draft the most useful missing facet" into a grounded ask.
    slotChecklistText(entity),
    galleryListing,
    entityGallery.images.length > 0
      ? `ATTACHED ENTITY IMAGES (in order): ${entityGallery.images.map((img, i) => `${i + 1}. ${img.file}`).join(", ")}${entityGallery.skipped > 0 ? ` (${entityGallery.skipped} more omitted due to size/count limit)` : ""}`
      : "",
    loreRefs.length > 0 ? "\nREFERENCED LORE ENTRIES:\n" + loreRefs.join("\n\n") : "",
    textRefs.length > 0 ? "\nREFERENCED FILES:\n" + textRefs.join("\n\n") : "",
    `\nUSER INSTRUCTION:\n${instruction.trim() || "Draft the most useful missing facet for this entity."}`,
  ].filter(Boolean).join("\n");

  const toolArgs = await runReview(request, "lore-facet", {

    systemPrompt: [
      "You are drafting ONE new facet for a knowledge-base entity.",
      "A facet is an independently-injectable aspect of the entity (an outfit, a pricing policy, a backstory arc…).",
      "Prefer 'auto' mode unless the material is relevant to almost every mention of the entity.",
      "When the FACET SLOTS list is present, prefer a slot that is expected and not yet covered, and pass its id as `slot`.",
      "When entity gallery images or attached images are provided, inspect them directly for visual details (appearance, outfit, props, colors) instead of guessing or deferring.",
      "Write the body in the same language as the entity's own text.",
    ].join("\n"),
    toolInstruction: "Call the draft_lore_facet tool exactly once with the drafted facet.",
    jsonInstruction:
      'Respond with ONLY a JSON object — no markdown fences, no prose — with exactly these keys: {"title": string, "keys": string[], "mode": "auto"|"always"|"manual", "body": string}.',
    outputTool: facetTool,
    userContent: buildUserContent(userText, allImages),
  });
  const parsed = JSON.parse(toolArgs) as {
    title?: string; slot?: string; keys?: string[]; mode?: string; body?: string;
  };
  // Resolved against the category, so a slot the model invented (or one from
  // a pack that isn't enabled) lands the facet as unclassified rather than
  // writing a value nothing can group by.
  const slot = typeof parsed.slot === "string" ? findFacetSlot(entity.category, parsed.slot) : null;
  return {
    slot: slot?.id ?? null,
    title: typeof parsed.title === "string" ? parsed.title.trim() : "",
    keys: Array.isArray(parsed.keys)
      ? parsed.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0).join(", ")
      : "",
    mode: parsed.mode === "always" || parsed.mode === "manual" ? parsed.mode : "auto",
    body: typeof parsed.body === "string" ? parsed.body : "",
  } as const;
}

export function improvementPrompt(
  entity: LoreEntity, instruction: string, isFacet: boolean, facetTitle: string, currentContent: string,
  supportsImages: boolean, { images, loreRefs, textRefs }: Attachments,
) {
  const galleryListing = entityGalleryListing(entity);
  const toolHint = supportsImages
    ? "You may call list_lore_entities / read_lore_entity to consult related lore, and call read_lore_image(entity, file) to visually inspect any listed gallery image."
    : "You may call list_lore_entities / read_lore_entity first to consult related lore for consistency.";
  const systemPrompt = isFacet
    ? [
        "You are a knowledge-base writing assistant improving ONE facet of a knowledge-base entry.",
        toolHint,
        "Return the COMPLETE updated facet body as rich markdown prose.",
        "Output ONLY the body — no YAML frontmatter, no code fences, no explanation.",
      ].join("\n")
    : [
        "You are a knowledge-base writing assistant improving an existing entry document.",
        toolHint,
        "Return the COMPLETE updated index.md file content, starting with a YAML frontmatter block (---) containing: name, aliases (as YAML list), category, and summary.",
        "The body after the frontmatter should be rich markdown prose using ## headers.",
        "Output ONLY the raw file content — no explanation, no code fences, no prefix text.",
      ].join("\n");

  const textContent = [
    isFacet
      ? `CURRENT FACET (${facetTitle}) of entity ${entity.name}:`
      : `CURRENT ENTITY (${entity.name}/index.md):`,
    currentContent || "(empty)",
    galleryListing,
    loreRefs.length > 0 ? "\nREFERENCED LORE ENTRIES:\n" + loreRefs.join("\n\n") : "",
    textRefs.length > 0 ? "\nREFERENCED FILES:\n" + textRefs.join("\n\n") : "",
    `\nUSER INSTRUCTION:\n${instruction.trim() || "Improve and expand this lore entry with more detail."}`,
  ].filter(Boolean).join("\n");
  return { systemPrompt, userContent: buildUserContent(textContent, images) };
}
