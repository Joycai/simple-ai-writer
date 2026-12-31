import { startUsageDelivery } from "./lib/ai/usageOutbox";
import { lazy, Suspense, useEffect, useRef } from "react";
import { AnimatePresence, MotionConfig } from "motion/react";
import { useTranslation } from "react-i18next";
import { Minimize2 } from "lucide-react";
import "./styles/global.css";
import styles from "./App.module.css";
import { TitleBar } from "./components/layout/TitleBar";
import { ToastViewport } from "./components/common/Toast";
import { WebviewCapsNotice } from "./components/common/WebviewCapsNotice";
import { ProjectLauncher } from "./components/layout/ProjectLauncher";
import { Sidebar } from "./components/layout/Sidebar";
import { EditorArea } from "./components/layout/EditorArea";
import { ResizeHandle } from "./components/layout/ResizeHandle";
import { AiDrawer } from "./components/ai/AiDrawer";
import { ChatSwitchGuard } from "./components/ai/ChatSwitchGuard";
import { InlineAiBubble } from "./components/ai/InlineAiBubble";
import { LoreWall } from "./components/lore/LoreWall";
import { RoleplayPanel } from "./components/roleplay/RoleplayPanel";
import { CommandPalette } from "./components/command/CommandPalette";
import { SyncPreviewModal } from "./components/sync/SyncPreviewModal";
import { ConfigRestoreModal } from "./components/sync/ConfigRestoreModal";
import { Onboarding } from "./components/onboarding/Onboarding";
import { clampAiCompanionWidth, clampSidebarWidth, useAppStore } from "./stores/appStore";
// Side-effect import: the theme store subscribes to project changes at
// module scope, so a project's `.ai-writer/themes/` joins the registry
// whether or not Settings has ever been opened.
import "./stores/themeStore";
import { useAiStore } from "./stores/aiStore";
import { useLoreStore } from "./stores/loreStore";
import { IS_TAURI } from "./lib/platform";
import { isCliEnabled } from "./lib/cli/flag";
import { shellInfo } from "./lib/cli/shell";
import { useMainView } from "./stores/projectStore";
import { openProject } from "./stores/projectLifecycle";
import { useGlobalShortcuts } from "./useGlobalShortcuts";
import { useWindowCloseFlush } from "./useWindowCloseFlush";
import { useExternalFileRefresh } from "./useExternalFileRefresh";
import { useLoreSyncInvalidation } from "./useLoreSyncInvalidation";
import { usePrefsFocusSync } from "./usePrefsFocusSync";
import { useWindowTitle } from "./useWindowTitle";
import { launchProjectPath } from "./lib/instance";
import { installCitationNavigation } from "./lib/lore/citations";
import { installExternalLinkNavigation } from "./lib/externalLinks";
import { useProjectStore } from "./stores/projectStore";
import { installNavigationHistory } from "./stores/navStore";
import { fillLayer } from "./lib/motion";
import { hasDraggedFiles } from "./lib/agent/dropFiles";

