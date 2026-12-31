import { useTranslation } from "react-i18next";
import { FileText, ListTree } from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { useEditorStore } from "../../stores/editorStore";
import { FileTree } from "./FileTree";
import { OutlinePanel } from "../editor/OutlinePanel";
import styles from "./Sidebar.module.css";

function OutlineTab() {
  const headings = useEditorStore((s) => s.headings);
  return (
    <OutlinePanel
      headings={headings}
      onClickHeading={(h) => {
        const s = useEditorStore.getState();
        const line = s.resolveHeadingLine(h);
        if (line == null) return;
        if (s.viewMode === "preview") s.setViewMode("split");
        s.scrollToLine?.(line);
      }}
    />
  );
}

export function Sidebar() {
  const { t } = useTranslation();
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const activeSideTab = useAppStore((s) => s.activeSideTab);
  const setActiveSideTab = useAppStore((s) => s.setActiveSideTab);
  const projectPath = useProjectStore((s) => s.projectPath);

  if (!projectPath) return null;

  const isTree = activeSideTab === "files";

  const headerTabs = (
    <div className={styles.tabs} role="tablist" aria-label={t("sidebar.files")}>
      <button
        type="button"
        role="tab"
        aria-selected={isTree}
        className={`${styles.tab} ${isTree ? styles.tabActive : ""}`}
        onClick={() => setActiveSideTab("files")}
      >
        <FileText size={12} strokeWidth={1.7} />
        <span>{t("sidebar.files")}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={!isTree}
        className={`${styles.tab} ${!isTree ? styles.tabActive : ""}`}
        onClick={() => setActiveSideTab("outline")}
      >
        <ListTree size={12} strokeWidth={1.7} />
        <span>{t("sidebar.outline")}</span>
      </button>
    </div>
  );

  return (
    <div data-sidebar className={`${styles.sidebar} ${sidebarCollapsed ? styles.collapsed : ""}`}>
      {!isTree && <div className={styles.outlineHead}>{headerTabs}</div>}

      <div key={activeSideTab} className={isTree ? styles.contentFlush : styles.content}>
        {isTree ? <FileTree headerTabs={headerTabs} /> : <OutlineTab />}
      </div>
    </div>
  );
}
