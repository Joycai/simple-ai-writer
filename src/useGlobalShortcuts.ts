/**
 * The app's one global keydown listener. Dispatches every "dispatch"-scope
 * entry in the shortcuts registry (src/lib/shortcuts.ts) — replaces what used
 * to be three separate window-level listeners (App.tsx, EditorArea.tsx,
 * InlineAiBubble.tsx), each with its own hand-rolled modifier check.
 */
import { useEffect } from "react";
import { hasOpenModal } from "./components/common/ModalShell";
import { imeOwnsKey, type CompositionState } from "./lib/ime";
import {
  CLOSE_DOC_COMBOS,
  comboNeedsIdleCaret,
  inTextEntry,
  matchesCombo,
  NAV_BACK_COMBOS,
  NAV_FORWARD_COMBOS,
  SCREEN_COMBOS,
  type Combo,
} from "./lib/shortcuts";
import { navBack, navForward } from "./stores/navStore";
import { screenNeedsProject, useAppStore } from "./stores/appStore";
import { useEditorStore } from "./stores/editorStore";
import { closeDocument, saveDocument } from "./stores/openDocument";
import { useProjectStore } from "./stores/projectStore";
import { useAiTaskStore, type TaskKind } from "./stores/aiTaskStore";
import { findTask } from "./lib/profile";
import { insideAiSurface, insideSelectableSurface, dropEditorMarker, resolveCommit } from "./lib/editor/aiSelection";

const AI_SHORTCUT_TASKS: Record<string, TaskKind> = { e: "rewrite", l: "polish", m: "summary" };

/** Any of an action's bindings, minus the ones a caret has first claim on. */
function matchesAny(e: KeyboardEvent, combos: Combo[]): boolean {
  return combos.some(
    (c) => matchesCombo(e, c) && !(comboNeedsIdleCaret(c) && inTextEntry(e.target)),
  );
}

