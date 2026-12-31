import {
  DEFAULT_SECTION_LABELS, type SectionId, type FacetSlot, type FacetSlotDefaults, type ImageSlot,
  type ProfileCategory, type TaskTools, type TaskTarget, type TaskDef, type WorkspaceProfile,
} from "./profileTypes";

// ─── Validation ──────────────────────────────────────────────────────────────
// profile.json is hand-editable data that decides *directory names*, so it is
// parsed defensively rather than trusted: a bad entry is dropped with an issue
// recorded, and a file that survives nothing at all falls back to a built-in.
// The Rust side re-validates before creating anything (scaffold_project) — this
// layer is convenience, not the security boundary.

/**
 * Category ids become folder names, so keep them to a portable slug.
 *
 * Exported so tests can assert against the rule itself rather than a copy that
 * could drift from it. `valid_category` in `src-tauri/src/commands.rs` mirrors
 * this deliberately — that side is the boundary, and the two must agree or a
 * category is created on disk and then dropped from the profile.
 */
export const CATEGORY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
/** i18n keys are dotted identifiers; anything else is a typo or worse. */
const PROMPT_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.]{0,79}$/;
export const MAX_CATEGORIES = 24;
const MAX_LABEL_CHARS = 40;
/** Schema size caps — a category schema is a checklist, not a database. */
export const MAX_SLOTS = 12;
const MAX_IMAGE_SLOTS = 8;
/** Suggested trigger words per slot, capped like a facet's own key list. */
const MAX_SLOT_KEYS = 8;
/** Slot hints are pasted into prompts, so they pay per character. */
const MAX_HINT_CHARS = 120;
const FACET_MODES = ["auto", "always", "manual"] as const;
/** Section labels are rendered inside 【】 in the prompt — keep them short. */
const MAX_SECTION_LABEL_CHARS = 20;

const SECTION_IDS = Object.keys(DEFAULT_SECTION_LABELS) as SectionId[];
/**
 * Fields a pack used to carry before packs became purely additive. A file
 * declaring one is old (or copied from an old example), not wrong — the field
 * is ignored with a note rather than an error.
 */
const RETIRED_PROFILE_KEYS = ["terms", "docModel", "systemPromptKey"] as const;

function cleanLabel(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

/**
 * The id + labels every slot has. Null when unusable: like a category, a bad
 * *label* falls back to the id, but a bad *id* has no fallback — it is what
 * ends up in a facet's frontmatter and in a tool-schema enum.
 */
function parseSlotBase(
  raw: unknown,
  what: string,
  issues: string[],
): Omit<FacetSlot, "defaults"> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push(`${what} entry is not an object`);
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!CATEGORY_ID_RE.test(id)) {
    issues.push(`${what} id ${JSON.stringify(rec.id)} is not a valid slot id`);
    return null;
  }
  // The base shape is exactly an `ImageSlot`; a facet slot adds `defaults`.
  const slot: Omit<FacetSlot, "defaults"> = {
    id,
    labelZh: cleanLabel(rec.labelZh, MAX_LABEL_CHARS) ?? id,
    labelEn: cleanLabel(rec.labelEn, MAX_LABEL_CHARS) ?? id,
  };
  // Hints and `expected` are omitted when absent or unusable rather than
  // defaulted, so a schema-less category and a schema whose optional fields
  // were left out serialise (and compare) identically.
  const hintZh = cleanLabel(rec.hintZh, MAX_HINT_CHARS);
  if (hintZh) slot.hintZh = hintZh;
  const hintEn = cleanLabel(rec.hintEn, MAX_HINT_CHARS);
  if (hintEn) slot.hintEn = hintEn;
  if (rec.expected === true) slot.expected = true;
  else if (rec.expected !== undefined && rec.expected !== false) {
    issues.push(`${what} "${id}" expected must be true or false`);
  }
  return slot;
}

/**
 * `FacetSlot.defaults` — what a new facet of this slot is pre-filled with.
 * Undefined when nothing usable was declared, which is also what an entirely
 * absent `defaults` yields: there is no such thing as an empty default set.
 */
