import type { SearchScope } from "../lib/search/globalSearch";
import { create } from "zustand";
import i18n from "../i18n";
import { writePref } from "../lib/prefs";
import { MAX_DRAFTS } from "../lib/ai/drafts";
import { isRoleplayEnabled, setRoleplayEnabled as persistRoleplayEnabled } from "../lib/roleplay/flag";
import { DEFAULT_MAX_OUTPUT_KEY, DEFAULT_MAX_OUTPUT_MAX } from "../lib/ai/modelLimits";
import { IMAGE_LONG_EDGE_KEY, IMAGE_LONG_EDGE_MAX, IMAGE_LONG_EDGE_MIN } from "../lib/image/downscalePlan";
import { IMAGE_DETAIL_KEY } from "../lib/ai/imagePart";
import type { ImageDetail } from "../lib/ai/types";
import {
  CONTEXT_UTILIZATION_MAX,
  CONTEXT_UTILIZATION_MIN,
  COMPACT_TRIGGER_RATIO_MAX,
  COMPACT_TRIGGER_RATIO_MIN,
  COMPACT_TRIGGER_TOKENS_MAX,
  COMPACT_TRIGGER_TOKENS_MIN,
} from "../lib/context/budget";
import { PREVIEW_ZOOM_MAX, PREVIEW_ZOOM_MIN, snapPreviewZoom, stepPreviewZoom } from "../lib/editor/previewZoom";
import type { ContentMode } from "../lib/theme/contentColors";
import type { ColorScheme } from "../lib/theme/scheme";
import {
  applyFontFaces,
  applyResolvedMarkdownTheme,
  applyResolvedTheme,
  ensureSelectedLoaded,
  type SelectedThemes,
} from "../lib/theme/install";
import {
  FONT_PACK_IDS,
  FontPackError,
  fontPackData,
  installFontPack,
  isFontPackId,
  packBytes,
  packFacesCss,
  pruneOtherVersions,
  leftoverBytes,
  readInstalled,
  removeFontPack as deleteFontPackFiles,
  type FontPackId,
} from "../lib/theme/fontPacks";
import { IS_TAURI } from "../lib/platform";
import {
  type ThemeMode,
  type Language,
  type FontScheme,
  type FontPackState,
  FONT_PACK_FALLBACK,
  THEME_KEY,
  THEME_LIGHT_KEY,
  THEME_DARK_KEY,
  LANG_KEY,
  FONT_KEY,
  MD_THEME_KEY,
  PREVIEW_ZOOM_KEY,
  SIDEBAR_WIDTH_KEY,
  LORE_BUDGET_KEY,
  CONTEXT_UTILIZATION_KEY,
  AUTO_COMPACT_KEY,
  COMPACT_TOKENS_KEY,
  COMPACT_RATIO_KEY,
  AI_DRAWER_MODE_KEY,
  AI_COMPANION_MODE_KEY,
  AI_COMPANION_WIDTH_KEY,
  DRAFT_COUNT_KEY,
  LORE_BUDGET_MIN,
  LORE_BUDGET_MAX,
  SIDEBAR_MIN,
  SIDEBAR_MAX,
  clamp,
  clampAiCompanionWidth,
  prefBackedState,
} from "./app/preferences";
import { recentActions } from "./app/recent";
export {
  type ThemeMode,
  type Language,
  type FontScheme,
  type FontPackState,
  FONT_PACK_FALLBACK,
  LORE_BUDGET_MIN,
  LORE_BUDGET_MAX,
  LORE_BUDGET_OPTIONS,
  clampAiCompanionWidth,
  clampSidebarWidth,
} from "./app/preferences";

export type MainView = "editor" | "lore-wall" | "roleplay";
export type AiDrawerMode = "generate" | "chat" | "consistency";
type AiCompanionMode = "collapsed" | "docked" | "wide";
/** Every pane the settings page renders — `openSettings(tab)` can reach all of
 *  them, so this union and SettingsPage's nav must stay in step. */
export type SettingsTab =
  | "mcp"
  | "general"
  | "appearance"
  | "docx-format"
  | "providers-models"
  | "fees"
  | "model-groups"
  | "subagents"
  | "prompts"
  | "usage"
  | "context-memory"
  | "semantic-retrieval"
  | "lab"
  | "shortcuts"
  | "about"
  | "sync";
export type ProjectConfigTab = "workspace" | "semantic" | "sync";
type SideTab = "files" | "outline";

/**
 * A *screen* — one destination of the top space switcher, and what the
 * ⌘1‥⌘4 shortcuts switch between (see `showScreen`).
 */
