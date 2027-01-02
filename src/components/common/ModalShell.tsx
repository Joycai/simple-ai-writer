/**
 * Shared overlay shell for modal dialogs.
 *
 * Solves two ways an editing modal used to close by accident and lose work:
 *   1. A plain backdrop click. When `isDirty` is set, closing is gated behind a
 *      confirm() so in-progress edits aren't dropped on a stray click.
 *   2. A text-selection drag that starts inside the panel and is released on the
 *      backdrop. The old `onClick={onClose}` fired on that mouseup; here we only
 *      treat it as a backdrop dismissal when BOTH the press and the release land
 *      on the overlay itself (mousedown-origin guard).
 *
 * The overlay element keeps its per-modal class (blur/centering/z-index live in
 * each modal's CSS), so migrating a modal is just: drop the hand-rolled
 * `<div className={styles.overlay}>` + createPortal and wrap the panel here.
 */

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import { ModalErrorBoundary } from "./ErrorBoundary";

/**
 * Stack of mounted modals (topmost last). A global Escape listener would
 * otherwise fire on every open ModalShell at once — with nested modals that
 * closes the wrong one. Only the top of the stack reacts to Escape.
 */
const modalStack: object[] = [];

/** App-level shortcuts yield to the mounted modal stack. */
export function hasOpenModal(): boolean {
  return modalStack.length > 0;
}

/** 子组件用它关闭模态即可获得退出动画；直接调 onClose 则立即关闭（旧行为）。 */
const ModalCloseContext = createContext<(() => void) | null>(null);
export function useModalClose(): (() => void) | null {
  return useContext(ModalCloseContext);
}
const EXIT_MS = 160;

interface ModalShellProps {
  /** The modal's own overlay class — carries backdrop blur, centering, z-index. */
  overlayClassName: string;
  onClose: () => void;
  /** Accepted dismissal, before the exit animation and eventual unmount. */
  onClosing?: () => void;
  /** Panel (and any portaled siblings such as an @-picker). */
  children: ReactNode;
  /** When true, backdrop-click / Escape asks for confirmation before closing. */
  isDirty?: boolean;
  /** Overrides the default "discard unsaved changes?" confirm message. */
  confirmMessage?: string;
  /** Set false to ignore backdrop clicks entirely (e.g. while a task runs). Default true. */
  closeOnBackdrop?: boolean;
  /** Close on the Escape key (also gated by `isDirty`). Default true. */
  closeOnEscape?: boolean;
  /** Handle Escape after the shell's IME and modal-stack checks. */
  onEscape?: () => void;
  /** Label a self-contained dialog and keep focus within the overlay. */
  focusScopeLabel?: string;
  /**
   * Receives the shell's animated close. `useModalClose` only resolves in
   * components rendered *inside* the shell; the component that renders
   * `<ModalShell>` itself hands in a ref instead and calls
   * `closeRef.current?.()` from its own handlers — same semantics as calling
   * `onClose` there today (no isDirty confirm), plus the exit animation.
   */
  closeRef?: MutableRefObject<(() => void) | null>;
}

