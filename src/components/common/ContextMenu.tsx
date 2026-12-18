import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import styles from "./ContextMenu.module.css";

export type ContextMenuEntry =
  | {
      kind: "item";
      icon?: ReactNode;
      label: string;
      /** 标签下的一行 mono 小字——禁用项写「为什么禁用、去哪儿解」（设计稿 03f 屏 1b ④）。 */
      hint?: string;
      shortcut?: string;
      /** 标签右侧的 mono 小标（`Beta`）——这项在实验室里的记号（设计稿 02f 屏 1c）。 */
      badge?: string;
      danger?: boolean;
      disabled?: boolean;
      action: () => void;
    }
  | { kind: "divider" };

/**
 * App-styled right-click menu rendered in a portal (escapes overflow/transform
 * clipping). The overlay swallows the click that dismisses it; Escape and a
 * second right-click also close. Item actions run after the menu closes.
 */
export function ContextMenu({
  x, y, items, onClose,
}: {
  x: number;
  y: number;
  items: ContextMenuEntry[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; flippedY: boolean }>({
    left: x,
    top: y,
    flippedY: false,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "Tab") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const fitsBelow = y + rect.height <= window.innerHeight - pad;
    const flippedY = !fitsBelow && y - rect.height >= pad;
    const top = flippedY
      ? y - rect.height
      : Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
    setPos({ left, top, flippedY });
  }, [x, y, items]);

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const el = menuRef.current;
    if (!el) return;
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(idx + 1) % buttons.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  return createPortal(
    <div
      className={styles.overlay}
      data-context-menu
      onMouseDown={onClose}
      onContextMenu={(e) => { e.preventDefault(); onClose(); }}
    >
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        className={styles.menu}
        style={{
          left: pos.left,
          top: pos.top,
          transformOrigin: pos.flippedY ? "bottom left" : "top left",
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onMenuKeyDown}
      >
        {items.map((it, i) =>
          it.kind === "divider" ? (
            <div key={i} className={styles.divider} role="separator" />
          ) : (
            <button
              key={i}
              type="button"
              role="menuitem"
              className={`${styles.item} ${it.danger ? styles.itemDanger : ""} ${it.hint ? styles.itemWithHint : ""}`}
              disabled={it.disabled}
              onClick={() => { onClose(); it.action(); }}
            >
              {it.icon}
              <span className={styles.label}>
                {it.label}
                {it.badge && <span className={styles.badge}>{it.badge}</span>}
                {it.hint && <span className={styles.hint}>{it.hint}</span>}
              </span>
              {it.shortcut && <span className={styles.shortcut}>{it.shortcut}</span>}
            </button>
          ),
        )}
      </div>
    </div>,
    document.body,
  );
}
