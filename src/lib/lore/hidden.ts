/**
 * Hidden-facet access control & prompt-formatting helpers.
 *
 * A hidden facet represents a character/faction/world secret (e.g. disguised
 * gender, murder culprit clue). Writing and narrator modes see it with explicit
 * secrecy markers, whereas in roleplay character mode, another entry's hidden
 * facets are structurally isolated unless the character is explicitly bound to
 * them as a confidant.
 */

import i18n from "../../i18n";
import { isSamePath, pathKey } from "../paths";
import type { LoreEntity, LoreFacet, LoreImage } from "./model";

export interface HiddenFacetAccess {
  /** Character's own entry dirPath (null if no primary entry). */
  primaryDirPath: string | null;
  /** Normalized `pathKey(`${dirPath}#${file}`)` keys explicitly bound to this character. */
  allowedFacets: ReadonlySet<string>;
  /**
   * Normalized `pathKey(`${dirPath}#${file}`)` keys explicitly hidden for this
   * character (overrides public/auto/always/self-entry visibility).
   */
  deniedFacets?: ReadonlySet<string>;
}

/** True when `facet` is hidden or explicitly denied under `access`. */
export function isHiddenFacetIsolated(
  entityDir: string,
  facet: Pick<LoreFacet, "file" | "hidden">,
  access?: HiddenFacetAccess,
): boolean {
  if (!access) return false;
  const key = pathKey(`${entityDir}#${facet.file}`);
  if (access.deniedFacets?.has(key)) return true;
  if (!facet.hidden) return false;
  if (access.primaryDirPath && isSamePath(entityDir, access.primaryDirPath)) return false;
  return !access.allowedFacets.has(key);
}

/**
 * True when an image is linked to one or more facets and *all* linking facets
 * are isolated under `access` (so unlinked gallery images stay visible, and an
 * image shared with a public facet remains visible).
 */
export function isHiddenFacetImageIsolated(
  entity: Pick<LoreEntity, "dirPath" | "facets">,
  image: Pick<LoreImage, "id">,
  access?: HiddenFacetAccess,
): boolean {
  if (!access || !image.id) return false;
  const linking = (entity.facets ?? []).filter((f) => f.imageIds?.includes(image.id!));
  if (linking.length === 0) return false;
  return linking.every((f) => isHiddenFacetIsolated(entity.dirPath, f, access));
}

/** Format a facet heading and optional disclosure rule line for model prompts. */
export function formatHiddenFacetHeading(
  title: string,
  facet: Pick<LoreFacet, "hidden" | "hiddenNote">,
): { heading: string; ruleLine: string | null } {
  if (!facet.hidden) return { heading: title, ruleLine: null };
  const tag = i18n.t("ai.instructions.hiddenFacetTag", { defaultValue: "隐藏信息" });
  const ruleLabel = i18n.t("ai.instructions.hiddenFacetRule", { defaultValue: "保密条件" });
  const note = facet.hiddenNote?.trim();
  return {
    heading: `${title} [${tag}]`,
    ruleLine: note ? `> [${ruleLabel}] ${note}` : null,
  };
}