export function ModalShell({
  overlayClassName,
  onClose,
  onClosing,
  children,
  isDirty = false,
  confirmMessage,
  closeOnBackdrop = true,
  closeOnEscape = true,
  onEscape,
  focusScopeLabel,
  closeRef,
}: ModalShellProps) {
  const { t } = useTranslation();

  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const beginClose = () => {
    if (closing || closingRef.current || closeTimerRef.current !== null) return;
    closingRef.current = true;
    onClosing?.();
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, EXIT_MS);
  };
  // Latest-value ref, same pattern as requestCloseRef below.
  if (closeRef) closeRef.current = beginClose;

  // Register in the modal stack for the lifetime of this instance so nested
  // modals can tell who is on top (see modalStack). Every instance registers —
  // even a non-Escape-closable one still blocks Escape from the modal beneath.
  const idRef = useRef<object>({});
  const overlayRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = idRef.current;
    modalStack.push(id);
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      const i = modalStack.lastIndexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, []);

  const scopeFocus = focusScopeLabel !== undefined;
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!scopeFocus || !overlay) return;
    const previous = document.activeElement;
    const topmost = () => modalStack[modalStack.length - 1] === idRef.current;
    const focusStops = () => [...overlay.querySelectorAll<HTMLElement>(
      "button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex='0']",
    )].filter(element => element.tabIndex >= 0 && element.getClientRects().length);
    const focusFirst = () => (focusStops()[0] ?? overlay).focus();
    focusFirst();
    const onFocus = (event: FocusEvent) => {
      const inPortaledPopup = event.target instanceof Element
        && Boolean(event.target.closest('[role="listbox"], [role="menu"]'));
      if (topmost() && event.target instanceof Node && !overlay.contains(event.target) && !inPortaledPopup) {
        focusFirst();
      }
    };
    const onTab = (event: KeyboardEvent) => {
      if (!topmost() || event.key !== "Tab" || event.defaultPrevented) return;
      const stops = focusStops();
      const current = document.activeElement;
      if (current instanceof Element && !overlay.contains(current) && current.closest('[role="listbox"], [role="menu"]')) return;
      const first = stops[0] ?? overlay;
      const last = stops[stops.length - 1] ?? overlay;
      if (!overlay.contains(current) || current === overlay || current === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onTab);
    return () => {
      window.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onTab);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [scopeFocus]);

  // Read the latest props inside stable event handlers without re-subscribing.
  const requestCloseRef = useRef<() => void>(() => {});
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  requestCloseRef.current = () => {
    if (closing || closingRef.current || closeTimerRef.current !== null) return;
    if (isDirty) {
      const msg = confirmMessage ?? t("common.unsavedConfirm", {
        defaultValue: "有尚未保存的更改，关闭后将丢失。确定关闭吗？",
      });
      if (!window.confirm(msg)) return;
    }
    beginClose();
  };

  // Did the current mouse gesture start on the backdrop itself?
  const pressedBackdrop = useRef(false);

  const onMouseDown = (e: React.MouseEvent) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onMouseUp = (e: React.MouseEvent) => {
    const releasedOnBackdrop = e.target === e.currentTarget;
    const wasBackdropGesture = pressedBackdrop.current && releasedOnBackdrop;
    pressedBackdrop.current = false;
    if (wasBackdropGesture && closeOnBackdrop) requestCloseRef.current();
  };

  // A CJK IME owns Escape while its candidate window is up — there it means
  // "drop the candidates", not "close the dialog". Without this, pressing it
  // half-way through a pinyin word closed the modal and took the draft with
  // it. Tracked at the window level (rather than per input, as `useImeGuard`
  // does) because this listener is global and any field beneath it may be
  // composing.
  const composition = useRef<CompositionState>({ composing: false, endedAt: -Infinity });
  useEffect(() => {
    const start = () => { composition.current.composing = true; };
    const end = () => {
      composition.current.composing = false;
      composition.current.endedAt = performance.now();
    };
    window.addEventListener("compositionstart", start, true);
    window.addEventListener("compositionend", end, true);
    return () => {
      window.removeEventListener("compositionstart", start, true);
      window.removeEventListener("compositionend", end, true);
    };
  }, []);

  useEffect(() => {
    if (!closeOnEscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (imeOwnsKey(e, composition.current, performance.now())) return;
      // Only the topmost modal reacts, so a nested modal doesn't also close its parent.
      if (modalStack[modalStack.length - 1] !== idRef.current) return;
      if (closingRef.current || closeTimerRef.current !== null) return;
      (escapeRef.current ?? requestCloseRef.current)();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeOnEscape]);

  // Every modal that routes through this shell gets the narrow boundary for
  // free: a crash inside the panel leaves the overlay (and the whole app behind
  // it) intact, and the recovery card's only action is this modal's `onClose`.
  return createPortal(
    <div
      ref={overlayRef}
      className={`${overlayClassName} ${closing ? "modal-closing" : ""}`}
      role={scopeFocus ? "dialog" : undefined}
      aria-modal={scopeFocus ? true : undefined}
      aria-label={focusScopeLabel}
      tabIndex={scopeFocus ? -1 : undefined}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    >
      <ModalCloseContext.Provider value={beginClose}>
        <ModalErrorBoundary onClose={onClose}>{children}</ModalErrorBoundary>
      </ModalCloseContext.Provider>
    </div>,
    document.body,
  );
}
