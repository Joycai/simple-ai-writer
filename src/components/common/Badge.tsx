import type { ReactNode } from "react";
import styles from "./Badge.module.css";

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "dashed" | "mono";

const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: styles.neutral,
  accent: styles.accent,
  success: styles.success,
  warning: styles.warning,
  dashed: styles.dashed,
  mono: styles.mono,
};

/** Square-cornered tag / status badge aligned with the Manuscript dialect. */
export function Badge({
  tone = "neutral",
  children,
  className,
  title,
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={`${styles.badge} ${TONE_CLASS[tone]} ${className ?? ""}`} title={title}>
      {children}
    </span>
  );
}
