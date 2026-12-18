import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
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
  Pin,
  SlidersHorizontal,
} from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { closeProject, openProject } from "../../stores/projectLifecycle";
import { openInNewWindow } from "../../lib/instance";
import { baseName, dirName, isSamePath } from "../../lib/paths";
import { openedAtKind, splitProjects } from "../../lib/recentProjects";
import { comboLabel, matchesCombo } from "../../lib/shortcuts";
import { IS_TAURI } from "../../lib/platform";
import { showToast } from "../common/Toast";
import { hasOpenModal } from "../common/ModalShell";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import { ProjectCover } from "./ProjectCover";
import styles from "./ProjectCapsule.module.css";

const SWITCH_COMBO = { mod: true, shift: true, key: "o" } as const;
const CLOSE_COMBO = { mod: true, shift: true, key: "w" } as const;

export function ProjectCapsule() {
  const { t, i18n } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const recentProjects = useAppStore((s) => s.recentProjects);
  const pinnedProjects = useAppStore((s) => s.pinnedProjects);
  const projectOpenedAt = useAppStore((s) => s.projectOpenedAt);
  const openProjectConfig = useAppStore((s) => s.openProjectConfig);

  const [open, setOpen] = useState(false);
  const [revealError, setRevealError] = useState<{ path: string; text: string } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Keep project-level shortcuts active across all three spaces while a project is open.
  useEffect(() => {
    if (!projectPath) return;
    const onKey = (e: KeyboardEvent) => {
      if (matchesCombo(e, SWITCH_COMBO)) {
        e.preventDefault();
        setOpen(false);
        void openProject();
      } else if (matchesCombo(e, CLOSE_COMBO)) {
        e.preventDefault();
        setOpen(false);
        void closeProject();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [projectPath]);

  const groups = useMemo(() => {
    const { pinned, recent } = splitProjects(recentProjects, pinnedProjects);
    return {
      pinned: pinned.slice(0, 8),
      recent: recent.slice(0, 6),
    };
  }, [recentProjects, pinnedProjects]);

  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger) return;

    const position = () => {
      const box = trigger.getBoundingClientRect();
      const pad = 8;
      const x = box.left;
      const y = box.bottom + 7;
      const maxLeft = window.innerWidth - menu.offsetWidth - pad;
      const maxTop = window.innerHeight - menu.offsetHeight - pad;
      menu.style.left = `${Math.max(pad, Math.min(x, maxLeft))}px`;
      menu.style.top = `${Math.max(pad, Math.min(y, maxTop))}px`;
    };

    const onOutside = (e: Event) => {
      if (!menu.contains(e.target as Node) && !trigger.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (hasOpenModal() || useAppStore.getState().showCommandPalette) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      trigger.focus({ preventScroll: true });
    };

    position();
    if (!menu.contains(document.activeElement)) {
      menu.focus({ preventScroll: true });
    }
    window.addEventListener("resize", position);
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onEscape, true);
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onEscape, true);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [open, groups]);

  if (!projectPath) return null;

  const name = baseName(projectPath) || projectPath;

  const dismiss = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const formatOpened = (path: string): string => {
    const ts = projectOpenedAt[path];
    if (!ts) return "";
    const d = new Date(ts);
    const kind = openedAtKind(ts, Date.now());
    if (kind === "older") {
      return new Intl.DateTimeFormat(i18n.language, { month: "short", day: "numeric" }).format(d);
    }
    const time = new Intl.DateTimeFormat(i18n.language, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
    return t(kind === "today" ? "project.openedToday" : "project.openedYesterday", { time });
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      dismiss();
      return;
    }
    if (!["Escape", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      dismiss();
      return;
    }
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (buttons.length === 0) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const last = buttons.length - 1;
    const next =
      e.key === "Home" ? 0
        : e.key === "End" ? last
          : e.key === "ArrowDown" ? (current + 1) % buttons.length
            : current <= 0 ? last : current - 1;
    buttons[next]?.focus();
  };

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(projectPath);
      showToast(t("project.pathCopied", { defaultValue: "已复制项目路径" }), "success");
    } catch {
      showToast(t("project.pathCopyFailed", { defaultValue: "无法访问剪贴板" }), "error");
    }
  };

  const revealProject = () => {
    setRevealError(null);
    revealItemInDir(projectPath).catch((e) => {
      console.error("[ProjectCapsule] reveal failed:", e);
      const text = `${t("fileTree.revealFailed", { name })} ${e instanceof Error ? e.message : String(e)}`;
      setRevealError({ path: projectPath, text });
      showToast(text, "error");
    });
  };

  return (
    <div className={styles.wrap}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${name} · ${projectPath}`}
        aria-label={`${t("topBar.projectMenu")} · ${name}`}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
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

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={styles.menu}
            role="menu"
            aria-label={t("topBar.projectMenu")}
            tabIndex={-1}
            onKeyDown={onMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              className={`${styles.menuBtn} ${styles.currentCard}`}
              aria-label={`${t("project.configureProject")} · ${name}`}
              onClick={() => {
                setOpen(false);
                openProjectConfig("workspace");
              }}
            >
              <ProjectCover path={projectPath} size="md" />
              <span className={styles.menuTextCol}>
                <strong className={styles.menuTitle}>{name}</strong>
                <small className={styles.menuSub} title={projectPath}>{projectPath}</small>
              </span>
              <span className={styles.configLink}>
                <SlidersHorizontal size={12} />
                {t("project.configureProjectShort", { defaultValue: "项目配置" })}
              </span>
            </button>

            <div className={styles.divider} role="separator" />

            <button
              type="button"
              role="menuitem"
              className={styles.menuBtn}
              onClick={() => {
                setOpen(false);
                void openProject();
              }}
            >
              <FolderInput size={14} className={styles.menuIcon} />
              <span className={styles.menuLabel}>{t("project.openFolder")}</span>
              <kbd className={styles.menuKbd}>{comboLabel(SWITCH_COMBO)}</kbd>
            </button>

            {IS_TAURI && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuBtn}
                  onClick={() => {
                    setOpen(false);
                    void openInNewWindow().catch((e) => console.warn("[instance]", e));
                  }}
                >
                  <AppWindow size={14} className={styles.menuIcon} />
                  <span className={styles.menuLabel}>{t("project.newWindow")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuBtn}
                  onClick={() => {
                    setOpen(false);
                    revealProject();
                  }}
                >
                  <FolderOpen size={14} className={styles.menuIcon} />
                  <span className={styles.menuLabel}>{t("project.revealProject")}</span>
                </button>
              </>
            )}

            <button
              type="button"
              role="menuitem"
              className={styles.menuBtn}
              onClick={() => {
                setOpen(false);
                void copyPath();
              }}
            >
              <Copy size={14} className={styles.menuIcon} />
              <span className={styles.menuLabel}>{t("project.copyPath")}</span>
            </button>

            {(
              [
                { key: "pinned", list: groups.pinned, label: t("project.pinnedTitle"), icon: true },
                { key: "recent", list: groups.recent, label: t("project.recentTitle"), icon: false },
              ] as const
            ).map((g) => {
              if (g.list.length === 0) return null;
              return (
                <div key={g.key} role="group" aria-label={g.label}>
                  <div className={styles.groupLabel}>
                    {g.icon && <Pin size={11} />}
                    {g.label}
                  </div>
                  {g.list.map((p) => {
                    const active = isSamePath(p, projectPath);
                    const pName = baseName(p) || p;
                    const parent = dirName(p);
                    const time = formatOpened(p);
                    return (
                      <button
                        key={p}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={styles.menuBtn}
                        title={p}
                        onClick={() => {
                          setOpen(false);
                          if (!active) void openProject(p);
                        }}
                      >
                        <ProjectCover path={p} size="md" />
                        <span className={styles.menuTextCol}>
                          <strong className={styles.menuTitle}>{pName}</strong>
                          {parent && <small className={styles.menuSub}>{parent}</small>}
                        </span>
                        {time && <time className={styles.menuTime}>{time}</time>}
                        {active && <Check size={14} className={styles.checkIcon} />}
                      </button>
                    );
                  })}
                </div>
              );
            })}

            <div className={styles.divider} role="separator" />
            <button
              type="button"
              role="menuitem"
              className={styles.menuBtn}
              onClick={() => {
                setOpen(false);
                void closeProject();
              }}
            >
              <LogOut size={14} className={styles.menuIcon} />
              <span className={styles.menuLabel}>{t("project.closeProject")}</span>
              <kbd className={styles.menuKbd}>{comboLabel(CLOSE_COMBO)}</kbd>
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
