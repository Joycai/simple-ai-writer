import styles from "./Spinner.module.css";

type SpinnerSize = "xs" | "sm" | "md" | "lg";
type SpinnerTone = "accent" | "inverted";

const SIZE_CLASS: Record<SpinnerSize, string> = {
  xs: styles.xs,
  sm: styles.sm,
  md: styles.md,
  lg: styles.lg,
};

const TONE_CLASS: Record<SpinnerTone, string> = {
  accent: styles.accent,
  inverted: styles.inverted,
};

/** Accessible circular spinner reusing the global `spin` keyframe. */
export function Spinner({
  size = "sm",
  tone = "accent",
  label,
  className,
}: {
  size?: SpinnerSize;
  tone?: SpinnerTone;
  label?: string;
  className?: string;
}) {
  return (
    <span
      className={`${styles.spinner} ${SIZE_CLASS[size]} ${TONE_CLASS[tone]} ${className ?? ""}`}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
