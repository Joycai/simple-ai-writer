import type { ButtonHTMLAttributes, Ref } from "react";
import styles from "./Button.module.css";

type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "neutral" | "danger";
type ButtonSize = "sm" | "md";

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: styles.primary,
  secondary: styles.secondary,
  outline: styles.outline,
  ghost: styles.ghost,
  neutral: styles.neutral,
  danger: styles.danger,
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: styles.sm,
  md: styles.md,
};

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  ref?: Ref<HTMLButtonElement>;
}

/** Shared button primitive following the Manuscript design tokens. */
export function Button({
  variant = "outline",
  size = "md",
  type = "button",
  className,
  ref,
  ...rest
}: Props) {
  return (
    <button
      ref={ref}
      type={type}
      className={`${styles.btn} ${VARIANT_CLASS[variant]} ${SIZE_CLASS[size]} ${className ?? ""}`}
      {...rest}
    />
  );
}
