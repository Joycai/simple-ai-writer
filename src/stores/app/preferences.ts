import { readPref } from "../../lib/prefs";
import { parseOpenedAt, parsePinnedProjects, parseRecentProjects } from "../../lib/recentProjects";
import { MAX_DRAFTS } from "../../lib/ai/drafts";
import { isRoleplayEnabled } from "../../lib/roleplay/flag";
import { DEFAULT_MAX_OUTPUT_KEY, DEFAULT_MAX_OUTPUT_MAX } from "../../lib/ai/modelLimits";
import {
  DEFAULT_IMAGE_LONG_EDGE,
  IMAGE_LONG_EDGE_KEY,
  IMAGE_LONG_EDGE_MAX,
  IMAGE_LONG_EDGE_MIN,
} from "../../lib/image/downscalePlan";
import { imageDetail } from "../../lib/ai/imagePart";
import {
  CONTEXT_UTILIZATION_DEFAULT,
  CONTEXT_UTILIZATION_MAX,
  CONTEXT_UTILIZATION_MIN,
  COMPACT_TRIGGER_RATIO_DEFAULT,
  COMPACT_TRIGGER_RATIO_MAX,
  COMPACT_TRIGGER_RATIO_MIN,
  COMPACT_TRIGGER_TOKENS_DEFAULT,
  COMPACT_TRIGGER_TOKENS_MAX,
  COMPACT_TRIGGER_TOKENS_MIN,
} from "../../lib/context/budget";
import { PREVIEW_ZOOM_DEFAULT, snapPreviewZoom } from "../../lib/editor/previewZoom";
import type { ContentMode } from "../../lib/theme/contentColors";
import { DEFAULT_MARKDOWN_THEME } from "../../lib/theme/markdownThemes";
import { BUILTIN_THEME_FOR_SCHEME, type ColorScheme } from "../../lib/theme/scheme";
import { FONT_PACK_IDS, type FontPackErrorCode, type FontPackId } from "../../lib/theme/fontPacks";
import type { AiDrawerMode } from "../appStore";

export type ThemeMode = "dark" | "light" | "system";
export type Language = "zh-CN" | "en";
/** 1–4 name system faces; the packs are downloaded on first pick (lib/theme/fontPacks). */
export type FontScheme = "manuscript" | "song" | "hei" | "kai" | FontPackId;

const FONT_SCHEMES: FontScheme[] = ["manuscript", "song", "hei", "kai", ...FONT_PACK_IDS];

/**
 * Where a downloadable font pack stands on **this machine**. Not a preference:
 * `app:fontScheme` says what the author chose (and travels in a config
 * backup); whether the files are here is read off disk at startup.
 */
export interface FontPackState {
  status: "absent" | "downloading" | "ready" | "error";
  /** Bytes — `total` is known before the first byte, from the pinned table. */
  done: number;
  total: number;
  error?: FontPackErrorCode;
  /**
   * Bytes an unfinished download left on disk (not "ready" only; absent = none).
   * What the card's 清除 would free; a pick resumes from them instead.
   */
  leftover?: number;
}

/** Where deleting the pack in use leaves the author: the sans stack both packs fall back to. */
export const FONT_PACK_FALLBACK: FontScheme = "hei";

export const THEME_KEY = "app:theme";
export const THEME_LIGHT_KEY = "app:themeLight";
export const THEME_DARK_KEY = "app:themeDark";
export const LANG_KEY = "app:language";
export const FONT_KEY = "app:fontScheme";
export const MD_THEME_KEY = "app:markdownTheme";
export const PREVIEW_ZOOM_KEY = "app:previewZoom";
export const SIDEBAR_WIDTH_KEY = "app:sidebarWidth";
export const RECENT_PROJECTS_KEY = "app:recentProjects";
export const PINNED_PROJECTS_KEY = "app:pinnedProjects";
export const OPENED_AT_KEY = "app:projectOpenedAt";
export const PIN_HINT_KEY = "app:pinHintDone";
export const LORE_BUDGET_KEY = "app:loreBudgetTokens";
export const CONTEXT_UTILIZATION_KEY = "app:contextUtilization";
export const AUTO_COMPACT_KEY = "app:autoCompact";
export const COMPACT_TOKENS_KEY = "app:compactTriggerTokens";
export const COMPACT_RATIO_KEY = "app:compactTriggerRatio";
export const AI_DRAWER_MODE_KEY = "app:aiDrawerMode";
export const AI_COMPANION_MODE_KEY = "app:aiCompanionMode";
export const AI_COMPANION_WIDTH_KEY = "app:aiCompanionWidth";
export const DRAFT_COUNT_KEY = "app:draftCount";

