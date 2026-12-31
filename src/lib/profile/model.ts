import type { WorkspaceProfile, ProfileCategory, TaskDef } from "./profileTypes";
import { NOVEL_PROFILE } from "./novelPack";
import { TTRPG_PROFILE } from "./ttrpgPack";
import { COPY_PROFILE, WEEKLY_PROFILE, FEEDBACK_PROFILE } from "./writingPacks";
import { WECHAT_PROFILE, BID_PROFILE } from "./publicationPacks";

export {
  type ProfileCategory, type FacetSlot, type ImageSlot, type SectionId, type DocModel, type TaskTools,
  type TaskDef, type WorkspaceProfile, DEFAULT_DOC_MODEL, DEFAULT_TASKS, DEFAULT_SECTION_LABELS,
  DEFAULT_TERMS, type ResolvedTerms, appTerms,
} from "./profileTypes";
export { NOVEL_PROFILE } from "./novelPack";
export { TTRPG_PROFILE } from "./ttrpgPack";
export { COPY_PROFILE, WEEKLY_PROFILE, FEEDBACK_PROFILE } from "./writingPacks";
export { BID_PROFILE, WECHAT_PROFILE } from "./publicationPacks";
export {
  CATEGORY_ID_RE, MAX_CATEGORIES, MAX_SLOTS, parseFacetSlots, suggestCategoryId, parseCategoryList,
  TASK_ID_RE, parseProfile,
} from "./parseProfile";

/** Every built-in profile, in the order a picker should show them. */
export const BUILTIN_PROFILES: readonly WorkspaceProfile[] = [
  NOVEL_PROFILE,
  TTRPG_PROFILE,
  COPY_PROFILE,
  WECHAT_PROFILE,
  WEEKLY_PROFILE,
  FEEDBACK_PROFILE,
  BID_PROFILE,
];

/** Look up a built-in profile by id, or null when the id isn't one. */
export function builtinProfile(id: string): WorkspaceProfile | null {
  return BUILTIN_PROFILES.find((p) => p.id === id) ?? null;
}

/** Category label in the active UI language. */
export function categoryLabel(cat: ProfileCategory, isZh: boolean): string {
  return isZh ? cat.labelZh : cat.labelEn;
}

/**
 * A category as **model-facing text**: `id(label)` when the label says more
 * than the id, the bare id otherwise. The id is the wire value (folder name,
 * enum member); the label is what the author actually says — a model that has
 * only ever seen `characters` cannot tell it is the category the author calls
 * 「人物」, and invents a duplicate instead of using it. One format everywhere
 * (tool descriptions, list_lore_entities output), so the pairing reads as one
 * fact rather than two spellings.
 */
export function categoryRef(cat: ProfileCategory, isZh: boolean): string {
  const label = categoryLabel(cat, isZh).trim();
  return label.toLowerCase() === cat.id.toLowerCase() ? cat.id : `${cat.id}(${label})`;
}

/** Facet- or image-slot label in the active UI language (as `categoryLabel`). */
export function slotLabel(slot: { labelZh: string; labelEn: string }, isZh: boolean): string {
  return isZh ? slot.labelZh : slot.labelEn;
}

/** Profile label in the active UI language. */
export function profileLabel(profile: WorkspaceProfile, isZh: boolean): string {
  return isZh ? profile.labelZh : profile.labelEn;
}

/**
 * A task's label: its i18n key when it has one, else its literal, else the id.
 *
 * `t` is passed in rather than imported so this module stays dependency-free —
 * it is also imported by the Rust-facing validation path and by tests that mock
 * i18n away. Every caller already has a translator to hand.
 */
export function taskLabel(
  task: TaskDef,
  isZh: boolean,
  t: (key: string) => string,
): string {
  if (task.labelKey) return t(task.labelKey);
  return (isZh ? task.labelZh : task.labelEn) || task.id;
}

/** Same resolution for the one-line description; empty when the task has none. */
export function taskDesc(
  task: TaskDef,
  isZh: boolean,
  t: (key: string) => string,
): string {
  if (task.descKey) return t(task.descKey);
  return (isZh ? task.descZh : task.descEn) ?? "";
}
