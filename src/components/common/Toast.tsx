import { CheckCircle2, AlertCircle, Info } from "lucide-react";
import { create } from "zustand";
import styles from "./Toast.module.css";

type ToastTone = "info" | "success" | "error";

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  closing?: boolean;
}

const useToastStore = create<{
  items: ToastItem[];
}>(() => ({
  items: [],
}));

let nextToastId = 1;
const DEFAULT_TOAST_MS = 2400;
const EXIT_MS = 160;

export function showToast(message: string, tone: ToastTone = "info", durationMs = DEFAULT_TOAST_MS): void {
  if (!message) return;
  const id = nextToastId++;
  useToastStore.setState((s) => ({
    items: [...s.items.slice(-2), { id, message, tone }],
  }));
  window.setTimeout(() => {
    let mounted = false;
    useToastStore.setState((s) => {
      if (!s.items.some((item) => item.id === id)) return s;
      mounted = true;
      return {
        items: s.items.map((item) => (item.id === id ? { ...item, closing: true } : item)),
      };
    });
    if (!mounted) return;
    window.setTimeout(() => {
      useToastStore.setState((s) => (
        s.items.some((item) => item.id === id)
          ? { items: s.items.filter((item) => item.id !== id) }
          : s
      ));
    }, EXIT_MS);
  }, durationMs);
}

export function ToastViewport() {
  const items = useToastStore((s) => s.items);
  if (items.length === 0) return null;

  return (
    <div className={styles.viewport} role="status" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} className={`${styles.toast} ${styles[item.tone]} ${item.closing ? styles.toastClosing : ""}`}>
          <span className={styles.icon} aria-hidden="true">
            {item.tone === "success" ? (
              <CheckCircle2 size={14} strokeWidth={1.8} />
            ) : item.tone === "error" ? (
              <AlertCircle size={14} strokeWidth={1.8} />
            ) : (
              <Info size={14} strokeWidth={1.8} />
            )}
          </span>
          <span className={styles.text}>{item.message}</span>
        </div>
      ))}
    </div>
  );
}