/**
 * Token budget bounds for the 【知识库】 block (see lib/context/loreSelect).
 * The ceiling is sized for large-context models (128k-class) — the block still
 * has to share the window with the document, memory and the model's reply, so
 * spending the whole budget on lore is the author's call, not the default.
 */
export const LORE_BUDGET_MIN = 200;
export const LORE_BUDGET_MAX = 128_000;
const LORE_BUDGET_DEFAULT = 600;

/**
 * 预算的档位。**「提高预算」跨的就是这一档。**
 *
 * 住在这里而不是某个面板里：写作面板的注入报告和扮演的取材条各有一个同名的
 * 「提高预算」入口，两处点下去必须跨同样的步长——同一句话跨不同的步子，是最容易
 * 让作者对不上账的一种不一致。
 */
export const LORE_BUDGET_OPTIONS = [600, 2000, 8000, 32000] as const;


/**
 * Read as functions rather than computed once into consts: the same values
 * have to be re-derived when a config backup replaces the stored preferences
 * (see `reloadFromPrefs`), and a second copy of "how a font scheme is
 * validated" is how the two ends drift apart.
 */
function storedTheme(): ThemeMode {
  return (readPref(THEME_KEY) as ThemeMode | null) ?? "dark";
}
/**
 * The theme id for one polarity — a theme file's id or the built-in. Not
 * validated here: whether the file exists and parses is the registry's call
 * (`lib/theme/install`), and an id it cannot honour falls back to the
 * built-in at apply time while the preference stays as the author set it.
 */
function storedThemeFor(scheme: ColorScheme): string {
  const raw = readPref(scheme === "light" ? THEME_LIGHT_KEY : THEME_DARK_KEY)?.trim();
  return raw || BUILTIN_THEME_FOR_SCHEME[scheme];
}
function storedLang(): Language {
  return (readPref(LANG_KEY) as Language | null) ?? "zh-CN";
}
function storedFontScheme(): FontScheme {
  const raw = readPref(FONT_KEY) as FontScheme | null;
  return raw && FONT_SCHEMES.includes(raw) ? raw : "manuscript";
}
/**
 * A built-in id or a typography theme file's id. Like the appearance ids,
 * not validated here: the registry decides whether the file exists and
 * parses, and falls back to the default at apply time without rewriting it.
 */
function storedMarkdownTheme(): string {
  return readPref(MD_THEME_KEY)?.trim() || DEFAULT_MARKDOWN_THEME;
}
function storedPreviewZoom(): number {
  const raw = parseFloat(readPref(PREVIEW_ZOOM_KEY) ?? "");
  return raw ? snapPreviewZoom(raw) : PREVIEW_ZOOM_DEFAULT;
}

// Normalisation, dedup and the cap live in lib/recentProjects (pure, shared
// with the multi-instance merge that runs at persist time). The cap counts
// unpinned entries only, so the pin row has to be read first.
function loadPinnedProjects(): string[] {
  return parsePinnedProjects(readPref(PINNED_PROJECTS_KEY));
}
function loadRecentProjects(pinned: readonly string[]): string[] {
  return parseRecentProjects(readPref(RECENT_PROJECTS_KEY), pinned);
}

export const SIDEBAR_MIN = 160;
export const SIDEBAR_MAX = 500;
const AI_COMPANION_MIN = 340;
const AI_COMPANION_MAX = 640;
const AI_COMPANION_DEFAULT = 380;

export function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

export function clampAiCompanionWidth(w: number): number {
  return clamp(w, AI_COMPANION_MIN, AI_COMPANION_MAX);
}

/**
 * The sidebar bounds, for the drag preview: while the handle is being dragged
 * the width lives in a CSS variable (no store write per mousemove), but the
 * live value must still respect the same bounds the committed one will.
 */
export function clampSidebarWidth(w: number): number {
  return clamp(w, SIDEBAR_MIN, SIDEBAR_MAX);
}

const storedSidebarWidth = () =>
  clamp(parseInt(readPref(SIDEBAR_WIDTH_KEY) ?? "240", 10), SIDEBAR_MIN, SIDEBAR_MAX);
const storedLoreBudget = () =>
  clamp(
    parseInt(readPref(LORE_BUDGET_KEY) ?? String(LORE_BUDGET_DEFAULT), 10) || LORE_BUDGET_DEFAULT,
    LORE_BUDGET_MIN, LORE_BUDGET_MAX,
  );
const storedContextUtilization = () =>
  clamp(
    parseFloat(readPref(CONTEXT_UTILIZATION_KEY) ?? "") || CONTEXT_UTILIZATION_DEFAULT,
    CONTEXT_UTILIZATION_MIN, CONTEXT_UTILIZATION_MAX,
  );
