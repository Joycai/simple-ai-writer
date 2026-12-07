/**
 * Themed replacement for the native `<select>`: the browser's popup can't be
 * styled, so every dropdown rendered OS furniture in the middle of the
 * manuscript. The trigger reads as an input (inside Settings the `--stg-*`
 * remap reaches it through `--color-bg-surface`, so it matches the fields
 * beside it); the menu portals to `<body>` like ContextMenu — app chrome, and
 * out of reach of the drawers' `overflow-y: auto` clipping.
 *
 * An empty selection is expressed as an option with `value: ""` when it is a
 * real choice (自动 / 不启用), or left out entirely and named via `placeholder`
 * when it is merely the not-yet-chosen state.
 *
 * Surfaces with their own input dialect (the AI panel's inset/mono, the lore
 * modals' paper) re-skin the trigger by passing a class **doubled in its own
 * module** (`.x.x { … }`): 0-2-0 outranks the base `.trigger` deterministically,
 * where a single class would tie and win or lose on bundle order.
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Search } from "lucide-react";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import styles from "./Select.module.css";

export interface SelectOption {
  value: string;
  label: string;
  /** Consecutive options sharing a group get one non-interactive header —
   *  the flat-list spelling of `<optgroup>`. */
  group?: string;
  disabled?: boolean;
}

function stepEnabled(list: SelectOption[], from: number, delta: 1 | -1): number {
  for (let i = from + delta; i >= 0 && i < list.length; i += delta) {
    if (!list[i].disabled) return i;
  }
  return from;
}

function edgeEnabled(list: SelectOption[], fromEnd: boolean): number {
  if (!fromEnd) return list.findIndex((o) => !o.disabled);
  for (let i = list.length - 1; i >= 0; i--) {
    if (!list[i].disabled) return i;
  }
  return -1;
}

const ROW_HEIGHT = 30;
const SEARCH_ROW_HEIGHT = 34;
const MENU_MAX_HEIGHT = 288;
const GAP = 4;
const VIEWPORT_MARGIN = 8;