function parseSlotDefaults(
  raw: unknown,
  slotId: string,
  issues: string[],
): FacetSlotDefaults | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push(`facet slot "${slotId}" defaults is not an object`);
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const out: FacetSlotDefaults = {};

  if (rec.mode !== undefined) {
    if (typeof rec.mode === "string" && (FACET_MODES as readonly string[]).includes(rec.mode)) {
      out.mode = rec.mode as FacetSlotDefaults["mode"];
    } else {
      issues.push(`facet slot "${slotId}" defaults.mode must be one of ${FACET_MODES.join(" / ")}`);
    }
  }
  if (rec.priority !== undefined) {
    const priority = Number(rec.priority);
    if (Number.isFinite(priority)) out.priority = priority;
    else issues.push(`facet slot "${slotId}" defaults.priority must be a number`);
  }
  if (rec.group !== undefined) {
    const group = cleanLabel(rec.group, MAX_LABEL_CHARS);
    if (group) out.group = group;
    else issues.push(`facet slot "${slotId}" defaults.group is not a usable group name`);
  }
  if (rec.keys !== undefined) {
    if (Array.isArray(rec.keys)) {
      // Cleaned and deduped *before* the cap, so the cap counts keys that will
      // actually be written rather than being eaten by repeats and blanks.
      const keys: string[] = [];
      for (const entry of rec.keys) {
        const key = cleanLabel(entry, MAX_LABEL_CHARS);
        if (key && !keys.includes(key)) keys.push(key);
      }
      if (keys.length > MAX_SLOT_KEYS) {
        issues.push(`facet slot "${slotId}" declares more than ${MAX_SLOT_KEYS} default keys — the rest were ignored`);
        keys.length = MAX_SLOT_KEYS;
      }
      if (keys.length > 0) out.keys = keys;
    } else {
      issues.push(`facet slot "${slotId}" defaults.keys is not an array`);
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function parseFacetSlot(raw: unknown, issues: string[]): FacetSlot | null {
  const base = parseSlotBase(raw, "facet slot", issues);
  if (!base) return null;
  const defaults = parseSlotDefaults((raw as Record<string, unknown>).defaults, base.id, issues);
  return defaults ? { ...base, defaults } : base;
}

/** Shared validator for editable category schemas and project extensions. */
export function parseFacetSlots(raw: unknown, issues: string[]): FacetSlot[] {
  return parseSlotList(raw, "facet slot", MAX_SLOTS, parseFacetSlot, issues);
}

function parseImageSlot(raw: unknown, issues: string[]): ImageSlot | null {
  return parseSlotBase(raw, "image slot", issues);
}

/**
 * One slot list of a category schema. Case-insensitive duplicate ids are
 * rejected for the same reason category ids are (Windows-proof matching, and a
 * facet's `slot` is resolved case-insensitively).
 */
function parseSlotList<T extends { id: string }>(
  raw: unknown,
  what: string,
  max: number,
  parseOne: (raw: unknown, issues: string[]) => T | null,
  issues: string[],
): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push(`${what}s is not an array`);
    return [];
  }
  const out: T[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= max) {
      issues.push(`more than ${max} ${what}s — the rest were ignored`);
      break;
    }
    const slot = parseOne(entry, issues);
    if (!slot) continue;
    const key = slot.id.toLowerCase();
    if (seen.has(key)) {
      issues.push(`duplicate ${what} id "${slot.id}"`);
      continue;
    }
    seen.add(key);
    out.push(slot);
  }
  return out;
}

/**
 * Validate one category. Returns null when it can't be used at all — an
 * unusable *label* falls back to the id, but an unusable *id* has no fallback
 * because it is the folder name.
 *
 * The type schema (`slots` / `imageSlots`) is only attached when non-empty:
 * "has no schema" must be the *absence* of the key, so a plain category still
 * compares and serialises exactly as it did before schemas existed (and old
 * builds, whose parser drops keys it doesn't know, keep reading these files).
 */
function parseCategory(raw: unknown, issues: string[]): ProfileCategory | null {
  if (!raw || typeof raw !== "object") {
    issues.push("category entry is not an object");
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!CATEGORY_ID_RE.test(id)) {
    issues.push(`category id ${JSON.stringify(rec.id)} is not a valid folder name`);
    return null;
  }
  const category: ProfileCategory = {
    id,
    labelZh: cleanLabel(rec.labelZh, MAX_LABEL_CHARS) ?? id,
    labelEn: cleanLabel(rec.labelEn, MAX_LABEL_CHARS) ?? id,
  };
  const slots = parseSlotList(rec.slots, "facet slot", MAX_SLOTS, parseFacetSlot, issues);
  if (slots.length > 0) category.slots = slots;
  const imageSlots = parseSlotList(rec.imageSlots, "image slot", MAX_IMAGE_SLOTS, parseImageSlot, issues);
  if (imageSlots.length > 0) category.imageSlots = imageSlots;
  return category;
}

