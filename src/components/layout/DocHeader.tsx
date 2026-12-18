import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, X } from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { useEditorStore, type CrumbTraceKind } from "../../stores/editorStore";
import { closeDocument } from "../../stores/openDocument";
import { CLOSE_DOC_COMBOS, combosLabel } from "../../lib/shortcuts";
import { docKindOf, isTextKind } from "../../lib/fs/docKind";
import { baseName, toPosixPath } from "../../lib/paths";
import { DocActions } from "./DocActions";
import styles from "./DocHeader.module.css";

const CLOSE_KEY = combosLabel(CLOSE_DOC_COMBOS);

const CRUMB_TRACE_KEY: Record<CrumbTraceKind, string> = {
  closed: "titleBar.closedTrace",
  closeFailed: "titleBar.closeFailed",
  saveFailed: "titleBar.saveFailed",
};

function volumeOf(p: string | null, projectPath: string | null): string | null {
  if (!p || !projectPath) return null;
  const parts = toPosixPath(p).split("/").filter(Boolean);
  const rootDepth = toPosixPath(projectPath).split("/").filter(Boolean).length;
  if (parts.length - rootDepth <= 1) return null;
  return parts[parts.length - 2];
}

export function DocHeader() {
  const { t } = useTranslation();
  const zenMode = useAppStore((s) => s.zenMode);
  const projectPath = useProjectStore((s) => s.projectPath);
  const activeFilePath = useProjectStore((s) => s.activeFilePath);
  const isDirty = useEditorStore((s) => s.isDirty);
  const crumbTrace = useEditorStore((s) => s.crumbTrace);

  if (zenMode || !projectPath || (!activeFilePath && !crumbTrace)) return null;

  const fileName = activeFilePath ? (baseName(activeFilePath)?.replace(/\.md$/i, "") || null) : null;
  const volumeName = volumeOf(activeFilePath, projectPath);
  const kind = activeFilePath ? docKindOf(activeFilePath) : null;
  const hasTextDoc = isTextKind(kind);

  return (
    <div className={styles.header}>
      <div className={styles.crumb}>
        {volumeName && (
          <span className={`${styles.crumbMid} ${styles.wideOnly}`}>
            {volumeName}
            <span className={styles.crumbSlash}> /</span>
          </span>
        )}
        {fileName && (
          <>
            <span className={styles.crumbCurrent} title={activeFilePath ?? undefined}>
              {fileName}
            </span>
            {isDirty && hasTextDoc && (
              <span className={`${styles.crumbState} ${styles.wideOnly}`}>{t("titleBar.modified")}</span>
            )}
            <button
              type="button"
              className={styles.closeBtn}
              onClick={() => void closeDocument()}
              title={`${t("titleBar.closeDoc")} · ${CLOSE_KEY}`}
              aria-label={t("titleBar.closeDoc")}
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          </>
        )}
        {crumbTrace && (
          <span className={`${styles.crumbTrace} ${crumbTrace.kind !== "closed" ? styles.crumbTraceFail : ""}`}>
            {crumbTrace.kind !== "closed" ? <AlertTriangle size={11} /> : <Check size={11} />}
            {t(CRUMB_TRACE_KEY[crumbTrace.kind], { name: crumbTrace.name })}
          </span>
        )}
      </div>

      {kind && activeFilePath && (
        <div className={styles.actions}>
          <DocActions kind={kind} path={activeFilePath} />
        </div>
      )}
    </div>
  );
}
