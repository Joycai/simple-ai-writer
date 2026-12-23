import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/fonts";
import { hydratePrefs, readPref } from "./lib/prefs";
import { hydrateDistribution } from "./lib/distribution";
import { IS_MAC, IS_TAURI, IS_WINDOWS } from "./lib/platform";
import { applyFontFaces, preloadSelectedThemes } from "./lib/theme/install";
import { isFontPackId, packFacesCss, readInstalled } from "./lib/theme/fontPacks";
import { installMarkdownThemeStyles } from "./lib/theme/markdownThemes";
import { reloadUserModelPacks } from "./lib/ai/modelCatalog";

// Markdown typography themes are generated (the same generator feeds exported
// HTML), so they arrive as one injected stylesheet rather than a .css import.
installMarkdownThemeStyles();

// Desktop app: suppress the webview's browser context menu everywhere except
// editable surfaces (inputs, textareas, CodeMirror's contenteditable), where
// the native copy/paste menu is still useful. Components that want their own
// menu (e.g. FileTree) handle onContextMenu themselves.
window.addEventListener("contextmenu", (e) => {
  const el = e.target instanceof Element ? e.target : null;
  if (el?.closest("input, textarea, [contenteditable='true'], [contenteditable='']")) return;
  e.preventDefault();
});

/**
 * Preferences have to be in memory before anything reads one, and the two
 * biggest readers do it as they initialize: i18n takes its language at module
 * init, and `appStore` computes theme, fonts and panel widths at module scope.
 * Both are synchronous and the store behind them is not (see lib/prefs), so
 * everything downstream of a preference is imported *after* hydration rather
 * than alongside it. `index.html`'s splash covers the gap.
 *
 * An async function rather than top-level await: the entry module then stays
 * an ordinary one, which keeps this independent of what the packaged webview
 * makes of an async entry chunk. `hydratePrefs` resolves even when it fails —
 * the app falls back to the previous storage rather than refusing to start —
 * but it is guarded anyway, because nothing here is worth a blank window.
 */
async function boot() {
  await hydrateDistribution();
  try {
    await hydratePrefs();
  } catch (e) {
    console.warn("[boot] preferences unavailable; continuing with defaults:", e);
  }

  // The author's theme files, if the preferences name any: read and installed
  // inside the same await, so `appStore`'s first paint is the right theme
  // rather than the built-in for a frame. Only the selected files are read
  // here (an appearance theme per polarity, the typography theme); the
  // folders are scanned when Settings opens or a project opens. No I/O at
  // all when every selection is a built-in (the default).
  try {
    await preloadSelectedThemes({
      light: readPref("app:themeLight")?.trim() || "paper",
      dark: readPref("app:themeDark")?.trim() || "night",
      markdown: readPref("app:markdownTheme")?.trim() || "manuscript",
      contentLight: readPref("app:contentLight") || "morandi-content-light",
      contentDark: readPref("app:contentDark") || "morandi-content-dark",
    });
  } catch (e) {
    console.warn("[boot] theme files unavailable; using the built-in themes:", e);
  }

  // The chosen font pack's faces, likewise: without them the first frame is
  // drawn in the fallback stack and the whole window re-flows a moment later
  // when `appStore`'s disk read lands. Only the chosen pack, only when it's a
  // pack; the rest of the state (sizes, the other pack) follows after paint.
  try {
    const scheme = readPref("app:fontScheme")?.trim() ?? "";
    if (isFontPackId(scheme) && (await readInstalled(scheme))) applyFontFaces(scheme, await packFacesCss([scheme]));
  } catch (e) {
    console.warn("[boot] font pack unavailable; using the fallback fonts:", e);
  }

  // Load any user-installed or synced model parameter packs from `<appDataDir>/models/`
  // before App mounts so pickers and capability resolution see them on first render.
  try {
    await reloadUserModelPacks();
  } catch (e) {
    console.warn("[boot] user model packs unavailable; using built-in models:", e);
  }

  await import("./i18n");
  const { initializePrivacyConsent } = await import("./lib/privacy/settings");
  initializePrivacyConsent();
  const [{ default: App }, { AppErrorBoundary }] = await Promise.all([
    import("./App"),
    import("./components/common/ErrorBoundary"),
  ]);
  if (IS_TAURI && (IS_MAC || IS_WINDOWS)) {
    const { installAiTaskBadge } = await import("./stores/aiTaskBadge");
    installAiTaskBadge();
  }

  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      {/* Outermost boundary: a render error anywhere below here shows a recovery
          panel instead of unmounting the tree to a blank window. */}
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </React.StrictMode>,
  );
}

void boot();
