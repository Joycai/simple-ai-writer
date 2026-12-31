import { runReview, type ReviewRequest } from "./reviewRequest";
import type { ToolDefinition } from "../ai/types";
import { canSeeImages } from "../ai/configDb";
import { imagePart, imagesWithinBudget } from "../ai/imagePart";
import { imageForModel } from "../image/normalize";
import { baseName } from "../paths";
import { findCategory, loreCategoryIds } from "../profile";
import type { LoreEntity, CategoryId } from "./model";

export interface MetaProposal {
  name: string;
  aliases: string[];
  category: CategoryId;
  summary: string;
}

async function galleryInput(entity: LoreEntity, supportsImages: boolean, signal?: AbortSignal) {
  // Multimodal models additionally receive the entity's avatar + gallery
  // images as binary payloads. Text-only models still get the textual
  // gallery descriptions embedded in the prompt below.
  const gallery = [
    ...(entity.avatarPath
      ? [{ path: entity.avatarPath, line: `- ${baseName(entity.avatarPath) || "avatar"}: (avatar)` }]
      : []),
    ...entity.images.map((img) => ({
      path: img.absPath,
      line: `- ${img.file}: ${img.desc || "(no description)"}`,
    })),
  ];

  // The whole gallery rides along, so it is fitted to the request's
  // picture budget here (lib/ai/imagePart): an entity with a large gallery
  // would otherwise be refused outright on every attempt, and nothing in
  // this modal lets the author pick fewer. A picture that doesn't fit is
  // still described in the list, and marked so the model doesn't claim to
  // have looked at it.
  const imageDataUrls: string[] = [];
  const galleryLines: string[] = [];
  let payload = 0;
  for (const g of gallery) {
    signal?.throwIfAborted();
    if (!supportsImages) {
      galleryLines.push(g.line);
      continue;
    }
    try {
      const { dataUrl } = await imageForModel(g.path);
      if (imagesWithinBudget([dataUrl.length], payload) === 0) {
        galleryLines.push(`${g.line} (not attached: over the request's image size limit)`);
        continue;
      }
      payload += dataUrl.length;
      imageDataUrls.push(dataUrl);
    } catch { /* skip unreadable image */ }
    galleryLines.push(g.line);
  }
  return { imageDataUrls, galleryLines };
}

export async function draftMetadata(
  request: ReviewRequest, entity: LoreEntity, body: string, instruction: string,
): Promise<MetaProposal> {
  const catIds = loreCategoryIds();
  const { imageDataUrls, galleryLines } = await galleryInput(entity, canSeeImages(request.resolved.model), request.signal);
  const systemBase = [
    "You are a metadata curator for a writing workspace's knowledge base.",
    "Given an entity's current metadata, the body content of its index.md, and",
    "optionally its images, produce REFINED metadata fields — WITHOUT changing the body.",
    "Rules:",
    "- Preserve user intent. If a field is already good, return it unchanged.",
    "- Infer missing aliases from the body and images (e.g. honorifics, titles, short forms).",
    "- The category should match the entity's nature; only change it if clearly wrong.",
    "- Respond in the same language as the body (Chinese body → Chinese summary).",
  ].join("\n");
  const userText = [
    "CURRENT METADATA:",
    `  name: ${entity.name}`,
    `  aliases: ${JSON.stringify(entity.aliases)}`,
    `  category: ${entity.category}`,
    `  summary: ${entity.summary || "(empty)"}`,
    "",
    "BODY (index.md content after frontmatter):",
    body.trim() || "(empty)",
    galleryLines.length ? `\nIMAGES:\n${galleryLines.join("\n")}` : "",
    instruction.trim() ? `\nADDITIONAL USER INSTRUCTION:\n${instruction.trim()}` : "",
  ].filter(Boolean).join("\n");

  const userContent = imageDataUrls.length
    ? [
        { type: "text" as const, text: userText },
        ...imageDataUrls.map((url) => imagePart(url)),
      ]
    : userText;

  const metadataTool: ToolDefinition = {
    type: "function",
    function: {
      name: "update_lore_metadata",
      description:
        "Persist refined metadata (name, aliases, category, summary) for the lore entity. Does not touch the entity body.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Canonical display name" },
          aliases: {
            type: "array",
            items: { type: "string" },
            description: "Alternative names / nicknames / honorifics for RAG keyword matching",
          },
          category: { type: "string", enum: catIds, description: "Entity category" },
          summary: { type: "string", description: "One concise sentence, ≤ 60 chars when possible" },
        },
        required: ["name", "aliases", "category", "summary"],
      },
    },
  };

  // Unified structured-output path: forced tool_choice with JSON fallback
  // for models that reject it — see lib/agent/structured.ts.
  const toolArgs = await runReview(request, "lore-metadata", {

    systemPrompt: systemBase,
    toolInstruction: "Call the update_lore_metadata tool exactly once with the refined fields.",
    jsonInstruction: `Respond with ONLY a JSON object — no markdown fences, no prose — with exactly these keys: {"name": string, "aliases": string[], "category": one of [${catIds.join(", ")}], "summary": string}.`,
    outputTool: metadataTool,
    userContent,
  });

  const parsed = JSON.parse(toolArgs) as Partial<MetaProposal>;
  const cat = typeof parsed.category === "string" ? findCategory(parsed.category) : null;
  return {
    name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : entity.name,
    aliases: Array.isArray(parsed.aliases)
      ? parsed.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0).map((a) => a.trim())
      : entity.aliases,
    category: cat ? cat.id : entity.category,
    summary: typeof parsed.summary === "string" ? parsed.summary : entity.summary,
  };
}
