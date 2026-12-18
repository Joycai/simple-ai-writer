import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  AppWindow,
  Check,
  ChevronDown,
  Copy,
  FolderInput,
  FolderOpen,
  LogOut,
  SlidersHorizontal,
} from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { closeProject, openProject } from "../../stores/projectLifecycle";
import { openInNewWindow } from "../../lib/instance";
import { baseName, isSamePath } from "../../lib/paths";
import { splitProjects } from "../../lib/recentProjects";
import { comboLabel, matchesCombo } from "../../lib/shortcuts";
import { IS_TAURI } from "../../lib/platform";
import { ContextMenu, type ContextMenuEntry } from "../common/ContextMenu";
import { ProjectCover } from "./ProjectCover";
import styles from "./ProjectCapsule.module.css";

const SWITCH_COMBO = { mod: true, shift: true, key: "o" } as const;
const CLOSE_COMBO = { mod: true, shift: true, key: "w" } as const;

export function ProjectCapsule() {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const recentProjects = useAppStore((s) => s.recentProjects);
  const pinnedProjects = useAppStore((s) => s.pinnedProjects);
  const openProjectConfig = useAppStore((s) => s.openProjectConfig);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const [revealError, setRevealError] = useState<{ path: string; text: string } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  // Keep project-level shortcuts active across all three spaces while a project is open.
  useEffect(() => {
    if (!projectPath) return;
    const onKey = (e: KeyboardEvent) => {
      if (matchesCombo(e, SWITCH_COMBO)) {
        e.preventDefault();
        void openProject();
      } else if (matchesCombo(e, CLOSE_COMBO)) {
        e.preventDefault();
        void closeProject();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [projectPath]);

  const otherProjects = useMemo(() => {
    if (!projectPath) return [];
    const { pinned, recent } = splitProjects(recentProjects, pinnedProjects);
    return [...pinned, ...recent]
      .filter((p) => !isSamePath(p, projectPath))
      .slice(0, 6);
  }, [projectPath, recentProjects, pinnedProjects]);

  if (!projectPath) return null;

  const name = baseName(projectPath) || projectPath;

  const items = (): ContextMenuEntry[] => {
    const entries: ContextMenuEntry[] = [
      {
        kind: "item",
        icon: <SlidersHorizontal size={13} />,
        label: t("project.configureProject"),
        action: () => openProjectConfig("workspace"),
      },
    ];

    if (otherProjects.length > 0) {
      entries.push({ kind: "divider" });
      for (const p of otherProjects) {
        entries.push({
          kind: "item",
          icon: <Check size={13} style={{ opacity: 0 }} />,
          label: baseName(p) || p,
          hint: p,
          action: () => void openProject(p),
        });
      }
    }

    entries.push(
      { kind: "divider" },
      {
        kind: "item",
        icon: <FolderInput size={13} />,
        label: t("project.switchProject"),
        shortcut: comboLabel(SWITCH_COMBO),
        action: () => void openProject(),
      },
    );

    if (IS_TAURI) {
      entries.push(
        {
          kind: "item",
          icon: <AppWindow size={13} />,
          label: t("project.newWindow"),
          action: () => void openInNewWindow().catch((e) => console.warn("[instance]", e)),
        },
        {
          kind: "item",
          icon: <FolderOpen size={13} />,
          label: t("project.revealProject"),
          action: () => {
            setRevealError(null);
            revealItemInDir(projectPath).catch((e) => {
              console.error("[ProjectCapsule] reveal failed:", e);
              setRevealError({
                path: projectPath,
                text: `${t("fileTree.revealFailed", { name })} ${e instanceof Error ? e.message : String(e)}`,
              });
            });
          },
        },
      );
    }

    entries.push(
      {
        kind: "item",
        icon: <Copy size={13} />,
        label: t("project.copyPath"),
        action: () => {
          void navigator.clipboard?.writeText(projectPath).catch(() => {});
        },
      },
      { kind: "divider" },
      {
        kind: "item",
        icon: <LogOut size={13} />,
        label: t("project.closeProject"),
        shortcut: comboLabel(CLOSE_COMBO),
        action: () => void closeProject(),
      },
    );

    return entries;
  };

  return (
    <div className={styles.wrap}>
      <button
        ref={btnRef}
        type="button"
        className={styles.trigger}
        aria-haspopup="menu"
        aria-expanded={menuAt !== null}
        title={`${name} · ${projectPath}`}
        aria-label={`${t("topBar.projectMenu")} · ${name}`}
        onClick={() => {
          const r = btnRef.current?.getBoundingClientRect();
          setMenuAt(menuAt ? null : { x: r?.left ?? 12, y: (r?.bottom ?? 42) + 6 });
        }}
      >
        <ProjectCover path={projectPath} size="sm" />
        <span className={styles.name}>{name}</span>
        <ChevronDown size={11} strokeWidth={2} className={styles.caret} />
      </button>

      {revealError && isSamePath(revealError.path, projectPath) && (
        <div className={styles.errorChip} role="alert" title={revealError.text}>
          <span className={styles.errorText}>{revealError.text}</span>
          <button
            type="button"
            className={styles.errorClose}
            onClick={() => setRevealError(null)}
          >
            {t("common.gotIt")}
          </button>
        </div>
      )}

      {menuAt && (
        <ContextMenu x={menuAt.x} y={menuAt.y} items={items()} onClose={() => setMenuAt(null)} />
      )}
    </div>
  );
}