export type AppScreen = "write" | "knowledge" | "roleplay" | "settings";

/**
 * Whether a view is one an open folder is a precondition for.
 *
 * The knowledge base and the theater are both *project* data — with no folder
 * open there is nothing for either to show and the launcher is shown instead.
 */
export function viewNeedsProject(view: MainView): boolean {
  return view === "lore-wall" || view === "roleplay";
}

/** The same gate in the top switcher's vocabulary — see AppScreen on why there are two. */
export function screenNeedsProject(screen: AppScreen): boolean {
  return screen === "knowledge" || screen === "roleplay";
}

export interface AppState {
  theme: ThemeMode;
  /** The appearance theme each polarity uses (`lib/theme/install`): 跟随系统 is a pair. */
  themeLight: string;
  themeDark: string;
  language: Language;
  fontScheme: FontScheme;
  fontPacks: Record<FontPackId, FontPackState>;
  /**
   * Each installed pack's `@font-face` rules, as injected into the page — also
   * handed to the sandboxed samples, which can't see the page's. Per pack, so a
   * sample or a PDF carries only the font it draws.
   */
  fontFaces: Partial<Record<FontPackId, string>>;
  markdownTheme: string;
  contentMode: ContentMode;
  contentLight: string;
  contentDark: string;
  setContentColors: (mode: ContentMode, light?: string, dark?: string) => void;
  /**
   * How large the rendered preview draws, as a factor on the ladder in
   * `lib/editor/previewZoom`. An appearance preference like the markdown
   * theme — one setting for every document, kept across restarts, and carried
   * in a config backup.
   */
  previewZoom: number;
  sidebarCollapsed: boolean;
  zenMode: boolean;
  sidebarWidth: number;
  recentProjects: string[];
  /**
   * The projects the author pinned: a set of markers over `recentProjects`,
   * not a second list. Pinned entries survive 清空, are exempt from the
   * recents cap, and sort above the rest (`splitProjects`).
   */
  pinnedProjects: string[];
  /** When each listed project was last opened (path → epoch ms). Only the
   *  widest sidebar layout prints it; a missing stamp simply shows nothing. */
  projectOpenedAt: Record<string, number>;
  /** The "you can pin a project" hint is a first-run nudge: one successful
   *  pin retires it for good. */
  pinHintDone: boolean;
  /** Token budget for lore injection (the 【知识库】 block). */
  loreBudgetTokens: number;
  /** Share of the model's context window one request may occupy (0–1). */
  contextUtilization: number;
  /**
   * 对话归纳 (docs/feature/agent/compact-threshold-plan.md): whether the chat
   * and roleplay fold old turns on their own past the trigger, and the two
   * author-set lines the trigger is the lowest of — an absolute token count
   * and a share of the model's window. Resolved by `compactTriggerFor`.
   */
  autoCompact: boolean;
  compactTriggerTokens: number;
  compactTriggerRatio: number;
  /**
   * Fallback per-reply output cap for models that declare none and aren't in
   * the built-in table (`lib/ai/modelLimits`). 0 = leave it to each protocol.
   */
  defaultMaxOutput: number;
  imageMaxLongEdge: number;
  /**
   * The `detail` hint sent beside every picture. "" = send no field, which is
   * what the endpoints call `auto` — see lib/ai/imagePart for why the string
   * is never sent. The authority is `imageDetail()`, read when a picture
   * actually goes out; this copy exists for the settings control to bind to.
   */
  imageDetail: "" | ImageDetail;
  /**
   * How many drafts a generative task should produce (1–`MAX_DRAFTS`).
   *
   * A user preference rather than per-run state, so "always give me three
   * options" survives restarts. Tasks that can't fan out clamp it themselves —
   * see `draftCountFor` in aiTaskStore, which owns that rule.
   */
  draftCount: number;
  activeSideTab: SideTab;

