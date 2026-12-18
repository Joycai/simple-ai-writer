/**
 * A small yes/no dialog, for the destructive actions that used to reach for
 * `window.confirm()`.
 *
 * The native dialog is the one surface in the app the design system cannot
 * touch — it renders in the OS chrome, ignores the theme, and on macOS drops a
 * sheet over the whole window. This gives the same guard rail in the app's own
 * vocabulary.
 *
 * Built on `ModalShell`, so it inherits the portal, the mousedown-origin
 * backdrop guard, the modal stack (only the topmost dialog answers Escape) and
 * the IME guard. Anything the shell already solves is not re-solved here.
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ModalShell, useModalClose } from "./ModalShell";
import { Button } from "./Button";
import styles from "./ConfirmDialog.module.css";

interface Props {
  title: string;
  /** The consequence, spelled out. Wraps freely — don't pre-truncate it. */
  message: string;
  /** Verb for the action being confirmed ("删除"), not a bare "确定". */
  confirmLabel: string;
  cancelLabel?: string;
  /** Paints the confirm button as destructive. */
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  onConfirm,
  onClose,
}: Props) {
  return (
    <ModalShell overlayClassName={styles.overlay} onClose={onClose}>
      <ConfirmDialogPanel
        title={title}
        message={message}
        confirmLabel={confirmLabel}
        cancelLabel={cancelLabel}
        danger={danger}
        onConfirm={onConfirm}
        onClose={onClose}
      />
    </ModalShell>
  );
}

/**
 * Split out from `ConfirmDialog` so `useModalClose()` resolves correctly: the
 * `ModalCloseContext.Provider` lives *inside* `ModalShell`, i.e. below it in
 * the tree, so a hook call made directly in `ConfirmDialog`'s own body (the
 * component that renders `<ModalShell>`) would look for a provider among its
 * own ancestors and always miss it. Rendered as `ModalShell`'s child, this
 * component sits under the provider and picks up `beginClose` correctly.
 */
function ConfirmDialogPanel({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger,
  onConfirm,
  onClose,
}: Omit<Props, "danger"> & { danger: boolean }) {
  const { t } = useTranslation();
  const requestClose = useModalClose() ?? onClose;

  // Focus the safe option, not the destructive one: Enter should never be the
  // key that deletes something the author only glanced at.
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmedRef = useRef(false);
  const [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  return (
    <div className={styles.panel} role="alertdialog" aria-modal="true" aria-label={title}>
      <div className={styles.title}>{title}</div>
      <div className={styles.message}>{message}</div>
      <div className={styles.actions}>
        <Button ref={cancelRef} variant="outline" onClick={requestClose} disabled={confirmed}>
          {cancelLabel ?? t("common.cancel")}
        </Button>
        <Button
          variant={danger ? "danger" : "primary"}
          disabled={confirmed}
          onClick={() => {
            if (confirmedRef.current) return;
            confirmedRef.current = true;
            setConfirmed(true);
            onConfirm();
            requestClose();
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
