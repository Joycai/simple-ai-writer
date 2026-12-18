import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SlidersHorizontal, X } from "lucide-react";
import { useAppStore, type ProjectConfigTab } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { baseName } from "../../lib/paths";
import { ModalShell } from "../common/ModalShell";
import { SegmentedControl } from "../common/SegmentedControl";
import { WorkspacePane } from "./panes/WorkspacePane";
import { SemanticRetrieval } from "./panes/SemanticRetrieval";
import { SyncPane } from "./panes/SyncPane";
import styles from "./ProjectConfigModal.module.css";

interface Props {
  initialTab?: ProjectConfigTab;
  onClose: () => void;
}

/**
 * Project-scoped settings modal separating workspace packs, semantic retrieval,
 * and knowledge-base sync from app-wide preferences.
 */
export function ProjectConfigModal({ initialTab = "workspace", onClose }: Props) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const openSettings = useAppStore((s) => s.openSettings);
  const [activeTab, setActiveTab] = useState<ProjectConfigTab>(initialTab);
  const closeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const projectName = projectPath ? baseName(projectPath) || projectPath : t("projectConfig.title");

  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={onClose}
      closeRef={closeRef}
      focusScopeLabel={t("projectConfig.title")}
    >
      <div className={styles.panel}>
        <header className={styles.header}>
          <div className={styles.titleGroup}>
            <div className={styles.title} title={projectPath ?? undefined}>
              {projectName}
            </div>
            <div className={styles.subtitle}>{t("projectConfig.subtitle")}</div>
          </div>

          <div className={styles.tabsWrap}>
            <SegmentedControl
              size="sm"
              ariaLabel={t("projectConfig.title")}
              value={activeTab}
              onChange={setActiveTab}
              options={[
                { value: "workspace", label: t("projectConfig.tabs.workspace") },
                { value: "semantic", label: t("projectConfig.tabs.semantic") },
                { value: "sync", label: t("projectConfig.tabs.sync") },
              ]}
            />
          </div>

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.globalBtn}
              onClick={() => {
                onClose();
                openSettings("general");
              }}
            >
              <SlidersHorizontal size={12} aria-hidden="true" />
              <span>{t("projectConfig.openGlobalSettings")}</span>
            </button>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={() => (closeRef.current ? closeRef.current() : onClose())}
              aria-label={t("projectConfig.closeAria")}
            >
              <X size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className={styles.body}>
          {activeTab === "workspace" && <WorkspacePane />}
          {activeTab === "semantic" && <SemanticRetrieval />}
          {activeTab === "sync" && <SyncPane />}
        </div>
      </div>
    </ModalShell>
  );
}
