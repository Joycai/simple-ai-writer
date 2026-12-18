import { baseName } from "../../lib/paths";
import styles from "./ProjectCover.module.css";

interface Props {
  path: string;
  size?: "sm" | "md" | "lg";
}

function hashPath(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic theme-token artwork so a project stays recognizable across
 * the launcher, top capsule, and project menu without storing cover assets.
 */
export function ProjectCover({ path, size = "sm" }: Props) {
  const hash = hashPath(path);
  const variant = (hash % 4) as 0 | 1 | 2 | 3;
  const motifClass =
    variant === 0 ? styles.motif1
      : variant === 1 ? styles.motif2
        : variant === 2 ? styles.motif3
          : styles.motif4;
  const title = baseName(path) || path;
  const glyph = title.trim().slice(0, 1);

  return (
    <span
      className={`${styles.cover} ${size === "lg" ? styles.lg : size === "md" ? styles.md : styles.sm} ${motifClass}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 100 130" fill="currentColor" preserveAspectRatio="xMidYMid slice">
        {variant === 0 && (
          <>
            <circle cx="62" cy="40" r="22" fill="var(--color-bg-surface)" opacity="0.88" />
            <path opacity="0.22" d="M0 78l24-15 18 8 24-16 18 6 16-7v46H0Z" />
            <path opacity="0.58" d="M0 90l22-8 19 10 21-6 18-10 20 8v46H0Z" />
          </>
        )}
        {variant === 1 && (
          <>
            <circle cx="66" cy="36" r="18" fill="var(--color-bg-surface)" opacity="0.88" />
            <path opacity="0.25" d="M0 64l30-18 22 24 22-16 26 14v62H0Z" />
            <path opacity="0.65" d="M0 88l26-22 20 18 20-26 34 24v48H0Z" />
          </>
        )}
        {variant === 2 && (
          <>
            <circle cx="48" cy="44" r="20" fill="var(--color-bg-surface)" opacity="0.88" />
            <rect x="18" y="70" width="64" height="6" rx="3" opacity="0.35" />
            <rect x="26" y="84" width="48" height="6" rx="3" opacity="0.55" />
            <rect x="14" y="98" width="72" height="6" rx="3" opacity="0.72" />
          </>
        )}
        {variant === 3 && (
          <>
            <circle cx="56" cy="38" r="19" fill="var(--color-bg-surface)" opacity="0.88" />
            <path opacity="0.22" d="M12 130V68a38 38 0 0 1 76 0v62H12Z" />
            <path opacity="0.52" d="M26 130V78a24 24 0 0 1 48 0v52H26Z" />
          </>
        )}
      </svg>
      {size === "lg" && glyph && <span className={styles.monogram}>{glyph}</span>}
    </span>
  );
}