  // Manuscript additions
  mainView: MainView;
  showCommandPalette: boolean;
  /**
   * 「以某个档打开」的请求（⌘P ＝ 打开并落到「文档」档）。带 seq 是因为面板已开着时
   * 再按 ⌘P 也要切档——同一个值不会触发两次。null ＝ 沿用面板自己记的上次档位。
   */
  paletteScopeRequest: { scope: SearchScope; seq: number } | null;
  showAiDrawer: boolean;
  aiOpenBySpace: Record<MainView, boolean>;
  aiDrawerMode: AiDrawerMode;
  aiCompanionMode: AiCompanionMode;
  aiCompanionPreferredOpenMode: "docked" | "wide";
  aiCompanionWidth: number;
  setAiCompanionMode: (mode: AiCompanionMode) => void;
  setAiCompanionWidth: (w: number | ((prev: number) => number)) => void;
  /**
   * Bumped to ask the assistant header's model picker to open itself.
   *
   * A nonce rather than a boolean: the picker owns its own open/closed state
   * (it also answers ⌘M and outside clicks), and this only has to carry
   * "someone asked, again" — a boolean would need a reset handshake and would
   * silently no-op on a second request.
   */
  modelPickerNonce: number;
  showOnboarding: boolean;
  /** Settings page visibility + which pane it opens on. Lives here rather than
   *  in App so any surface (e.g. the model picker's 管理供应商) can reach it.
   *  Deliberately not a `MainView`: `navStore.navigationBlocked()` reads this
   *  flag to keep settings out of the back/forward history. */
  showSettings: boolean;
  settingsTab: SettingsTab;
  showProjectConfig: boolean;
  projectConfigTab: ProjectConfigTab;
  roleplayEnabled: boolean;
  setRoleplayEnabled: (on: boolean) => void;

  setTheme: (theme: ThemeMode) => void;
  /** Pick the appearance theme for one polarity. */
  setThemeFor: (scheme: ColorScheme, id: string) => void;
  /** Re-apply the resolved theme — after the registry reloaded (设置 → 重新载入). */
  applyCurrentTheme: (animated?: boolean) => void;
  setLanguage: (lang: Language) => void;
  /** Pick a font scheme; a pack that isn't on this machine starts downloading. */
  setFontScheme: (scheme: FontScheme) => void;
  /**
   * Read which packs are on disk and inject their faces. With `download`
   * (the default — startup), also fetch the chosen pack if it's missing;
   * without (another window may have changed the disk), only look.
   */
  initFontPacks: (opts?: { download?: boolean }) => Promise<void>;
  /** Re-read the packs off disk without downloading — the settings page and a window regaining focus. No-op outside Tauri. */
  refreshFontPacks: () => void;
  /** Download (or retry) a pack. Resolves when it settles either way; state says how. */
  downloadFontPack: (id: FontPackId) => Promise<void>;
  /** Delete a pack from this machine — installed, or what a failed download left; if it's the one in use, switch to the fallback first. */
  removeFontPack: (id: FontPackId) => Promise<void>;
  setMarkdownTheme: (id: string) => void;
  /** Set the preview zoom, snapped to the ladder. */
  setPreviewZoom: (zoom: number) => void;
  /** Step one rung in (+1) or out (-1); no-op at the ends. */
  stepPreviewZoom: (dir: 1 | -1) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (v: boolean) => void;
  setZenMode: (v: boolean) => void;
  toggleZenMode: () => void;
  setSidebarWidth: (w: number | ((prev: number) => number)) => void;
  setLoreBudgetTokens: (tokens: number) => void;
  setContextUtilization: (ratio: number) => void;
  setAutoCompact: (on: boolean) => void;
  setCompactTriggerTokens: (tokens: number) => void;
  setCompactTriggerRatio: (ratio: number) => void;
  setDraftCount: (n: number) => void;
  setDefaultMaxOutput: (tokens: number) => void;
  setImageMaxLongEdge: (px: number) => void;
  setImageDetail: (detail: "" | ImageDetail) => void;
  addRecentProject: (path: string) => void;
  removeRecentProject: (path: string) => void;
  /**
   * Drop every unpinned entry and **return the list as it was**, so the panel
   * can offer an undo. Deliberately leaves the per-project preferences of the
   * dropped projects alone — an undo five seconds later has to put back a
   * whole project, not a name. `collectUnlistedProjectPrefs` is the other half.
   */
  clearRecentProjects: () => string[];
  /** Put a list returned by `clearRecentProjects` back, verbatim. */
  restoreRecentProjects: (previous: string[]) => void;
  /**
   * Release the preferences keyed to projects that are no longer listed
   * anywhere (`ai:pinnedLore:<path>`, `lore:scope:<path>`, the open-at stamp).
   * Called once the undo window on a clear has closed.
   */
  collectUnlistedProjectPrefs: () => void;
  pinProject: (path: string) => void;
  unpinProject: (path: string) => void;
  setActiveSideTab: (tab: SideTab) => void;

