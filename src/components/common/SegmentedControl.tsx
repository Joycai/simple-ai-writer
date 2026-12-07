import { useRef, type KeyboardEvent, type ReactNode } from "react";
import styles from "./SegmentedControl.module.css";

type SegSize = "sm" | "md";

const SIZE_CLASS: Record<SegSize, string> = {
  sm: styles.sm,
  md: styles.md,
};

interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

/** Mutually exclusive segmented radio group with keyboard arrow navigation. */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  size = "md",
  className,
}: {
  value: T;
  options: SegmentOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  size?: SegSize;
  className?: string;
}) {
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const step = (from: number, delta: 1 | -1) => {
    const n = options.length;
    for (let offset = 1; offset <= n; offset++) {
      const idx = (from + delta * offset + n) % n;
      if (!options[idx].disabled) return idx;
    }
    return from;
  };

  const edge = (fromEnd: boolean) => {
    if (!fromEnd) return options.findIndex((o) => !o.disabled);
    for (let i = options.length - 1; i >= 0; i--) {
      if (!options[i].disabled) return i;
    }
    return -1;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = step(idx, 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = step(idx, -1);
    else if (e.key === "Home") next = edge(false);
    else if (e.key === "End") next = edge(true);
    if (next < 0 || next === idx) return;
    e.preventDefault();
    onChange(options[next].value);
    btnRefs.current[next]?.focus();
  };

  const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
  const focusIdx = activeIdx >= 0 ? activeIdx : options.findIndex((o) => !o.disabled);

  return (
    <div
      className={`${styles.seg} ${SIZE_CLASS[size]} ${className ?? ""}`}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((o, i) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => { btnRefs.current[i] = el; }}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={o.disabled}
            tabIndex={i === focusIdx ? 0 : -1}
            className={`${styles.btn} ${active ? styles.active : ""}`}
            onClick={() => { if (!o.disabled) onChange(o.value); }}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