/**
 * Derive a usable category id (a folder name) from an author-typed label.
 *
 * A latin label slugs down to itself ("Meeting Notes" → "meeting-notes"); a
 * CJK label has nothing the folder-name rule can keep, so it falls back to a
 * neutral `kb` stem. Either way the result is numbered past anything in
 * `taken` (case-insensitive, matching the merge's Windows-proof dedupe).
 */
export function suggestCategoryId(label: string, taken: Iterable<string>): string {
  const existing = new Set<string>();
  for (const id of taken) existing.add(id.toLowerCase());
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
  const base = CATEGORY_ID_RE.test(slug) ? slug : "kb";
  if (!existing.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!existing.has(id)) return id;
  }
}

/**
 * Validate a standalone category list — the project's user-defined categories
 * in a v3 profile.json (a top-level `categories`, not part of any pack). Bad
 * entries are dropped with an issue; case-insensitive duplicates are rejected
 * for the same Windows reason as in `parseProfile`.
 */
export function parseCategoryList(raw: unknown, issues: string[]): ProfileCategory[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push("`categories` is not an array");
    return [];
  }
  const categories: ProfileCategory[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (categories.length >= MAX_CATEGORIES) {
      issues.push(`more than ${MAX_CATEGORIES} categories — the rest were ignored`);
      break;
    }
    const cat = parseCategory(entry, issues);
    if (!cat) continue;
    const key = cat.id.toLowerCase();
    if (seen.has(key)) {
      issues.push(`duplicate category id "${cat.id}"`);
      continue;
    }
    seen.add(key);
    categories.push(cat);
  }
  return categories;
}

/**
 * Task ids are used as prompt-template `scene` keys and as the `task` column in
 * `token_usage`, so keep them to the same portable slug as categories.
 */
export const TASK_ID_RE = CATEGORY_ID_RE;
const MAX_TASKS = 16;
const TASK_TOOLS: TaskTools[] = ["none", "read", "write", "full"];
const TASK_TARGETS: TaskTarget[] = ["append", "replace", "detached"];

function optionalFlag(value: unknown, name: string, issues: string[]): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value || undefined;
  issues.push(`task ${name} must be true or false`);
  return undefined;
}

/**
 * Validate one task. Null when it can't be used at all.
 *
 * `tools` is the field to be strict about: it decides whether a task can reach
 * the write tools, so an unrecognised value must not quietly widen access. It
 * has no safe default either — guessing `none` would silently break a task the
 * author meant to be agentic, and guessing `full` would hand it disk writes. So
 * the whole task is dropped.
 */
function parseTask(raw: unknown, issues: string[]): TaskDef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push("task entry is not an object");
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!TASK_ID_RE.test(id)) {
    issues.push(`task id ${JSON.stringify(rec.id)} is not a valid identifier`);
    return null;
  }
  const tools = rec.tools;
  if (!TASK_TOOLS.includes(tools as TaskTools)) {
    issues.push(`task "${id}" has an unknown tools value ${JSON.stringify(tools)}`);
    return null;
  }
  const target = rec.target;
  if (!TASK_TARGETS.includes(target as TaskTarget)) {
    issues.push(`task "${id}" has an unknown target ${JSON.stringify(target)}`);
    return null;
  }

  const task: TaskDef = { id, tools: tools as TaskTools, target: target as TaskTarget };

  for (const key of ["labelKey", "descKey", "instructionKey"] as const) {
    const value = rec[key];
    if (value === undefined) continue;
    if (typeof value === "string" && PROMPT_KEY_RE.test(value.trim())) task[key] = value.trim();
    else issues.push(`task "${id}" has an invalid ${key}`);
  }
  for (const key of ["labelZh", "labelEn", "descZh", "descEn"] as const) {
    const label = cleanLabel(rec[key], MAX_LABEL_CHARS);
    if (label) task[key] = label;
  }

  const continuation = optionalFlag(rec.continuation, "continuation", issues);
  if (continuation && task.target !== "append") {
    // Continuation *is* appending at an anchor; with any other target the panel
    // would offer bridge/length controls for a result that overwrites or floats.
    issues.push(`task "${id}" is a continuation but its target is "${task.target}" — ignoring`);
  } else if (continuation) {
    task.continuation = true;
  }

  const needsSelection = optionalFlag(rec.needsSelection, "needsSelection", issues);
  if (needsSelection) task.needsSelection = true;
  const referenceWindow = optionalFlag(rec.referenceWindow, "referenceWindow", issues);
  if (referenceWindow) task.referenceWindow = true;
  const freeform = optionalFlag(rec.freeform, "freeform", issues);
  if (freeform) task.freeform = true;
  const hidden = optionalFlag(rec.hidden, "hidden", issues);
  if (hidden) task.hidden = true;
  const batch = optionalFlag(rec.batch, "batch", issues);
  if (batch) task.batch = true;

  if (typeof rec.agentTaskId === "string" && TASK_ID_RE.test(rec.agentTaskId.trim())) {
    task.agentTaskId = rec.agentTaskId.trim();
  } else if (rec.agentTaskId !== undefined) {
    issues.push(`task "${id}" has an invalid agentTaskId`);
  }

  // A task with no instruction key and no freeform input has nothing to say to
  // the model — it would send context and an empty ask.
  if (!task.instructionKey && !task.freeform) {
    issues.push(`task "${id}" has neither an instructionKey nor freeform input`);
    return null;
  }
  return task;
}

