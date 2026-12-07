import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  checkDriveFileAccess,
  computeFileSha256,
  isGoogleSlidesError,
  pullPptxFromSlides,
  uploadPptxToSlides,
  upsertSlideBinding,
  type GoogleSlidesErrorCode,
  type SlideBinding,
} from "../../lib/googleSlides";
import { baseName, projectRelative } from "../../lib/paths";
import { getDb } from "../../lib/project";
import { useAppStore } from "../../stores/appStore";
import { useGoogleSlidesStore } from "../../stores/googleSlidesStore";
import { useProjectStore } from "../../stores/projectStore";
import styles from "./FileTree.module.css";

export type GoogleSlidesAskState =
  | { kind: "accountRequired"; path: string }
  | { kind: "firstUpload"; path: string; name: string }
  | { kind: "openFailed"; path: string; editUrl: string }
  | {
      kind: "pull";
      path: string;
      name: string;
      binding: SlideBinding;
      expectedSha256: string;
    }
  | {
      kind: "error";
      path: string;
      code: GoogleSlidesErrorCode;
      message: string;
      binding?: SlideBinding;
      editUrl?: string;
      lastAction: "open" | "upload" | "pull_copy" | "pull_replace";
    };

export function useGoogleSlidesFileWorkflow(opts?: {
  onNotice?: (text: string) => void;
  onError?: (text: string) => void;
}) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const refreshFileTree = useProjectStore((s) => s.refreshFileTree);
  const enabled = useGoogleSlidesStore((s) => s.enabled);
  const account = useGoogleSlidesStore((s) => s.account);
  const bindings = useGoogleSlidesStore((s) => s.bindings);
  const recordBinding = useGoogleSlidesStore((s) => s.recordBinding);
  const removeBinding = useGoogleSlidesStore((s) => s.removeBinding);

  const [ask, setAsk] = useState<GoogleSlidesAskState | null>(null);
  const [busyPath, setBusyPath] = useState<{ path: string; text: string } | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    if (!enabled) {
      setAsk(null);
    }
  }, [enabled]);

  const bindingForPath = useCallback(
    (absPath: string): SlideBinding | null => {
      if (!projectPath) return null;
      const rel = projectRelative(projectPath, absPath);
      return rel ? (bindings[rel] ?? null) : null;
    },
    [bindings, projectPath],
  );

  const handleFailure = useCallback(
    (
      absPath: string,
      binding: SlideBinding | undefined,
      err: unknown,
      lastAction: "open" | "upload" | "pull_copy" | "pull_replace",
    ) => {
      const code: GoogleSlidesErrorCode = isGoogleSlidesError(err) ? err.code : "api_error";
      const message = err instanceof Error ? err.message : String(err);
      const editUrl = (isGoogleSlidesError(err) ? err.editUrl : undefined) ?? binding?.editUrl;
      if (
        code === "export_size_limit"
        || code === "local_file_changed"
        || code === "remote_not_found"
        || code === "permission_denied"
        || code === "auth_expired"
        || code === "upload_uncertain"
      ) {
        setAsk({
          kind: "error",
          path: absPath,
          code,
          message,
          binding,
          editUrl,
          lastAction,
        });
        return;
      }
      optsRef.current?.onError?.(message);
    },
    [],
  );

  const openEditUrlInBrowser = useCallback(async (absPath: string, editUrl: string) => {
    try {
      await openUrl(editUrl);
      setAsk(null);
    } catch {
      setAsk({ kind: "openFailed", path: absPath, editUrl });
    }
  }, []);

  const startEdit = useCallback(
    async (absPath: string) => {
      if (!enabled || !projectPath || busyPath) return;
      if (!account) {
        setAsk({ kind: "accountRequired", path: absPath });
        return;
      }
      const existing = bindingForPath(absPath);
      if (!existing) {
        setAsk({ kind: "firstUpload", path: absPath, name: baseName(absPath) });
        return;
      }
      setBusyPath({ path: absPath, text: t("fileTree.googleSlidesOpening") });
      try {
        const access = await checkDriveFileAccess(existing.driveFileId);
        if (access.editUrl !== existing.editUrl || access.name !== existing.remoteTitle) {
          const updated: SlideBinding = {
            ...existing,
            editUrl: access.editUrl,
            remoteTitle: access.name,
            updatedAt: Date.now(),
          };
          recordBinding(updated);
          void getDb(projectPath)
            .then((db) => upsertSlideBinding(db, updated))
            .catch(() => {});
        }
        await openEditUrlInBrowser(absPath, access.editUrl);
      } catch (err) {
        handleFailure(absPath, existing, err, "open");
      } finally {
        setBusyPath(null);
      }
    },
    [account, bindingForPath, busyPath, enabled, handleFailure, openEditUrlInBrowser, projectPath, recordBinding, t],
  );

  const confirmUploadAndOpen = useCallback(
    async (absPath: string) => {
      if (!enabled || !projectPath || busyPath) return;
      setAsk(null);
      setBusyPath({ path: absPath, text: t("fileTree.googleSlidesUploading") });
      try {
        const res = await uploadPptxToSlides({ projectPath, absPath });
        recordBinding(res.binding);
        await openEditUrlInBrowser(absPath, res.binding.editUrl);
      } catch (err) {
        handleFailure(absPath, bindingForPath(absPath) ?? undefined, err, "upload");
      } finally {
        setBusyPath(null);
      }
    },
    [bindingForPath, busyPath, enabled, handleFailure, openEditUrlInBrowser, projectPath, recordBinding, t],
  );

  const startPull = useCallback(
    async (absPath: string) => {
      if (!enabled || !projectPath || busyPath) return;
      if (!account) {
        setAsk({ kind: "accountRequired", path: absPath });
        return;
      }
      const binding = bindingForPath(absPath);
      if (!binding) return;
      try {
        const expectedSha256 = await computeFileSha256(projectPath, absPath);
        setAsk({
          kind: "pull",
          path: absPath,
          name: baseName(absPath),
          binding,
          expectedSha256,
        });
      } catch (err) {
        optsRef.current?.onError?.(err instanceof Error ? err.message : String(err));
      }
    },
    [account, bindingForPath, busyPath, enabled, projectPath],
  );

  const confirmPull = useCallback(
    async (absPath: string, binding: SlideBinding, mode: "copy" | "replace", expectedSha256?: string) => {
      if (!enabled || !projectPath || busyPath) return;
      setAsk(null);
      setBusyPath({ path: absPath, text: t("fileTree.googleSlidesPulling") });
      try {
        const targetExpected =
          mode === "replace"
            ? (expectedSha256 ?? (await computeFileSha256(projectPath, absPath)))
            : undefined;
        const res = await pullPptxFromSlides({
          projectPath,
          sourceAbsPath: absPath,
          binding,
          mode,
          expectedTargetSha256: targetExpected,
        });
        recordBinding(res.updatedBinding);
        await refreshFileTree();
        optsRef.current?.onNotice?.(
          mode === "copy"
            ? t("fileTree.googleSlidesPulledCopy", { name: baseName(res.path) })
            : t("fileTree.googleSlidesPulledReplace"),
        );
      } catch (err) {
        handleFailure(
          absPath,
          binding,
          err,
          mode === "copy" ? "pull_copy" : "pull_replace",
        );
      } finally {
        setBusyPath(null);
      }
    },
    [busyPath, enabled, handleFailure, projectPath, recordBinding, refreshFileTree, t],
  );

  const reuploadNew = useCallback(
    async (absPath: string, relPath: string) => {
      if (!projectPath) return;
      await removeBinding(projectPath, relPath);
      await confirmUploadAndOpen(absPath);
    },
    [confirmUploadAndOpen, projectPath, removeBinding],
  );

  const unbindDeck = useCallback(
    async (relPath: string) => {
      if (!projectPath) return;
      await removeBinding(projectPath, relPath);
      setAsk(null);
    },
    [projectPath, removeBinding],
  );

  return {
    enabled,
    account,
    bindingForPath,
    ask,
    setAsk,
    busyPath,
    startEdit,
    confirmUploadAndOpen,
    openEditUrlInBrowser,
    startPull,
    confirmPull,
    reuploadNew,
    unbindDeck,
  };
}