  /**
   * Re-read every preference-backed field and re-apply the ones that paint
   * (theme, fonts, language). Called after a config backup replaces the stored
   * preferences — without it the values are correct in the store and the
   * screen keeps showing what it computed at startup, which reads as "the
   * import didn't work".
   *
   * `changedKeys` narrows *which* of those repaints run — pass the key list
   * `refreshPrefs` returned so a focus that only saw another window touch the
   * recents list does not cross-dissolve the whole UI to the theme it already
   * had. Omitting it means "everything moved", which is exactly true of an
   * import. The store fields are always re-read either way: the window-local
   * ones are pinned in the cache (see `WINDOW_LOCAL_PREF_KEYS`), so re-reading
   * them is a no-op rather than a way to adopt another window's value.
   */
  reloadFromPrefs: (changedKeys?: readonly string[]) => void;

  setMainView: (v: MainView) => void;
  /**
   * Go to one screen — the keyboard's equivalent of clicking an icon-rail
   * button, minus the rail's click-to-collapse toggle: a shortcut that
   * sometimes lands somewhere and sometimes closes the panel is a shortcut
   * nobody trusts. Settings is an overlay over everything else, so every other
   * screen closes it on the way past.
   */
  showScreen: (screen: AppScreen) => void;
  setShowCommandPalette: (v: boolean) => void;
  openCommandPalette: (scope?: SearchScope) => void;
  setShowAiDrawer: (v: boolean, mode?: AiDrawerMode) => void;
  /** Open the assistant header's model picker (see `modelPickerNonce`). */
  openModelPicker: () => void;
  setShowOnboarding: (v: boolean) => void;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  openProjectConfig: (tab?: ProjectConfigTab) => void;
  closeProjectConfig: () => void;
}

function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return mode;
}

const selectedThemes = (s: { themeLight: string; themeDark: string; markdownTheme: string; contentMode?: ContentMode; contentLight?: string; contentDark?: string }): SelectedThemes =>
  ({ light: s.themeLight, dark: s.themeDark, markdown: s.markdownTheme, contentMode: s.contentMode, contentLight: s.contentLight, contentDark: s.contentDark });

/**
 * Writes `data-theme` (the theme the registry resolves for the polarity —
 * the author's file, or the built-in when that file is absent or unusable)
 * and `data-scheme` (the polarity itself) — see lib/theme/scheme for why
 * there are two attributes and why nothing else reads the first one's value.
 */
function applyTheme(mode: ThemeMode, selected: SelectedThemes) {
  const scheme = resolveTheme(mode);
  applyResolvedTheme(scheme, selected[scheme]);
}

/**
 * Apply the theme inside a View Transition so the whole UI cross-dissolves
 * between light/dark instead of snapping (colors come from CSS vars that flip
 * instantly, so a per-property CSS transition can't cover everything — a
 * full-page snapshot crossfade can). Falls back to an instant swap where the
 * API is unavailable (older webviews) or the user prefers reduced motion.
 * Used for user/system-driven changes only; the initial load stays instant.
 */
function applyThemeAnimated(mode: ThemeMode, selected: SelectedThemes) {
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => unknown;
  };
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof doc.startViewTransition === "function" && !reduced) {
    doc.startViewTransition(() => applyTheme(mode, selected));
  } else {
    applyTheme(mode, selected);
  }
}

function applyFontScheme(scheme: FontScheme) {
  document.documentElement.setAttribute("data-font", scheme);
}

/**
 * Every `.md-body` container reads its look off `data-md-theme` — the
 * built-in, or the built-in a theme file extends with the file's own sheet
 * installed after it (lib/theme/install).
 */
function applyMarkdownTheme(id: string) {
  applyResolvedMarkdownTheme(id);
}

let systemThemeListener: (() => void) | null = null;

const initialFontPacks = (): Record<FontPackId, FontPackState> =>
  Object.fromEntries(FONT_PACK_IDS.map((id) => [id, { status: "absent", done: 0, total: 0 }])) as Record<
    FontPackId,
    FontPackState
  >;

/** One download per pack at a time — a second pick or a retry joins the running one. */
const packDownloads = new Map<FontPackId, Promise<void>>();
/** A removal in flight — a download of the same pack waits for it rather than racing it on the same folder. */
const packRemovals = new Map<FontPackId, Promise<void>>();