// Settings is a full-window page that most sessions never open, and nothing
// else imports it — so it rides in its own chunk instead of the main one.
const SettingsPage = lazy(() =>
  import("./components/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const ProjectConfigModal = lazy(() =>
  import("./components/settings/ProjectConfigModal").then((m) => ({ default: m.ProjectConfigModal })),
);

export default function App() {
  const { t } = useTranslation();
  useEffect(() => installExternalLinkNavigation({
    projectPath: () => useProjectStore.getState().projectPath,
    openFile: (path) => {
      useAppStore.getState().setMainView("editor");
      useProjectStore.getState().setActiveFilePath(path);
    },
  }), []);
  // Prevent WebView2 / WKWebView from navigating to `file://` if the author
  // drops an OS file outside a composer or FileTree target.
  useEffect(() => {
    const onWindowDragOver = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer) || e.defaultPrevented) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
    };
    const onWindowDrop = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer) || e.defaultPrevented) return;
      e.preventDefault();
    };
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("drop", onWindowDrop);
    return () => {
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("drop", onWindowDrop);
    };
  }, []);
  const {
    sidebarWidth, setSidebarWidth,
    sidebarCollapsed, zenMode, setZenMode,
    aiCompanionMode, aiCompanionWidth, setAiCompanionWidth, showAiDrawer,
    mainView: storedView, setMainView,
    showSettings, settingsTab, closeSettings,
    showProjectConfig, projectConfigTab, closeProjectConfig,
  } = useAppStore();

  // Sidebar drag: the width is consumed only as a CSS variable, so the drag
  // writes that variable directly and commits to the store (one set + one
  // preference write) on release. Routing every mousemove through the store
  // re-rendered the whole app tree ~120×/s and queued a SQLite write each time.
  const layoutRef = useRef<HTMLDivElement>(null);
  const dragWidth = useRef<number | null>(null);
  const dragBounds = useRef<{ width: number; max: number } | null>(null);
  // And the write itself is coalesced to one per frame: `mousemove` is dispatched
  // at the mouse's sampling rate, not the display's, while every write of
  // `--sidebar-width` invalidates style for the whole layout subtree and forces
  // the editor column (CodeMirror included) to relayout. Only one of those per
  // frame can ever be seen, so the rest are pure waste.
  const rafId = useRef<number | null>(null);
  const flushWidth = () => {
    rafId.current = null;
    if (dragWidth.current === null) return;
    layoutRef.current?.style.setProperty("--sidebar-width", `${dragWidth.current}px`);
  };
  const onResizeStart = () => {
    const layout = layoutRef.current;
    const sidebar = layout?.querySelector<HTMLElement>("[data-sidebar]");
    const room = layout?.querySelector<HTMLElement>("[data-editor-room]");
    if (layout && sidebar && room) {
      const minimum = parseFloat(getComputedStyle(layout).getPropertyValue("--editor-min-pane-width"));
      // Measure once per gesture, before any writes, to retain the rAF-only
      // layout path while dragging. Pressing without movement saves nothing.
      dragBounds.current = { width: sidebar.offsetWidth, max: sidebar.offsetWidth + room.clientWidth - minimum };
    }
    layoutRef.current?.setAttribute("data-resizing", "");
  };
  const onResizeDelta = (d: number) => {
    // Begin at the actual capped width. A press without movement must not
    // replace the saved preference, and dragging past the cap must not build
    // up invisible distance that has to be undone before dragging left.
    const cur = dragWidth.current ?? dragBounds.current?.width ?? useAppStore.getState().sidebarWidth;
    dragWidth.current = clampSidebarWidth(Math.min(cur + d, dragBounds.current?.max ?? 500));
    if (rafId.current === null) rafId.current = requestAnimationFrame(flushWidth);
  };
  const onResizeEnd = () => {
    // 最后一次 move 排的那一帧可能还没跑。不取消就直接走下去的话，它会在释放
    // 之后再写一次已经过时的 --sidebar-width，把宽度弹回上一个采样点。所以这里
    // 先取消、再同步 flush 一次，让释放那一刻的值就是最终值。
    // （注：侧栏折叠**没有**过渡——方案 031 删掉了那条 320ms，理由见
    //  Sidebar.module.css 的 .sidebar 注释。别照着旧注释把它补回来。）
    if (rafId.current !== null) {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
    }
    flushWidth();
    layoutRef.current?.removeAttribute("data-resizing");
    if (dragWidth.current !== null) setSidebarWidth(dragWidth.current);
    dragWidth.current = null;
    dragBounds.current = null;
  };

  // Docked AI companion drag: mirrors sidebar rAF CSS-variable updates.
  const aiDragWidth = useRef<number | null>(null);
  const aiDragBounds = useRef<{ width: number; max: number } | null>(null);
  const aiRafId = useRef<number | null>(null);
  const flushAiWidth = () => {
    aiRafId.current = null;
    if (aiDragWidth.current === null) return;
    layoutRef.current?.style.setProperty("--ai-companion-width", `${aiDragWidth.current}px`);
  };
  const onAiResizeStart = () => {
    const layout = layoutRef.current;
    const companion = layout?.querySelector<HTMLElement>("[data-ai-companion]");
    const room = layout?.querySelector<HTMLElement>("[data-editor-room]");
    if (layout && companion && room) {
      const minimum = parseFloat(getComputedStyle(layout).getPropertyValue("--editor-min-pane-width")) || 320;
      aiDragBounds.current = {
        width: companion.offsetWidth,
        max: companion.offsetWidth + room.clientWidth - minimum,
      };
    }
    layoutRef.current?.setAttribute("data-resizing", "");
  };
  const onAiResizeDelta = (d: number) => {
    const cur = aiDragWidth.current ?? aiDragBounds.current?.width ?? useAppStore.getState().aiCompanionWidth;
    const maxCap = aiDragBounds.current ? Math.max(340, aiDragBounds.current.max) : 640;
    aiDragWidth.current = clampAiCompanionWidth(Math.min(cur - d, maxCap));
    if (aiRafId.current === null) aiRafId.current = requestAnimationFrame(flushAiWidth);
  };
  const onAiResizeEnd = () => {
    if (aiRafId.current !== null) {
      cancelAnimationFrame(aiRafId.current);
      aiRafId.current = null;
    }
    flushAiWidth();
    layoutRef.current?.removeAttribute("data-resizing");
    if (aiDragWidth.current !== null) setAiCompanionWidth(aiDragWidth.current);
    aiDragWidth.current = null;
    aiDragBounds.current = null;
  };
  const { loadConfig } = useAiStore();
  const projectPath = useProjectStore((s) => s.projectPath);
  const projectSession = useProjectStore((s) => s.projectSession);
  // Not `mainView` from the store — see useMainView: a view whose precondition
  // isn't met (no folder open, or roleplay disabled) falls back to the editor.
  const view = useMainView();

  // ...and the store follows that fallback rather than keeping the view it was
  // bounced off. Otherwise a view set while it was gated would still be sitting
  // there when a folder opens, and the author would land somewhere they never
  // asked to go. The rail and ⌘3/⌘4 already refuse; this catches the paths with
  // no button behind them — a citation click, a step Back into a project that
  // has since been closed.
  useEffect(() => {
    if (storedView !== view) setMainView(view);
  }, [storedView, view, setMainView]);

  useEffect(() => {
    if ((!projectPath || view !== "editor") && zenMode) {
      setZenMode(false);
    }
  }, [projectPath, view, zenMode, setZenMode]);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let disposed = false;
    void loadConfig().then(() => { if (IS_TAURI && !disposed) stop = startUsageDelivery(); });
    // The command tool's description names the machine's shell, and tool
    // definitions are built synchronously — so the probe runs once at boot,
    // and only when the Beta is on: an author who never opened it never pays
    // it (lib/cli/shell, docs/feature/agent/shell-command-plan.md §3.3).
    if (IS_TAURI && isCliEnabled()) void shellInfo();
    return () => { disposed = true; stop?.(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Lore-citation clicks navigate from any markdown surface (preview, chat,
  // cards) — one document-level delegate instead of per-component wiring.
  useEffect(
    () =>
      installCitationNavigation({
        index: () => useLoreStore.getState().index,
        open: (entity) => {
          useLoreStore.getState().openDetail(entity.dirPath);
          useAppStore.getState().setMainView("lore-wall");
        },
      }),
    [],
  );

  // Back / forward: records where the author has been (whatever moved them
  // there) and binds the mouse's side buttons. Keys live in useGlobalShortcuts.
  useEffect(() => installNavigationHistory(), []);

  // A workspace named on the command line — how a second instance ("open in
  // new window") lands on its project. Consumed once on the Rust side, so
  // StrictMode's doubled run gets null and opens nothing twice.
  useEffect(() => {
    void (async () => {
      const path = await launchProjectPath();
      if (!path) return;
      try {
        const outcome = await openProject(path);
        // `code <folder>` behaviour: the folder was already open in another
        // window, that window has just been brought forward, and this fresh
        // process was launched *for* that folder — it has nothing to show,
        // so it hands off and leaves rather than lingering as a blank picker.
        if (outcome === "focused-existing") {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          await getCurrentWindow().destroy();
        }
      } catch (e) {
        console.warn("[launch] could not open the workspace from the command line:", e);
      }
    })();
  }, []);

  useGlobalShortcuts();
  useWindowCloseFlush();
  // Files added to the project folder from outside the app appear on return.
  useExternalFileRefresh();
  // Preferences another app instance changed appear on return, the same way.
  usePrefsFocusSync();
  // Local knowledge-base edits coalesce into one silent sync check.
  useLoreSyncInvalidation();
  // …and this window names itself, so the other instances can list it.
  useWindowTitle();

  // Distinguish pointer clicks from keyboard navigation so high-frequency shortcuts
  // (⌘1..⌘3 space switching) snap instantaneously while pointer clicks slide smoothly.
  useEffect(() => {
    const onPointerDown = () => {
      document.documentElement.dataset.pointer = "1";
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.metaKey ||
        e.ctrlKey ||
        ["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape"].includes(e.key)
      ) {
        delete document.documentElement.dataset.pointer;
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  const isZen = zenMode && !!projectPath && view === "editor" && !showSettings;
  const isWideAi = !isZen && showAiDrawer && aiCompanionMode === "wide";

  return (
    <MotionConfig reducedMotion="user">
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        overflow: "hidden",
        background: "var(--color-bg-base)",
      }}
    >
      {!isZen && <TitleBar />}
      {/* Under the TitleBar, above every view: the webview is older than the
          build was made for, so some feature will break when reached. */}
      {!isZen && <WebviewCapsNotice />}

      {/* `position: relative` so the settings page can fill exactly this band —
          everything below the TitleBar, which stays put as the drag region. */}
      <div
        ref={layoutRef}
        style={{
          display: "flex",
          flex: 1,
          position: "relative",
          overflow: "hidden",
          ["--sidebar-width" as any]: `${sidebarWidth}px`,
          ["--ai-companion-width" as any]: `${aiCompanionWidth}px`,
        }}
      >
        {!projectPath ? (
          <div style={{ display: isWideAi ? "none" : "contents" }}>
            <ProjectLauncher />
          </div>
        ) : (
          <div
            style={{
              display: isWideAi ? "none" : "flex",
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
            }}
          >
            {view === "editor" && !isZen && <Sidebar />}
            {!sidebarCollapsed && view === "editor" && !isZen && (
              <ResizeHandle onDelta={onResizeDelta} onStart={onResizeStart} onEnd={onResizeEnd} />
            )}

            <div data-editor-room style={{ flex: 1, position: "relative", minWidth: 0, overflow: "hidden" }}>
              {/* 主视图切换不做转场（方案 044）：⌘1‥⌘3（lib/shortcuts.ts SCREEN_COMBOS）
                  直达，属键盘高频动作。key 保留：换空间仍是整棵重挂。 */}
              <div key={view} style={fillLayer}>
                {view === "editor" && <EditorArea />}
                {view === "lore-wall" && <LoreWall key={projectSession} />}
                {view === "roleplay" && <RoleplayPanel />}
              </div>
            </div>
          </div>
        )}

        {!isZen && showAiDrawer && aiCompanionMode === "docked" && (
          <ResizeHandle onDelta={onAiResizeDelta} onStart={onAiResizeStart} onEnd={onAiResizeEnd} />
        )}
        {!isZen && <AiDrawer />}

        <AnimatePresence>
          {showSettings && (
            <Suspense key="settings" fallback={null}>
              <SettingsPage initialTab={settingsTab} onClose={closeSettings} />
            </Suspense>
          )}
        </AnimatePresence>
      </div>

      {isZen && (
        <button
          type="button"
          className={styles.zenExit}
          onClick={() => setZenMode(false)}
          title={t("editor.exitZenTitle", { defaultValue: "退出专注模式 · Esc" })}
        >
          <Minimize2 size={13} />
          <span>{t("editor.exitZen", { defaultValue: "退出专注" })}</span>
          <kbd className={styles.zenExitKbd}>Esc</kbd>
        </button>
      )}
      <ChatSwitchGuard />
      <InlineAiBubble />
      <CommandPalette />
      {showProjectConfig && (
        <Suspense fallback={null}>
          <ProjectConfigModal initialTab={projectConfigTab} onClose={closeProjectConfig} />
        </Suspense>
      )}
      {/* Outside the settings shell on purpose: a sync survives the settings
          page being closed, and the run must keep its progress and its backup
          location on screen until the author dismisses the result. */}
      <SyncPreviewModal />
      <ConfigRestoreModal />
      <Onboarding />
      <ToastViewport />
    </div>
    </MotionConfig>
  );
}