export function GoogleSlidesInlineBar({
  ask,
  busy,
  onClose,
  onConfirmUpload,
  onRetryOpen,
  onConfirmPull,
  onReuploadNew,
  onUnbind,
}: {
  ask: GoogleSlidesAskState;
  busy: boolean;
  onClose: () => void;
  onConfirmUpload: (path: string) => void;
  onRetryOpen: (path: string, editUrl: string) => void;
  onConfirmPull: (
    path: string,
    binding: SlideBinding,
    mode: "copy" | "replace",
    expectedSha256?: string,
  ) => void;
  onReuploadNew: (path: string, relativePath: string) => void;
  onUnbind: (relativePath: string) => void;
}) {
  const { t } = useTranslation();
  const [pullMode, setPullMode] = useState<"copy" | "replace">("copy");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setPullMode("copy");
    setCopied(false);
  }, [ask.kind, ask.path]);
  const openLabSettings = () => {
    onClose();
    useAppStore.getState().openSettings("lab");
  };

  if (ask.kind === "accountRequired") {
    return (
      <div className={styles.relinkAsk} onClick={(e) => e.stopPropagation()}>
        <div className={styles.deleteAskText}>{t("fileTree.googleSlidesAccountRequired")}</div>
        <div className={styles.deleteAskRow}>
          <button type="button" className={styles.transcribeAskGo} onClick={openLabSettings}>
            {t("fileTree.googleSlidesOpenLabSettings")}
          </button>
          <button type="button" className={styles.deleteAskCancel} onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    );
  }

  if (ask.kind === "firstUpload") {
    return (
      <div className={styles.transcribeAsk} onClick={(e) => e.stopPropagation()}>
        <div className={styles.deleteAskText}>
          {t("fileTree.googleSlidesFirstUploadLead", { name: ask.name })}
        </div>
        <div className={styles.deleteAskRow}>
          <button
            type="button"
            className={styles.transcribeAskGo}
            disabled={busy}
            onClick={() => onConfirmUpload(ask.path)}
          >
            {t("fileTree.googleSlidesFirstUploadGo")}
          </button>
          <button type="button" className={styles.deleteAskCancel} onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    );
  }

  if (ask.kind === "openFailed") {
    return (
      <div className={styles.relinkAsk} onClick={(e) => e.stopPropagation()}>
        <div className={styles.deleteAskText}>{t("fileTree.googleSlidesOpenFailed")}</div>
        <div className={styles.deleteAskRow}>
          <button
            type="button"
            className={styles.transcribeAskGo}
            onClick={() => onRetryOpen(ask.path, ask.editUrl)}
          >
            {t("fileTree.googleSlidesRetryOpen")}
          </button>
          <button
            type="button"
            className={styles.relinkChip}
            onClick={() => {
              void navigator.clipboard?.writeText(ask.editUrl);
              setCopied(true);
            }}
          >
            {copied ? t("fileTree.googleSlidesLinkCopied") : t("fileTree.googleSlidesCopyLink")}
          </button>
          <button type="button" className={styles.deleteAskCancel} onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    );
  }

  if (ask.kind === "pull") {
    return (
      <div className={styles.transcribeAsk} onClick={(e) => e.stopPropagation()}>
        <div className={styles.deleteAskText}>
          {t("fileTree.googleSlidesPullTitle", { name: ask.name })}
        </div>
        <div className={styles.googleSlidesNote}>{t("fileTree.googleSlidesPullNote")}</div>
        <div className={styles.googleSlidesChoices}>
          <label className={styles.transcribeAskToggle}>
            <input
              type="radio"
              name="gs-pull-mode"
              checked={pullMode === "copy"}
              onChange={() => setPullMode("copy")}
            />
            <span>
              <span className={styles.transcribeAskVal}>{t("fileTree.googleSlidesPullModeCopy")}</span>
              <span className={styles.transcribeAskSub}>{t("fileTree.googleSlidesPullModeCopyHint")}</span>
            </span>
          </label>
          <label className={styles.transcribeAskToggle}>
            <input
              type="radio"
              name="gs-pull-mode"
              checked={pullMode === "replace"}
              onChange={() => setPullMode("replace")}
            />
            <span>
              <span className={styles.transcribeAskVal}>{t("fileTree.googleSlidesPullModeReplace")}</span>
              <span className={styles.transcribeAskSub}>{t("fileTree.googleSlidesPullModeReplaceHint")}</span>
            </span>
          </label>
        </div>
        <div className={styles.deleteAskRow}>
          <button
            type="button"
            className={pullMode === "replace" ? styles.deleteAskGo : styles.transcribeAskGo}
            disabled={busy}
            onClick={() => onConfirmPull(ask.path, ask.binding, pullMode, ask.expectedSha256)}
          >
            {pullMode === "replace"
              ? t("fileTree.googleSlidesPullReplaceGo")
              : t("fileTree.googleSlidesPullGo")}
          </button>
          <button type="button" className={styles.deleteAskCancel} onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    );
  }

  // ask.kind === "error"
  const errorText = () => {
    switch (ask.code) {
      case "export_size_limit":
        return t("fileTree.googleSlidesExportTooLarge");
      case "local_file_changed":
        return t("fileTree.googleSlidesLocalChanged");
      case "remote_not_found":
        return t("fileTree.googleSlidesRemoteDeleted");
      case "permission_denied":
        return t("fileTree.googleSlidesPermissionDenied");
      case "auth_expired":
        return t("fileTree.googleSlidesAuthExpired");
      case "upload_uncertain":
        return t("fileTree.googleSlidesUploadUncertain");
      default:
        return ask.message;
    }
  };

  return (
    <div className={styles.relinkAsk} onClick={(e) => e.stopPropagation()}>
      <div className={styles.deleteAskText}>{errorText()}</div>
      <div className={styles.deleteAskRow}>
        {ask.code === "export_size_limit" && ask.editUrl && (
          <button
            type="button"
            className={styles.transcribeAskGo}
            onClick={() => {
              void openUrl(ask.editUrl!);
              onClose();
            }}
          >
            {t("fileTree.googleSlidesOpenCloudDownload")}
          </button>
        )}
        {ask.code === "local_file_changed" && ask.binding && (
          <>
            <button
              type="button"
              className={styles.transcribeAskGo}
              onClick={() => onConfirmPull(ask.path, ask.binding!, "copy")}
            >
              {t("fileTree.googleSlidesSaveCopyInstead")}
            </button>
            <button
              type="button"
              className={styles.relinkChip}
              onClick={() => onConfirmPull(ask.path, ask.binding!, "replace")}
            >
              {t("fileTree.googleSlidesRetryReplace")}
            </button>
          </>
        )}
        {(ask.code === "remote_not_found" || ask.code === "permission_denied") && ask.binding && (
          <>
            <button
              type="button"
              className={styles.transcribeAskGo}
              onClick={() => onReuploadNew(ask.path, ask.binding!.relativePath)}
            >
              {ask.code === "permission_denied"
                ? t("fileTree.googleSlidesReuploadAccount")
                : t("fileTree.googleSlidesReuploadNew")}
            </button>
            <button
              type="button"
              className={styles.relinkChip}
              onClick={() => onUnbind(ask.binding!.relativePath)}
            >
              {t("fileTree.googleSlidesUnbind")}
            </button>
          </>
        )}
        {ask.code === "auth_expired" && (
          <button type="button" className={styles.transcribeAskGo} onClick={openLabSettings}>
            {t("fileTree.googleSlidesReconnect")}
          </button>
        )}
        {ask.code === "upload_uncertain" && (
          <button
            type="button"
            className={styles.transcribeAskGo}
            onClick={() => onConfirmUpload(ask.path)}
          >
            {t("fileTree.googleSlidesRetryUploadCheck")}
          </button>
        )}
        <button type="button" className={styles.deleteAskCancel} onClick={onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}
