import i18n from "../../i18n";
import { imagePart, MAX_REQUEST_IMAGE_CHARS } from "../ai/imagePart";
import { estimateTextTokens, IMAGE_TOKENS } from "../ai/tokenEstimate";
import type { ContentPart } from "../ai/types";
import { imageMimeFor, MAX_IMAGE_BYTES } from "../fs/images";
import { readImageHeader } from "../image/imageSize";
import { requireDecodableImage } from "../image/validateGenerated";
import { resolveFacetImages, withCurrentGalleryImage } from "../lore/gallery";
import type { LoreEntity, LoreFacet, LoreImage } from "../lore/model";
import type { LoreActivationReport } from "./loreSelect";
import { allowStandaloneTurnCaption } from "./turnContextParts";

const MAX_PER_FACET = 2;
const MAX_PER_REQUEST = 4;
const MAX_DESCRIPTION_CHARS = 180;

/** Transient local references. Only the report below may enter saved history. */
export interface FacetImageCandidate {
  entityDir: string;
  entityLabel: string | null;
  facetFile: string;
  facetTitle: string;
  imageId: string;
  image?: LoreImage;
}

export interface FacetImageReport {
  entityDir: string;
  facetFile: string;
  facetTitle: string;
  imageId: string;
  imageFile?: string;
  status: "sent" | "description-only" | "description-budget" | "budget" | "unavailable" | "duplicate";
  descriptionIncluded?: boolean;
}

const partImageKeys = new WeakMap<ContentPart, string>();

function facetImageKey(entityDir: string, imageId: string): string {
  return JSON.stringify([entityDir, imageId]);
}

/** Runtime notices can reduce the budget after preparation. Report the actual first projection. */
export function projectedFacetImageReport(
  reports: FacetImageReport[] | undefined,
  prepared: readonly ContentPart[],
  included: readonly ContentPart[],
): FacetImageReport[] | undefined {
  if (!reports || prepared === included) return reports;
  const keys = (parts: readonly ContentPart[], type: ContentPart["type"]) => new Set(
    parts.filter(part => part.type === type).map(part => partImageKeys.get(part)),
  );
  const sentImages = keys(included, "image_url");
  const sentCaptions = keys(included, "text");
  return reports.map(report => {
    const key = facetImageKey(report.entityDir, report.imageId);
    if (sentImages.has(key)) return report;
    const descriptionIncluded = report.descriptionIncluded && sentCaptions.has(key);
    let status = report.status;
    if (status === "description-only" && !descriptionIncluded) status = "description-budget";
    if (status === "sent" || status === "duplicate") status = "budget";
    return { ...report, status, descriptionIncluded };
  });
}

/** Keep all linked images out of generic notices, including display-only links. */
export function unlinkedGalleryImages(entity: LoreEntity): LoreImage[] {
  const linked = new Set((entity.facets ?? []).flatMap((facet) => facet.imageIds ?? []));
  return (entity.images ?? []).filter((image) => !image.id || !linked.has(image.id));
}

export function facetImageCandidates(
  entity: LoreEntity,
  facet: LoreFacet,
  title = facet.title,
  entityLabel: string | null = entity.name,
): FacetImageCandidate[] {
  if (!facet.modelImageIds?.length) return [];
  const byId = new Map(resolveFacetImages(entity, facet).map((image) => [image.id, image]));
  const enabled = new Set(facet.modelImageIds);
  return [...new Set(facet.imageIds)].filter(imageId => enabled.has(imageId)).map((imageId) => ({
    entityDir: entity.dirPath,
    entityLabel,
    facetFile: facet.file,
    facetTitle: title,
    imageId,
    image: byId.get(imageId),
  }));
}

function attribution(candidate: FacetImageCandidate): string {
  const gallery = i18n.t("ai.instructions.galleryNotice.label");
  const subject = [candidate.entityLabel, candidate.facetTitle].filter(Boolean).join(" / ");
  return `[${gallery} · ${subject}]`;
}

function facetImageDescription(candidate: FacetImageCandidate): string | undefined {
  const description = candidate.image?.desc.replace(/\s+/g, " ").trim();
  if (!description) return undefined;
  const bounded = description.length <= MAX_DESCRIPTION_CHARS
    ? description
    : `${description.slice(0, MAX_DESCRIPTION_CHARS).trimEnd()}…`;
  return `${attribution(candidate)} ${bounded}`;
}

/**
 * Build this turn's automatic references after the caller accounts for author
 * attachments. Keep fallback text and its image adjacent at the wire boundary.
 */