export function Select({
  value,
  options,
  onChange,
  placeholder,
  disabled,
  ariaLabel,
  className,
  searchable,
  searchPlaceholder,
  noResultsText,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** Shown on the trigger while `value` matches no option. */
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  /** Extends the trigger button (widths, flex behaviour in a row). */
  className?: string;
  /**
   * Pins a filter field to the top of the open menu — for lists long enough
   * that scrolling is worse than typing (a provider's fetched model list).
   * Matching is a substring test over label *and* value, so an id fragment
   * finds its option even when the label renames it.
   */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Rendered when the filter matches nothing. Falls back to an em dash. */
  noResultsText?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const [openUp, setOpenUp] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const composition = useRef<CompositionState>({ composing: false, endedAt: -Infinity });

  const selected = options.find((o) => o.value === value);

  // `active` indexes into this list, not `options` — arrows and Enter must
  // walk what is on screen.
  const q = query.trim().toLowerCase();
  const shown = searchable && q
    ? options.filter((o) => `${o.label} ${o.value}`.toLowerCase().includes(q))
    : options;

  const openMenu = () => {
    const rect = triggerRef.current!.getBoundingClientRect();
    const wanted = Math.min(
      options.length * ROW_HEIGHT + 10 + (searchable ? SEARCH_ROW_HEIGHT : 0),
      MENU_MAX_HEIGHT,
    );
    const below = window.innerHeight - rect.bottom - GAP - VIEWPORT_MARGIN;
    const above = rect.top - GAP - VIEWPORT_MARGIN;
    // Open upward only when the space below can't fit the list and above can
    // do better — a menu that fits stays below regardless of position.
    const up = below < wanted && above > below;
    setOpenUp(up);
    setMenuStyle({
      left: rect.left,
      // At least the trigger's width, wider when an option needs it — a
      // trigger sized to its current value (「未绑定」) must not squeeze
      // every other option to an ellipsis. Capped at the viewport's edge.
      minWidth: rect.width,
      maxWidth: Math.max(window.innerWidth - rect.left - VIEWPORT_MARGIN, rect.width),
      maxHeight: Math.max(Math.min(wanted, up ? above : below), ROW_HEIGHT * 3),
      ...(up ? { bottom: window.innerHeight - rect.top + GAP } : { top: rect.bottom + GAP }),
    });
    composition.current = { composing: false, endedAt: -Infinity };
    setQuery("");
    const currentIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setActive(currentIdx >= 0 ? currentIdx : edgeEnabled(options, false));
    setOpen(true);
  };

  const pick = (v: string) => {
    const opt = shown.find((o) => o.value === v) ?? options.find((o) => o.value === v);
    if (opt?.disabled) return;
    setOpen(false);
    // Picking unmounts the focused filter input or option button.
    triggerRef.current?.focus();
    if (v !== value) onChange(v);
  };

  // The filter field lives in a portal, unreachable by Tab from the trigger —
  // focus it on open so typing filters immediately.
  useEffect(() => {
    if (open && searchable) searchRef.current?.focus();
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    const inside = (t: EventTarget | null) =>
      (t instanceof Node) &&
      (triggerRef.current?.contains(t) || menuRef.current?.contains(t) || false);
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target)) setOpen(false);
    };
    // Escape closes the menu only — captured so it wins over the settings
    // page's own Escape routing, which would peel the drawer instead.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || imeOwnsKey(e, composition.current, performance.now())) return;
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    // The menu is position: fixed, so scrolling the surface underneath would
    // leave it floating over nothing — close it, as native popups do. Scrolls
    // inside the menu itself are its own scrollbar and don't count.
    const onScroll = (e: Event) => {
      if (!inside(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);

  // Keep the keyboard cursor visible while arrowing through a scrolled menu.
  // By id, not child index — group headers sit between the option buttons.
  useEffect(() => {
    if (!open) return;
    document.getElementById(`${menuId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, menuId]);

  const onKeyDown = (e: KeyboardEvent, fromSearch = false) => {
    if (fromSearch && imeOwnsKey(e.nativeEvent, composition.current, performance.now())) return;
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((i) => (i < 0 ? edgeEnabled(shown, false) : stepEnabled(shown, i, 1)));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActive((i) => (i < 0 ? edgeEnabled(shown, true) : stepEnabled(shown, i, -1)));
        break;
      case "Home":
      case "End":
        // In the filter field these move the text caret — that wins.
        if (fromSearch) break;
        e.preventDefault();
        setActive(edgeEnabled(shown, e.key === "End"));
        break;
      case " ":
        // Space types a space in the filter field; it only picks from the trigger.
        if (!fromSearch) {
          e.preventDefault();
          if (shown[active] && !shown[active].disabled) pick(shown[active].value);
        }
        break;
      case "Enter":
        // preventDefault also swallows the button's native click, which would
        // otherwise re-toggle the menu right after pick() closed it.
        e.preventDefault();
        if (shown[active] && !shown[active].disabled) pick(shown[active].value);
        break;
      case "Tab":
        setOpen(false);
        break;
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${open ? styles.triggerOpen : ""} ${className ?? ""}`}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={onKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        aria-controls={open ? menuId : undefined}
        aria-activedescendant={open && shown[active] ? `${menuId}-${active}` : undefined}
      >
        <span className={`${styles.value} ${selected ? "" : styles.placeholder}`}>
          {selected ? selected.label : placeholder ?? ""}
        </span>
        <ChevronDown size={13} className={styles.caret} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="listbox"
            className={`${styles.menu} ${openUp ? styles.menuUp : ""}`}
            style={menuStyle}
          >
            {searchable && (
              <div className={styles.searchRow}>
                <Search size={12} className={styles.searchIcon} />
                <input
                  ref={searchRef}
                  className={styles.searchInput}
                  value={query}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    const nextQ = nextVal.trim().toLowerCase();
                    const nextShown = nextQ
                      ? options.filter((o) => `${o.label} ${o.value}`.toLowerCase().includes(nextQ))
                      : options;
                    setQuery(nextVal);
                    setActive(edgeEnabled(nextShown, false));
                  }}
                  onCompositionStart={() => { composition.current.composing = true; }}
                  onCompositionEnd={() => { composition.current = { composing: false, endedAt: performance.now() }; }}
                  onKeyDown={(e) => onKeyDown(e, true)}
                />
              </div>
            )}
            {searchable && shown.length === 0 && (
              <div className={styles.noResults}>{noResultsText ?? "—"}</div>
            )}
            {shown.map((o, i) => (
              <div key={`${o.value}-${i}`} className={styles.optionWrap}>
                {o.group && o.group !== shown[i - 1]?.group && (
                  <div className={styles.group}>{o.group}</div>
                )}
                <button
                  id={`${menuId}-${i}`}
                  type="button"
                  role="option"
                  disabled={o.disabled}
                  aria-disabled={o.disabled || undefined}
                  aria-selected={o.value === value}
                  className={`${styles.option} ${i === active && !o.disabled ? styles.optionActive : ""} ${
                    o.value === value ? styles.optionSelected : ""
                  } ${o.disabled ? styles.optionDisabled : ""}`}
                  onMouseEnter={() => { if (!o.disabled) setActive(i); }}
                  onClick={() => { if (!o.disabled) pick(o.value); }}
                >
                  <span className={styles.optionLabel}>{o.label}</span>
                </button>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