interface ParsedProfile {
  profile: WorkspaceProfile;
  /** Human-readable problems found while parsing; empty when the file was clean. */
  issues: string[];
}

/**
 * Turn parsed-JSON data into a usable profile.
 *
 * The file is read as a **patch on top of `fallback`**: any field it omits is
 * inherited. That is what lets `{"id":"ttrpg"}` be a complete, correct profile —
 * callers pass the built-in matching `data.id` when there is one (see
 * ./store), so a file naming a built-in and changing nothing resolves back to
 * that built-in exactly, section labels and all.
 */
export function parseProfile(data: unknown, fallback: WorkspaceProfile): ParsedProfile {
  const issues: string[] = [];
  // Arrays are objects in JS, and one here means the file is not a profile at all.
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { profile: fallback, issues: ["profile is not an object"] };
  }
  const rec = data as Record<string, unknown>;

  // Categories: drop the bad ones, and reject case-insensitive duplicates —
  // Windows would map "Items" and "items" onto one directory.
  //
  // Omitting `categories` entirely means "inherit", which is what makes
  // `{"id":"ttrpg"}` a complete pack. A declared empty list is *valid* now that
  // packs are additive — a pack may bring only tasks. Only a list that was
  // provided non-empty and yielded nothing usable is worth complaining about.
  const categories: ProfileCategory[] = [];
  const seen = new Set<string>();
  const declaresCategories = rec.categories !== undefined;
  const rawCategories = Array.isArray(rec.categories) ? rec.categories : [];
  if (declaresCategories && !Array.isArray(rec.categories)) {
    issues.push("`categories` is not an array");
  }
  for (const raw of rawCategories) {
    if (categories.length >= MAX_CATEGORIES) {
      issues.push(`more than ${MAX_CATEGORIES} categories — the rest were ignored`);
      break;
    }
    const cat = parseCategory(raw, issues);
    if (!cat) continue;
    const key = cat.id.toLowerCase();
    if (seen.has(key)) {
      issues.push(`duplicate category id "${cat.id}"`);
      continue;
    }
    seen.add(key);
    categories.push(cat);
  }
  // A declared, well-formed, empty list is deliberate (a tasks-only pack);
  // anything else that yielded nothing — omitted, malformed, or all-dropped —
  // inherits the fallback's.
  const deliberatelyEmptyCategories =
    Array.isArray(rec.categories) && rec.categories.length === 0;
  if (categories.length === 0 && !deliberatelyEmptyCategories) {
    if (declaresCategories) {
      issues.push(`no usable categories — inheriting the "${fallback.id}" pack's`);
    }
    // Inherit the fallback's categories but keep this file's other fields, so a
    // pack can override just the section labels and leave the layout alone.
    categories.push(...fallback.categories);
  }

  // Tasks: same contract as categories — omitted inherits silently, a declared
  // empty list is valid (a categories-only pack), and a declared list that
  // yielded nothing usable warns and inherits. Replacing rather than layering,
  // because a task list is an *ordered menu*: merging one entry into the
  // fallback's would put it in an arbitrary place, and there would be no way to
  // remove a task you don't want.
  const tasks: TaskDef[] = [];
  const seenTasks = new Set<string>();
  const declaresTasks = rec.tasks !== undefined;
  const rawTasks = Array.isArray(rec.tasks) ? rec.tasks : [];
  if (declaresTasks && !Array.isArray(rec.tasks)) issues.push("`tasks` is not an array");
  for (const raw of rawTasks) {
    if (tasks.length >= MAX_TASKS) {
      issues.push(`more than ${MAX_TASKS} tasks — the rest were ignored`);
      break;
    }
    const task = parseTask(raw, issues);
    if (!task) continue;
    if (seenTasks.has(task.id)) {
      issues.push(`duplicate task id "${task.id}"`);
      continue;
    }
    seenTasks.add(task.id);
    tasks.push(task);
  }
  // An `agentTaskId` pointing at a task this profile doesn't have would give the
  // panel a toggle that can't resolve — drop the pointer, keep the task.
  for (const task of tasks) {
    if (task.agentTaskId && !seenTasks.has(task.agentTaskId)) {
      issues.push(`task "${task.id}" points at unknown agentTaskId "${task.agentTaskId}"`);
      delete task.agentTaskId;
    }
  }
  const deliberatelyEmptyTasks = Array.isArray(rec.tasks) && rec.tasks.length === 0;
  if (tasks.length === 0 && !deliberatelyEmptyTasks) {
    if (declaresTasks) {
      issues.push(`no usable tasks — inheriting the "${fallback.id}" pack's`);
    }
    tasks.push(...fallback.tasks);
  }

  // Sections layer *over* the fallback's rather than replacing them, so a file
  // overriding one label keeps that profile's wording for the rest.
  //
  // Replacing wholesale looked defensible ("an author editing this block states
  // the full set they want") but wasn't: an unnamed section does not come out
  // blank, it falls through `sectionLabel` to `DEFAULT_SECTION_LABELS` — which
  // *are* the novel labels. So `{"id":"ttrpg","sections":{"outline":"…"}}`
  // prompted a TTRPG author with 【上一章结尾】/【设定资料】 (that lore block
  // has since been renamed 【知识库】), exactly the
  // mislabelling profiles exist to prevent. An author who does want the shared
  // default for one section can still say so by setting it explicitly.
  const sections: Partial<Record<SectionId, string>> = { ...fallback.sections };
  if (rec.sections && typeof rec.sections === "object" && !Array.isArray(rec.sections)) {
    const rawSections = rec.sections as Record<string, unknown>;
    for (const key of Object.keys(rawSections)) {
      if (!SECTION_IDS.includes(key as SectionId)) {
        issues.push(`unknown section "${key}"`);
        continue;
      }
      const label = cleanLabel(rawSections[key], MAX_SECTION_LABEL_CHARS);
      if (!label) {
        issues.push(`section "${key}" has an unusable label`);
        continue;
      }
      sections[key as SectionId] = label;
    }
  } else if (rec.sections !== undefined) {
    issues.push("`sections` is not an object");
  }

  // Fields packs no longer carry (vocabulary, doc model, persona) are ignored
  // with a note: the app owns those dimensions now, and silently eating the
  // field would leave the author wondering why their wording never shows up.
  for (const key of RETIRED_PROFILE_KEYS) {
    if (rec[key] !== undefined) {
      issues.push(`\`${key}\` is no longer part of a pack — packs only add tasks and categories; ignored`);
    }
  }

  // Labels: inherit the fallback's when this file *is* that profile, otherwise
  // fall back to the id. Inheriting unconditionally would label a project named
  // "weekly" as 小说 just because the novel profile was the fallback.
  const id = cleanLabel(rec.id, MAX_LABEL_CHARS) ?? fallback.id;
  const inherits = id === fallback.id;
  return {
    profile: {
      id,
      labelZh: cleanLabel(rec.labelZh, MAX_LABEL_CHARS) ?? (inherits ? fallback.labelZh : id),
      labelEn: cleanLabel(rec.labelEn, MAX_LABEL_CHARS) ?? (inherits ? fallback.labelEn : id),
      categories,
      tasks,
      sections,
    },
    issues,
  };
}