export async function prepareFacetImages(
  candidates: readonly FacetImageCandidate[],
  opts: {
    allowImages: boolean;
    spentImageChars?: number;
    spentImageCount?: number;
    availableImageTokens?: number;
    signal?: AbortSignal;
    report?: LoreActivationReport;
  },
): Promise<ContentPart[]> {
  if (candidates.length === 0) return [];
  const admitted = new Map<string, { file: string; label: string; hasDescription: boolean; image?: ContentPart }>();
  const seenLinks = new Set<string>();
  const facetCounts = new Map<string, number>();
  const reports: FacetImageReport[] = [];
  const maxImages = Math.max(0, MAX_PER_REQUEST - (opts.spentImageCount ?? 0));
  let remainingTokens = opts.availableImageTokens ?? Infinity;
  let imageCount = 0;
  let descriptionCount = 0;
  let spentChars = opts.spentImageChars ?? 0;
  for (const candidate of candidates) {
    opts.signal?.throwIfAborted();
    const { entityDir, facetFile, facetTitle, imageId, image } = candidate;
    const facetKey = JSON.stringify([entityDir, facetFile]);
    const linkKey = JSON.stringify([entityDir, facetFile, imageId]);
    if (seenLinks.has(linkKey)) continue;
    seenLinks.add(linkKey);
    const result: FacetImageReport = { entityDir, facetFile, facetTitle, imageId, imageFile: image?.file, status: "unavailable" };
    reports.push(result);
    const usedByFacet = facetCounts.get(facetKey) ?? 0;
    const imageKey = facetImageKey(entityDir, imageId);
    const existing = admitted.get(imageKey);
    if (existing) {
      result.imageFile = existing.file;
      const combined = `${existing.label}\n${attribution(candidate)}`;
      const extraTokens = estimateTextTokens(combined) - estimateTextTokens(existing.label);
      if (extraTokens <= remainingTokens) {
        existing.label = combined;
        remainingTokens -= extraTokens;
        result.status = existing.image ? "duplicate" : "description-only";
        if (existing.hasDescription) result.descriptionIncluded = true;
      } else result.status = existing.image ? "budget" : "description-budget";
      continue;
    }
    // Check the live ID even for text-only fallback. A queued turn can outlive
    // the removal of both a picture and its description from the gallery.
    await withCurrentGalleryImage(entityDir, imageId, async (listed) => {
      opts.signal?.throwIfAborted();
      const { file, absPath } = listed;
      result.imageFile = file;
      const description = facetImageDescription({ ...candidate, image: listed });
      if (!opts.allowImages && !description) return;
      const label = description ?? attribution(candidate);
      // A text-only turn joins captions with blank lines at the wire boundary.
      const textTokens = estimateTextTokens(label + "\n\n");
      if (textTokens > remainingTokens) {
        result.status = opts.allowImages ? "budget" : "description-budget";
        return;
      }
      if (opts.allowImages) {
        if (usedByFacet >= MAX_PER_FACET || imageCount >= maxImages
          || spentChars >= MAX_REQUEST_IMAGE_CHARS || textTokens + IMAGE_TOKENS > remainingTokens) {
          result.status = "budget";
        } else {
          try {
            const { imageForModel } = await import("../image/normalize");
            const normalized = await imageForModel(absPath, entityDir);
            opts.signal?.throwIfAborted();
            // An invalid optional picture must not make the entire turn fail.
            const header = readImageHeader(normalized.bytes);
            if (!header?.width || !header.height || header.width * header.height > 100_000_000) {
              throw new Error("Invalid gallery image dimensions");
            }
            const dataUrl = normalized.dataUrl.replace(/^data:image\/[^;]+/, `data:${imageMimeFor(header.format)}`);
            if (normalized.bytes.length <= MAX_IMAGE_BYTES && spentChars + dataUrl.length <= MAX_REQUEST_IMAGE_CHARS) {
              await requireDecodableImage(dataUrl);
              opts.signal?.throwIfAborted();
              admitted.set(imageKey, { file, label, hasDescription: !!description, image: imagePart(dataUrl) });
              imageCount++;
              facetCounts.set(facetKey, usedByFacet + 1);
              spentChars += dataUrl.length;
              remainingTokens -= textTokens + IMAGE_TOKENS;
              result.status = "sent";
              if (description) result.descriptionIncluded = true;
              return;
            }
            result.status = "budget";
          } catch {
            opts.signal?.throwIfAborted();
          }
        }
      }
      if (description && descriptionCount < MAX_PER_REQUEST) {
        admitted.set(imageKey, { file, label, hasDescription: true });
        descriptionCount++;
        remainingTokens -= textTokens;
        result.descriptionIncluded = true;
        if (!opts.allowImages) result.status = "description-only";
      } else if (!opts.allowImages) {
        result.status = "description-budget";
      }
    }).catch(() => opts.signal?.throwIfAborted());
    opts.signal?.throwIfAborted();
  }
  if (opts.report) opts.report.facetImages = reports;
  return [...admitted].flatMap(([key, { label, hasDescription, image }]) => {
    const text: ContentPart = { type: "text", text: label };
    partImageKeys.set(text, key);
    if (hasDescription) allowStandaloneTurnCaption(text);
    if (image) partImageKeys.set(image, key);
    return image ? [text, image] : [text];
  });
}