export function useGlobalShortcuts() {
  useEffect(() => {
    const composition: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompositionStart = () => { composition.composing = true; };
    const onCompositionEnd = () => {
      composition.composing = false;
      composition.endedAt = performance.now();
    };
    const onKey = (e: KeyboardEvent) => {
      const { showCommandPalette, setShowCommandPalette, showAiDrawer, aiDrawerMode, setShowAiDrawer } =
        useAppStore.getState();

      if (matchesCombo(e, { mod: true, key: "k" })) {
        e.preventDefault();
        setShowCommandPalette(!showCommandPalette);
        return;
      }
      // ⌘P ＝ 打开面板并落到「文档」档（VS Code / IDEA 的「按文件名跳」）；面板已开着时
      // 直接切档。它从不像 ⌘K 那样 toggle：肌肉记忆里 ⌘P 是「去找文件」，不是「关掉」。
      if (matchesCombo(e, { mod: true, key: "p" })) {
        e.preventDefault();
        useAppStore.getState().openCommandPalette("files");
        return;
      }
      if (matchesCombo(e, { mod: true, key: "l" })) {
        e.preventDefault();
        const { zenMode, mainView } = useAppStore.getState();
        const isZen = zenMode && mainView === "editor" && !!useProjectStore.getState().projectPath;
        if (!isZen && showAiDrawer && aiDrawerMode === "chat") setShowAiDrawer(false);
        else setShowAiDrawer(true, "chat");
        return;
      }
      // ⌘J is the panel's own switch, not a tab's: it names no mode, so the
      // drawer comes back on whichever tab the author left it on — the same
      // thing the icon rail's and title bar's buttons already do. Dropping the
      // mode costs no reachability: ⌘L still lands on 对话 from any tab, and
      // the command palette opens 生成 (with the query as the selection) and
      // 一致性检查 by name.
      if (matchesCombo(e, { mod: true, key: "j" })) {
        e.preventDefault();
        const { zenMode, mainView } = useAppStore.getState();
        const isZen = zenMode && mainView === "editor" && !!useProjectStore.getState().projectPath;
        setShowAiDrawer(isZen ? true : !showAiDrawer);
        return;
      }
      if (matchesCombo(e, { key: "Escape" })) {
        if (e.defaultPrevented || hasOpenModal() || imeOwnsKey(e, composition, performance.now())) return;
        const { zenMode, setZenMode, mainView, showSettings } = useAppStore.getState();
        if (showCommandPalette) {
          setShowCommandPalette(false);
          return;
        }
        if (showSettings) return;
        if (zenMode && mainView === "editor" && useProjectStore.getState().projectPath) {
          setZenMode(false);
          return;
        }
        if (showAiDrawer) {
          setShowAiDrawer(false);
        }
        return;
      }
      if (matchesCombo(e, { mod: true, shift: true, key: "f" })) {
        e.preventDefault();
        if (useProjectStore.getState().projectPath && useAppStore.getState().mainView === "editor") {
          useAppStore.getState().toggleZenMode();
        }
        return;
      }
      if (matchesCombo(e, { mod: true, key: "," })) {
        e.preventDefault();
        useAppStore.getState().openSettings();
        return;
      }
      for (const { screen, combo } of SCREEN_COMBOS) {
        if (!matchesCombo(e, combo)) continue;
        e.preventDefault();
        if (screenNeedsProject(screen) && !useProjectStore.getState().projectPath) return;
        if (screen === "roleplay" && !useAppStore.getState().roleplayEnabled) return;
        useAppStore.getState().showScreen(screen);
        return;
      }
      if (matchesCombo(e, { mod: true, key: "\\" })) {
        e.preventDefault();
        const mv = useAppStore.getState().mainView;
        if (useProjectStore.getState().projectPath && (mv === "editor" || mv === "lore-wall")) {
          useAppStore.getState().toggleSidebar();
        }
        return;
      }
      if (matchesCombo(e, { mod: true, key: "s" })) {
        e.preventDefault();
        // Not saveNow() bare: a failed write would be an unhandled rejection
        // and the author's only signal an unchanged amber dot. saveDocument
        // leaves the breadcrumb trace a failed close already uses.
        void saveDocument();
        return;
      }
      // 关闭当前文档——「关闭」三层里的第一层（⌘W 文档 / ⇧⌘W 项目 / ⌥⌘W 窗口，
      // 表在 CLOSE_DOC_COMBOS 上）。三条都在 W 上，靠 matchesCombo 的精确修饰键
      // 匹配分开。落盘在 closeDocument() 里，所以这里不需要先 ⌘S。
      if (matchesAny(e, CLOSE_DOC_COMBOS)) {
        e.preventDefault();
        void closeDocument();
        return;
      }
      if (matchesAny(e, NAV_BACK_COMBOS)) {
        e.preventDefault();
        navBack();
        return;
      }
      if (matchesAny(e, NAV_FORWARD_COMBOS)) {
        e.preventDefault();
        navForward();
        return;
      }

      for (const [letter, task] of Object.entries(AI_SHORTCUT_TASKS)) {
        if (!matchesCombo(e, { mod: true, shift: true, key: letter })) continue;
        // A task this project's profile doesn't offer.
        if (!findTask(task)) return;
        // Match InlineAiBubble: an in-flight task still owns the write panel during setup.
        const { isSettingUp, isRunning } = useAiTaskStore.getState();
        if (isSettingUp || isRunning) return;
        const sel = window.getSelection();
        const text = sel?.toString() ?? "";
        if (
          !text.trim() ||
          insideAiSurface(sel?.anchorNode ?? null) ||
          !insideSelectableSurface(sel?.anchorNode ?? null)
        ) return;
        e.preventDefault();
        const { editorView } = useEditorStore.getState();
        const { text: committed, range } = resolveCommit(text, editorView);
        dropEditorMarker(editorView);
        const { setSelection, setRequestedTask } = useAiTaskStore.getState();
        setSelection(committed, range);
        setRequestedTask(task);
        setShowAiDrawer(true, "generate");
        return;
      }
    };
    window.addEventListener("compositionstart", onCompositionStart, true);
    window.addEventListener("compositionend", onCompositionEnd, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("compositionstart", onCompositionStart, true);
      window.removeEventListener("compositionend", onCompositionEnd, true);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}
