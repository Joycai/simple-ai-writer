import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SlidersHorizontal, X } from "lucide-react";
import { useAppStore, type ProjectConfigTab } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { baseName } from "../../lib/paths";
import { ModalShell } from "../common/ModalShell";
import { ProjectCover } from "../layout/ProjectCover";
import { ProjectSheetProvider } from "./panes/bits";
import { WorkspacePane } from "./panes/WorkspacePane";
import { SemanticRetrieval } from "./panes/SemanticRetrieval";
import { SyncPane } from "./panes/SyncPane";
import styles from "./ProjectConfigModal.module.css";

interface Props {
  initialTab?: ProjectConfigTab;
  onClose: () => void;
}

const SECTIONS: readonly { id: ProjectConfigTab; labelKey: string }[] = [
  { id: "workspace", labelKey: "projectConfig.tabs.workspace" },
  { id: "semantic", labelKey: "projectConfig.tabs.semantic" },
  { id: "sync", labelKey: "projectConfig.tabs.sync" },
];

/**
 * Project-scoped settings modal presenting workspace packs/categories,
 * semantic retrieval, and knowledge-base sync in one scrollable Editorial Studio sheet.
 */
export function ProjectConfigModal({ initialTab = "workspace", onClose }: Props) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const openSettings = useAppStore((s) => s.openSettings);
  const [activeTab, setActiveTab] = useState<ProjectConfigTab>(initialTab);
  const [flashed, setFlashed] = useState<ProjectConfigTab | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const flashTimer = useRef<number | null>(null);
  const jumpingUntil = useRef(0);
  const sectionRefs = useRef<Record<ProjectConfigTab, HTMLElement | null>>({
    workspace: null,
    semantic: null,
    sync: null,
  });

  useEffect(() => () => {
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
  }, []);

  const scrollToSection = (tab: ProjectConfigTab, instant = false) => {
    setActiveTab(tab);
    const el = sectionRefs.current[tab];
    if (!el) return;
    jumpingUntil.current = performance.now() + (instant ? 120 : 600);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: instant || reduced ? "auto" : "smooth", block: "start" });
    if (tab !== "workspace" || !instant) {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
      setFlashed(tab);
      flashTimer.current = window.setTimeout(() => {
        flashTimer.current = null;
        setFlashed((cur) => (cur === tab ? null : cur));
      }, 240);
    }
  };

  useEffect(() => {
    setActiveTab(initialTab);
    if (initialTab !== "workspace") {
      requestAnimationFrame(() => scrollToSection(initialTab, true));
      // Workflows scan asynchronously inside WorkspacePane and shift later sections;
      // re-align once if a section resizes right after mount before user scrolls.
      const ws = sectionRefs.current.workspace;
      const body = bodyRef.current;
      if (ws && body && typeof ResizeObserver !== "undefined") {
        let userScrolled = false;
        const onScroll = () => {
          if (performance.now() > jumpingUntil.current) userScrolled = true;
        };
        body.addEventListener("scroll", onScroll, { passive: true });
        const ro = new ResizeObserver(() => {
          if (userScrolled) return;
          const el = sectionRefs.current[initialTab];
          if (el) {
            jumpingUntil.current = performance.now() + 120;
            el.scrollIntoView({ behavior: "auto", block: "start" });
          }
        });
        ro.observe(ws);
        const stopTimer = window.setTimeout(() => {
          ro.disconnect();
          body.removeEventListener("scroll", onScroll);
        }, 800);
        return () => {
          window.clearTimeout(stopTimer);
          ro.disconnect();
          body.removeEventListener("scroll", onScroll);
        };
      }
    }
  }, [initialTab]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body || typeof IntersectionObserver === "undefined") return;
    const ratios = new Map<ProjectConfigTab, number>();
    const obs = new IntersectionObserver(
      (entries) => {
        if (performance.now() < jumpingUntil.current) return;
        for (const entry of entries) {
          const tab = (entry.target as HTMLElement).dataset.section as ProjectConfigTab | undefined;
          if (tab) ratios.set(tab, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        let best: ProjectConfigTab | null = null;
        let bestRatio = 0;
        for (const { id } of SECTIONS) {
          const r = ratios.get(id) ?? 0;
          if (r > bestRatio) {
            bestRatio = r;
            best = id;
          }
        }
        if (best) setActiveTab(best);
      },
      { root: body, threshold: [0, 0.25, 0.5, 0.75] },
    );
    for (const { id } of SECTIONS) {
      const el = sectionRefs.current[id];
      if (el) obs.observe(el);
    }
    return () => obs.disconnect();
  }, []);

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
          <div className={styles.identity}>
            {projectPath && <ProjectCover path={projectPath} size="md" />}
            <div className={styles.titleGroup}>
              <div className={styles.title}>
                <span>{t("projectConfig.title")}</span>
                <span className={styles.titleSep}>·</span>
                <span title={projectPath ?? undefined}>{projectName}</span>
              </div>
              <div className={styles.subtitle} title={projectPath ?? undefined}>
                {projectPath || t("projectConfig.subtitle")}
              </div>
            </div>
          </div>

          <nav className={styles.jumpBar} aria-label={t("projectConfig.title")}>
            {SECTIONS.map((sec) => (
              <button
                key={sec.id}
                type="button"
                className={`${styles.jumpBtn} ${activeTab === sec.id ? styles.jumpBtnActive : ""}`}
                onClick={() => scrollToSection(sec.id)}
              >
                {t(sec.labelKey)}
              </button>
            ))}
          </nav>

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

        <div ref={bodyRef} className={`${styles.body} with-scrollbar`}>
          <ProjectSheetProvider>
            <section
              ref={(el) => { sectionRefs.current.workspace = el; }}
              data-section="workspace"
              className={`${styles.sheetSection} ${flashed === "workspace" ? styles.sheetSectionFlash : ""}`}
            >
              <WorkspacePane />
            </section>
            <section
              ref={(el) => { sectionRefs.current.semantic = el; }}
              data-section="semantic"
              className={`${styles.sheetSection} ${flashed === "semantic" ? styles.sheetSectionFlash : ""}`}
            >
              <SemanticRetrieval />
            </section>
            <section
              ref={(el) => { sectionRefs.current.sync = el; }}
              data-section="sync"
              className={`${styles.sheetSection} ${flashed === "sync" ? styles.sheetSectionFlash : ""}`}
            >
              <SyncPane />
            </section>
          </ProjectSheetProvider>
        </div>
      </div>
    </ModalShell>
  );
}