export const useAppStore = create<AppState>((set, get) => ({
  ...prefBackedState(),
  fontPacks: initialFontPacks(),
  fontFaces: {},
  sidebarCollapsed: false,
  zenMode: false,
  activeSideTab: "files",

  mainView: "editor",
  showCommandPalette: false,
  paletteScopeRequest: null,
  showAiDrawer: false,
  aiOpenBySpace: { editor: false, "lore-wall": false, roleplay: false },
  aiCompanionMode: "collapsed",
  modelPickerNonce: 0,
  showOnboarding: false,
  showSettings: false,
  settingsTab: "general",
  showProjectConfig: false,
  projectConfigTab: "workspace",

  setTheme: (theme) => {
    writePref(THEME_KEY, theme);
    set({ theme });
    applyThemeAnimated(theme, selectedThemes(get()));

    if (systemThemeListener) {
      window.matchMedia("(prefers-color-scheme: dark)").removeEventListener("change", systemThemeListener);
      systemThemeListener = null;
    }
    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      systemThemeListener = () => applyThemeAnimated(get().theme, selectedThemes(get()));
      mq.addEventListener("change", systemThemeListener);
    }
  },

  setThemeFor: (scheme, id) => {
    writePref(scheme === "light" ? THEME_LIGHT_KEY : THEME_DARK_KEY, id);
    set(scheme === "light" ? { themeLight: id } : { themeDark: id });
    // The settings grid only offers ids the registry holds, so this is a
    // rebuild without I/O; a caller naming an unknown id gets its file read.
    const selected = selectedThemes(get());
    void ensureSelectedLoaded(selected).then(() => applyThemeAnimated(get().theme, selected));
  },

  applyCurrentTheme: (animated = true) => {
    const selected = selectedThemes(get());
    if (animated) applyThemeAnimated(get().theme, selected);
    else applyTheme(get().theme, selected);
  },

  setLanguage: (language) => {
    writePref(LANG_KEY, language);
    set({ language });
    i18n.changeLanguage(language);
  },

  setFontScheme: (fontScheme) => {
    writePref(FONT_KEY, fontScheme);
    set({ fontScheme });
    applyFontScheme(fontScheme);
    // Picking the card *is* asking for the download — there is no second step.
    // Until it lands, the stack falls through to 黑's faces on its own. Asked
    // even when the state says "ready": another window may have deleted it,
    // and `downloadFontPack` checks the disk before fetching anything.
    if (isFontPackId(fontScheme)) void get().downloadFontPack(fontScheme);
  },

  initFontPacks: async ({ download = true } = {}) => {
    // Busy = a download or removal in this window owns the pack's state.
    const busy = (id: FontPackId) => packDownloads.has(id) || packRemovals.has(id);
    for (const id of FONT_PACK_IDS) {
      const total = packBytes(await fontPackData(id));
      if (busy(id)) continue;
      if (download) void pruneOtherVersions(id); // once a launch, not on every refresh
      const here = await readInstalled(id);
      const leftover = here ? 0 : await leftoverBytes(id);
      // Judged on the state *now*, not a snapshot from before the awaits: a
      // download that started or ended meanwhile keeps what it wrote.
      set((s) => {
        const cur = s.fontPacks[id];
        if (busy(id) || cur.status === "downloading") return {};
        const next: FontPackState = here
          ? { status: "ready", done: total, total }
          : cur.status === "error"
            ? { ...cur, done: 0, total, leftover: leftover || undefined }
            : { status: "absent", done: 0, total, leftover: leftover || undefined };
        return { fontPacks: { ...s.fontPacks, [id]: next } };
      });
      await syncPackFaces(id);
    }
    const chosen = get().fontScheme;
    if (download && isFontPackId(chosen) && get().fontPacks[chosen].status !== "ready") void get().downloadFontPack(chosen);
  },

  refreshFontPacks: () => {
    if (IS_TAURI) void get().initFontPacks({ download: false }).catch((e) => console.warn("[fontPacks] refresh failed", e));
  },

  downloadFontPack: (id) => {
    const running = packDownloads.get(id);
    if (running) return running;
    const patch = (p: Partial<FontPackState>) =>
      set((s) => ({ fontPacks: { ...s.fontPacks, [id]: { ...s.fontPacks[id], ...p } } }));
    // Feedback at once for a pack that isn't here; a "ready" one is only
    // re-checked, and stays drawn as ready unless the disk says otherwise.
    if (get().fontPacks[id].status !== "ready") patch({ status: "downloading", error: undefined });
    const run = (async () => {
      try {
        await packRemovals.get(id);
        if (!(await readInstalled(id))) {
          patch({ status: "downloading", error: undefined, done: 0 });
          await installFontPack(id, { onProgress: (done, total) => patch({ done, total }) });
        }
        patch({ status: "ready", done: get().fontPacks[id].total, error: undefined, leftover: undefined });
        await syncPackFaces(id);
      } catch (e) {
        patch({ status: "error", error: e instanceof FontPackError ? e.code : "network" });
        // What the failed attempt kept — the card offers to clear it.
        patch({ leftover: (await leftoverBytes(id)) || undefined });
        await syncPackFaces(id);
      } finally {
        packDownloads.delete(id);
      }
    })();
    packDownloads.set(id, run);
    return run;
  },

  removeFontPack: (id) => {
    const already = packRemovals.get(id);
    if (already) return already;
    const patch = (p: Partial<FontPackState>) =>
      set((s) => ({ fontPacks: { ...s.fontPacks, [id]: { ...s.fontPacks[id], ...p } } }));
    const removal = (async () => {
      // The card offers no delete while downloading; a stray call waits it out.
      const running = packDownloads.get(id);
      if (running) await running;
      if (get().fontScheme === id) get().setFontScheme(FONT_PACK_FALLBACK);
      // Absent from the moment the removal starts — synchronously, when no
      // download was running: a pick in the meantime then asks for a
      // download, which waits for the removal to finish first.
      patch({ status: "absent", done: 0, error: undefined, leftover: undefined });
      try {
        await deleteFontPackFiles(id);
      } catch (e) {
        // Whatever is still on disk decides; the marker may or may not have gone.
        console.warn("[fontPacks] remove failed", e);
        if (await readInstalled(id).catch(() => false)) patch({ status: "ready", done: get().fontPacks[id].total });
        else patch({ leftover: (await leftoverBytes(id)) || undefined });
      } finally {
        packRemovals.delete(id);
      }
      await syncPackFaces(id);
    })();
    packRemovals.set(id, removal);
    return removal;
  },

  setContentColors: (contentMode, light, dark) => {
    const contentLight = light ?? get().contentLight;
    const contentDark = dark ?? get().contentDark;
    writePref("app:contentMode", contentMode);
    writePref("app:contentLight", contentLight);
    writePref("app:contentDark", contentDark);
    set({ contentMode, contentLight, contentDark });
    void ensureSelectedLoaded(selectedThemes(get()));
  },
  setMarkdownTheme: (markdownTheme) => {
    writePref(MD_THEME_KEY, markdownTheme);
    set({ markdownTheme });
    applyMarkdownTheme(markdownTheme);
  },

  setPreviewZoom: (zoom) => {
    const snapped = snapPreviewZoom(clamp(zoom, PREVIEW_ZOOM_MIN, PREVIEW_ZOOM_MAX));
    writePref(PREVIEW_ZOOM_KEY, String(snapped));
    set({ previewZoom: snapped });
  },

  stepPreviewZoom: (dir) => {
    set((state) => {
      const next = stepPreviewZoom(state.previewZoom, dir);
      if (next === state.previewZoom) return state;
      writePref(PREVIEW_ZOOM_KEY, String(next));
      return { previewZoom: next };
    });
  },

  toggleSidebar: () =>
    set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  setSidebarCollapsed: (v) => set({ sidebarCollapsed: v }),

  setSidebarWidth: (wOrFn) => {
    set((state) => {
      const w = typeof wOrFn === "function" ? wOrFn(state.sidebarWidth) : wOrFn;
      const clamped = clamp(w, SIDEBAR_MIN, SIDEBAR_MAX);
      writePref(SIDEBAR_WIDTH_KEY, String(clamped));
      return { sidebarWidth: clamped };
    });
  },

  setLoreBudgetTokens: (tokens) => {
    const clamped = clamp(Math.round(tokens), LORE_BUDGET_MIN, LORE_BUDGET_MAX);
    writePref(LORE_BUDGET_KEY, String(clamped));
    set({ loreBudgetTokens: clamped });
  },

  setContextUtilization: (ratio) => {
    const clamped = clamp(ratio, CONTEXT_UTILIZATION_MIN, CONTEXT_UTILIZATION_MAX);
    writePref(CONTEXT_UTILIZATION_KEY, String(clamped));
    set({ contextUtilization: clamped });
  },

  setAutoCompact: (on) => {
    writePref(AUTO_COMPACT_KEY, on ? "1" : "0");
    set({ autoCompact: on });
  },

  setCompactTriggerTokens: (tokens) => {
    const clamped = clamp(Math.round(tokens), COMPACT_TRIGGER_TOKENS_MIN, COMPACT_TRIGGER_TOKENS_MAX);
    writePref(COMPACT_TOKENS_KEY, String(clamped));
    set({ compactTriggerTokens: clamped });
  },

  setCompactTriggerRatio: (ratio) => {
    const clamped = clamp(ratio, COMPACT_TRIGGER_RATIO_MIN, COMPACT_TRIGGER_RATIO_MAX);
    writePref(COMPACT_RATIO_KEY, String(clamped));
    set({ compactTriggerRatio: clamped });
  },

  setDraftCount: (n) => {
    const clamped = clamp(Math.round(n), 1, MAX_DRAFTS);
    writePref(DRAFT_COUNT_KEY, String(clamped));
    set({ draftCount: clamped });
  },

  setDefaultMaxOutput: (tokens) => {
    const clamped = clamp(Math.round(tokens) || 0, 0, DEFAULT_MAX_OUTPUT_MAX);
    writePref(DEFAULT_MAX_OUTPUT_KEY, String(clamped));
    set({ defaultMaxOutput: clamped });
  },

  setImageMaxLongEdge: (px) => {
    const n = Math.round(px) || 0;
    const clamped = n > 0 ? clamp(n, IMAGE_LONG_EDGE_MIN, IMAGE_LONG_EDGE_MAX) : 0;
    writePref(IMAGE_LONG_EDGE_KEY, String(clamped));
    set({ imageMaxLongEdge: clamped });
  },

  setImageDetail: (detail) => {
    writePref(IMAGE_DETAIL_KEY, detail);
    set({ imageDetail: detail });
  },

  ...recentActions(set, get),

  reloadFromPrefs: (changedKeys) => {
    const touched = (key: string) => !changedKeys || changedKeys.includes(key);
    const next = prefBackedState();
    set(next);
    if (touched(THEME_KEY) || touched(THEME_LIGHT_KEY) || touched(THEME_DARK_KEY)) {
      // An imported preference may name a file this machine does not have;
      // the registry marks it missing and the built-in applies instead.
      const selected = selectedThemes(next);
      void ensureSelectedLoaded(selected).then(() => applyThemeAnimated(next.theme, selected));
    }
    if (touched(FONT_KEY)) {
      applyFontScheme(next.fontScheme);
      const chosen = next.fontScheme;
      if (!changedKeys) {
        // A config import: the choice may name a pack this machine hasn't
        // downloaded yet, and choosing it is the author's consent.
        if (isFontPackId(chosen)) void get().downloadFontPack(chosen);
      } else {
        // Another window changed it (focus sync). That window is fetching the
        // pack if it needs fetching — here only look at what is on disk, or
        // two processes would download the same pack into the same folder.
        get().refreshFontPacks();
      }
    }
    if (touched(MD_THEME_KEY) || ["app:contentMode", "app:contentLight", "app:contentDark"].some(touched)) {
      const selected = selectedThemes(next);
      void ensureSelectedLoaded(selected).then(() => applyMarkdownTheme(next.markdownTheme));
    }
    if (touched(LANG_KEY) && next.language !== i18n.language) i18n.changeLanguage(next.language);
  },

  setActiveSideTab: (tab) => set({ activeSideTab: tab }),

  setRoleplayEnabled: (on) => {
    persistRoleplayEnabled(on);
    const enabled = isRoleplayEnabled();
    set((s) => ({
      roleplayEnabled: enabled,
      mainView: !enabled && s.mainView === "roleplay" ? "editor" : s.mainView,
    }));
  },

  setMainView: (v) =>
    set((s) => {
      const nextOpen = !!s.aiOpenBySpace[v];
      return {
        mainView: v,
        zenMode: v === "editor" ? s.zenMode : false,
        showAiDrawer: nextOpen,
        aiCompanionMode: nextOpen ? s.aiCompanionPreferredOpenMode : "collapsed",
      };
    }),
  setZenMode: (v) => set({ zenMode: v }),
  toggleZenMode: () => set((s) => ({ zenMode: s.mainView === "editor" ? !s.zenMode : false })),

  showScreen: (screen) => {
    const s = get();
    if (s.showCommandPalette) s.setShowCommandPalette(false);
    if (screen === "settings") {
      s.openSettings();
      return;
    }
    if (s.showSettings) s.closeSettings();
    if (s.showProjectConfig) s.closeProjectConfig();
    if (screen === "knowledge") {
      s.setMainView("lore-wall");
      return;
    }
    if (screen === "roleplay") {
      if (!s.roleplayEnabled) return;
      s.setMainView("roleplay");
      return;
    }
    s.setMainView("editor");
  },
  // A scoped request is one-shot. Every ordinary open/close path clears it so
  // a past Cmd+P cannot override the palette's remembered tab on a later Cmd+K.
  setShowCommandPalette: (v) => set({ showCommandPalette: v, paletteScopeRequest: null }),
  openCommandPalette: (scope) =>
    set((s) => ({
      showCommandPalette: true,
      paletteScopeRequest: scope ? { scope, seq: (s.paletteScopeRequest?.seq ?? 0) + 1 } : null,
    })),
  // Omitting `mode` means "just open it" — the drawer comes back on whichever
  // tab was last used. Only the mode-specific entry points (Ctrl+J/Ctrl+L, the
  // command palette, the inline bubble) name a tab, and naming one remembers it.
  setShowAiDrawer: (v, mode) => {
    set((s) => {
      if (mode && mode !== s.aiDrawerMode) writePref(AI_DRAWER_MODE_KEY, mode);
      const aiCompanionMode: AiCompanionMode = v
        ? (s.aiCompanionMode === "collapsed" ? s.aiCompanionPreferredOpenMode : s.aiCompanionMode)
        : "collapsed";
      return {
        showAiDrawer: v,
        ...(v ? { zenMode: false } : {}),
        aiOpenBySpace: { ...s.aiOpenBySpace, [s.mainView]: v },
        aiDrawerMode: mode ?? s.aiDrawerMode,
        aiCompanionMode,
      };
    });
  },
  setAiCompanionMode: (mode) => {
    if (mode === "collapsed") {
      get().setShowAiDrawer(false);
      return;
    }
    writePref(AI_COMPANION_MODE_KEY, mode);
    set((s) => ({
      showAiDrawer: true,
      zenMode: false,
      aiOpenBySpace: { ...s.aiOpenBySpace, [s.mainView]: true },
      aiCompanionMode: mode,
      aiCompanionPreferredOpenMode: mode,
    }));
  },
  setAiCompanionWidth: (wOrFn) => {
    set((state) => {
      const w = typeof wOrFn === "function" ? wOrFn(state.aiCompanionWidth) : wOrFn;
      const clamped = clampAiCompanionWidth(w);
      writePref(AI_COMPANION_WIDTH_KEY, String(clamped));
      return { aiCompanionWidth: clamped };
    });
  },
  openModelPicker: () => set((s) => ({ modelPickerNonce: s.modelPickerNonce + 1 })),
  setShowOnboarding: (v) => set({ showOnboarding: v }),
  openSettings: (tab) => set({ showSettings: true, settingsTab: tab ?? "general", showProjectConfig: false }),
  closeSettings: () => set({ showSettings: false }),
  openProjectConfig: (tab) => set({ showProjectConfig: true, projectConfigTab: tab ?? "workspace", showSettings: false }),
  closeProjectConfig: () => set({ showProjectConfig: false }),
}));

