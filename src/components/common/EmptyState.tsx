import type { ReactNode } from "react";
import styles from "./EmptyState.module.css";

/** Standardized empty / no-matches placeholder across lists and modals. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: {
  icon?: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={`${styles.empty} ${compact ? styles.compact : ""} ${className ?? ""}`}>
      {icon && <div className={styles.icon}>{icon}</div>}
      {title && <strong className={styles.title}>{title}</strong>}
      {description && <p className={styles.desc}>{description}</p>}
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