// Absent = on: the switch was added after compaction shipped, and an install
// that never saw it must keep folding the way it always has.
const storedAutoCompact = () => readPref(AUTO_COMPACT_KEY) !== "0";
const storedCompactTriggerTokens = () =>
  clamp(
    parseInt(readPref(COMPACT_TOKENS_KEY) ?? "", 10) || COMPACT_TRIGGER_TOKENS_DEFAULT,
    COMPACT_TRIGGER_TOKENS_MIN, COMPACT_TRIGGER_TOKENS_MAX,
  );
const storedCompactTriggerRatio = () =>
  clamp(
    parseFloat(readPref(COMPACT_RATIO_KEY) ?? "") || COMPACT_TRIGGER_RATIO_DEFAULT,
    COMPACT_TRIGGER_RATIO_MIN, COMPACT_TRIGGER_RATIO_MAX,
  );
const storedDraftCount = () => clamp(parseInt(readPref(DRAFT_COUNT_KEY) ?? "1", 10) || 1, 1, MAX_DRAFTS);
/**
 * App-wide fallback for a model's per-reply output cap. 0 = no opinion, which
 * is the default and leaves each protocol's own behaviour alone.
 *
 * Stored here for the settings UI to bind to; the *authority* is
 * `lib/ai/modelLimits.defaultMaxOutput()`, which reads the same pref at call
 * time — the request path must not depend on a React store being current.
 */
const storedDefaultMaxOutput = () =>
  clamp(parseInt(readPref(DEFAULT_MAX_OUTPUT_KEY) ?? "0", 10) || 0, 0, DEFAULT_MAX_OUTPUT_MAX);

/**
 * Longest edge a picture may carry to a model. Same arrangement as the output
 * cap above: this copy exists for the settings field to bind to, and the
 * authority is `lib/image/downscalePlan.imageMaxLongEdge()`, read at the
 * moment a picture is actually sent.
 *
 * Zero is a real value here, not an empty one — an author who clears the field
 * is asking for the pre-downscaling behaviour back, and must not have the
 * default handed to them instead.
 */
const storedImageMaxLongEdge = () => {
  const raw = readPref(IMAGE_LONG_EDGE_KEY);
  if (raw === null) return DEFAULT_IMAGE_LONG_EDGE;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? clamp(n, IMAGE_LONG_EDGE_MIN, IMAGE_LONG_EDGE_MAX) : 0;
};

const storedAiDrawerMode = (): AiDrawerMode => {
  const raw = readPref(AI_DRAWER_MODE_KEY);
  return raw === "chat" || raw === "consistency" || raw === "generate" ? raw : "chat";
};
const storedAiCompanionOpenMode = (): "docked" | "wide" =>
  readPref(AI_COMPANION_MODE_KEY) === "wide" ? "wide" : "docked";
const storedAiCompanionWidth = (): number =>
  clampAiCompanionWidth(parseInt(readPref(AI_COMPANION_WIDTH_KEY) ?? String(AI_COMPANION_DEFAULT), 10) || AI_COMPANION_DEFAULT);

/** The pref-backed slice, re-derivable in one call. */
export function prefBackedState() {
  const pinnedProjects = loadPinnedProjects();
  return {
    theme: storedTheme(),
    themeLight: storedThemeFor("light"),
    themeDark: storedThemeFor("dark"),
    language: storedLang(),
    fontScheme: storedFontScheme(),
    markdownTheme: storedMarkdownTheme(),
    contentMode: (["auto", "light", "dark"].includes(readPref("app:contentMode") ?? "") ? readPref("app:contentMode") : "follow") as ContentMode,
    contentLight: readPref("app:contentLight") || "morandi-content-light",
    contentDark: readPref("app:contentDark") || "morandi-content-dark",
    previewZoom: storedPreviewZoom(),
    sidebarWidth: storedSidebarWidth(),
    pinnedProjects,
    recentProjects: loadRecentProjects(pinnedProjects),
    projectOpenedAt: parseOpenedAt(readPref(OPENED_AT_KEY)),
    pinHintDone: readPref(PIN_HINT_KEY) === "1",
    loreBudgetTokens: storedLoreBudget(),
    contextUtilization: storedContextUtilization(),
    autoCompact: storedAutoCompact(),
    compactTriggerTokens: storedCompactTriggerTokens(),
    compactTriggerRatio: storedCompactTriggerRatio(),
    draftCount: storedDraftCount(),
    defaultMaxOutput: storedDefaultMaxOutput(),
    imageMaxLongEdge: storedImageMaxLongEdge(),
    imageDetail: imageDetail() ?? ("" as const),
    aiDrawerMode: storedAiDrawerMode(),
    aiCompanionPreferredOpenMode: storedAiCompanionOpenMode(),
    aiCompanionWidth: storedAiCompanionWidth(),
    roleplayEnabled: isRoleplayEnabled(),
  };
}