// Initialize theme + font scheme + markdown theme on load using persisted
// values. Read off the store rather than the preferences again: the store is
// what the UI will render, so painting from anything else invites the two to
// disagree.
{
  const s = useAppStore.getState();
  // The selected theme files were read in main.tsx's boot(), before this
  // module was imported, so the first frame is already the author's theme.
  applyTheme(s.theme, selectedThemes(s));
  applyFontScheme(s.fontScheme);
  void ensureSelectedLoaded(selectedThemes(s));
  applyMarkdownTheme(s.markdownTheme);
  // Off disk; outside Tauri there is no disk to read. The chosen pack's faces
  // are already in (main.tsx's boot() preloads them before the first paint);
  // this fills in the rest of the state and fetches a chosen pack that's missing.
  if (IS_TAURI) void s.initFontPacks().catch((e) => console.warn("[fontPacks] init failed", e));
}

/**
 * Bring one pack's injected faces in line with its status: read them if it's
 * ready, drop them otherwise. Per pack, so one unreadable `faces.css` can't
 * take the other pack's faces down with it; and the status is looked at again
 * after the read, so a removal that finished meanwhile wins over stale rules.
 */
async function syncPackFaces(id: FontPackId): Promise<void> {
  const ready = () => useAppStore.getState().fontPacks[id].status === "ready";
  let css = "";
  if (ready()) {
    try {
      css = await packFacesCss([id]);
    } catch (e) {
      console.warn(`[fontPacks] ${id} faces unreadable`, e);
    }
  }
  if (!ready()) css = "";
  applyFontFaces(id, css);
  useAppStore.setState((st) => ({ fontFaces: { ...st.fontFaces, [id]: css } }));
}
