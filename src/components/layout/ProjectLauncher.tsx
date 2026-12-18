import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  AppWindow,
  ChevronDown,
  Copy,
  Ellipsis,
  Folder,
  FolderOpen,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useProjectStore } from "../../stores/projectStore";
import { openProject } from "../../stores/projectLifecycle";
import { openInNewWindow } from "../../lib/instance";
import { isProjectPinned, openedAtKind, splitProjects } from "../../lib/recentProjects";
import { baseName } from "../../lib/paths";
import { EASE_OUT } from "../../lib/motion";
import { IS_TAURI } from "../../lib/platform";
import { ContextMenu, type ContextMenuEntry } from "../common/ContextMenu";
import { showToast } from "../common/Toast";
import { ProjectCover } from "./ProjectCover";
import styles from "./ProjectLauncher.module.css";

const UNDO_MS = 5000;
const COLLAPSE_FROM = 6;

type PendingClear = { previous: string[]; cleared: number; kept: number };

export function ProjectLauncher() {
  const { t, i18n } = useTranslation();
  const recentProjects = useAppStore((s) => s.recentProjects);
  const pinnedProjects = useAppStore((s) => s.pinnedProjects);
  const projectOpenedAt = useAppStore((s) => s.projectOpenedAt);
  const pinHintDone = useAppStore((s) => s.pinHintDone);
  const removeRecentProject = useAppStore((s) => s.removeRecentProject);
  const pinProject = useAppStore((s) => s.pinProject);
  const unpinProject = useAppStore((s) => s.unpinProject);
  const isLoading = useProjectStore((s) => s.isLoading);

  const [menu, setMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [pending, setPending] = useState<PendingClear | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const undoTimer = useRef<number | undefined>(undefined);
  const reduced = useReducedMotion();

  const { pinned, recent } = useMemo(
    () => splitProjects(recentProjects, pinnedProjects),
    [recentProjects, pinnedProjects],
  );

  const commitClear = useCallback(() => {
    window.clearTimeout(undoTimer.current);
    undoTimer.current = undefined;
    setPending(null);
    useAppStore.getState().collectUnlistedProjectPrefs();
  }, []);

  useEffect(() => () => {
    if (undoTimer.current === undefined) return;
    window.clearTimeout(undoTimer.current);
    useAppStore.getState().collectUnlistedProjectPrefs();
  }, []);

  const undoClear = useCallback(() => {
    if (!pending) return;
    window.clearTimeout(undoTimer.current);
    undoTimer.current = undefined;
    useAppStore.getState().restoreRecentProjects(pending.previous);
    setPending(null);
  }, [pending]);

  const onClear = () => {
    const previous = useAppStore.getState().clearRecentProjects();
    if (previous.length === 0) return;
    const kept = useAppStore.getState().recentProjects.length;
    setPending({ previous, cleared: previous.length - kept, kept });
    window.clearTimeout(undoTimer.current);
    undoTimer.current = window.setTimeout(commitClear, UNDO_MS);
  };

  const afterUndoWindow = (edit: () => void) => {
    if (pending) commitClear();
    edit();
  };

  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undoClear();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, undoClear]);

  const togglePin = (path: string) => afterUndoWindow(() => {
    if (isProjectPinned(pinnedProjects, path)) unpinProject(path);
    else pinProject(path);
  });

  const openedLabel = (path: string): string => {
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

  const menuItems = (path: string): ContextMenuEntry[] => {
    const isPinned = isProjectPinned(pinnedProjects, path);
    const entries: ContextMenuEntry[] = [
      {
        kind: "item",
        icon: isPinned ? <PinOff size={13} /> : <Pin size={13} />,
        label: t(isPinned ? "project.unpin" : "project.pin"),
        action: () => togglePin(path),
      },
    ];
    if (IS_TAURI) {
      entries.push(
        {
          kind: "item",
          icon: <AppWindow size={13} />,
          label: t("project.openInNewWindow"),
          action: () => void openInNewWindow(path).catch((e) => console.warn("[instance]", e)),
        },
        {
          kind: "item",
          icon: <FolderOpen size={13} />,
          label: t("project.showInBrowser"),
          action: () => {
            setRevealError(null);
            revealItemInDir(path).catch((e) => {
              console.error("[ProjectLauncher] reveal failed:", e);
              setRevealError(
                `${t("fileTree.revealFailed", { name: baseName(path) || path })} ${e instanceof Error ? e.message : String(e)}`,
              );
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
          void navigator.clipboard?.writeText(path)
            .then(() => showToast(t("project.pathCopied"), "success"))
            .catch(() => showToast(t("project.pathCopyFailed"), "error"));
        },
      },
      { kind: "divider" },
      {
        kind: "item",
        icon: <X size={13} />,
        label: t("project.removeRecent"),
        danger: true,
        action: () => afterUndoWindow(() => removeRecentProject(path)),
      },
    );
    return entries;
  };

  const openMoreMenu = (e: React.MouseEvent<HTMLButtonElement>, path: string) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ x: r.right - 180, y: r.bottom + 6, path });
  };

  const collapsible = pinned.length > COLLAPSE_FROM;
  const showHint = recent.length > 0 && pinned.length === 0 && !pinHintDone;

  return (
    <main className={styles.launcher}>
      <div className={styles.inner}>
        <header className={styles.hero}>
          <div className={styles.heroCopy}>
            <h1 className={styles.title}>{t("project.launcherTitle")}</h1>
            <p className={styles.subtitle}>{t("project.launcherSubtitle")}</p>
          </div>
          <div className={styles.heroActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => void openProject()}
              disabled={isLoading}
            >
              <Folder size={15} strokeWidth={1.7} />
              {isLoading ? "…" : t("project.openFolder")}
            </button>
            {IS_TAURI && (
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => void openInNewWindow().catch((e) => console.warn("[instance]", e))}
              >
                <AppWindow size={14} strokeWidth={1.6} />
                {t("project.newWindowEmpty")}
              </button>
            )}
          </div>
        </header>

        <AnimatePresence initial={false}>
          {pending && (
            <motion.div
              key="undo"
              className={styles.notice}
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0, transition: { duration: reduced ? 0 : 0.16, ease: EASE_OUT } }}
              transition={{ duration: reduced ? 0 : 0.2, ease: EASE_OUT }}
            >
              <div className={styles.noticeInner}>
                <div className={styles.noticeText}>
                  {t("project.cleared", { n: pending.cleared })}
                  {pending.kept > 0 && ` · ${t("project.clearedKept", { n: pending.kept })}`}
                </div>
                <button type="button" className={styles.noticeBtn} onClick={undoClear}>
                  {t("project.undoClear")}
                </button>
              </div>
            </motion.div>
          )}
          {revealError && (
            <motion.div
              key="reveal-error"
              className={`${styles.notice} ${styles.noticeError}`}
              role="alert"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0, transition: { duration: reduced ? 0 : 0.16, ease: EASE_OUT } }}
              transition={{ duration: reduced ? 0 : 0.2, ease: EASE_OUT }}
            >
              <div className={styles.noticeInner}>
                <div className={styles.noticeText}>{revealError}</div>
                <button type="button" className={styles.noticeBtn} onClick={() => setRevealError(null)}>
                  {t("common.gotIt")}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {pinned.length === 0 && recent.length === 0 && (
          <section className={styles.emptyCard}>
            <div className={styles.emptyTitle}>{t("project.openFolder")}</div>
            <div className={styles.emptyBody}>{t("project.noProjectDesc")}</div>
          </section>
        )}

        {pinned.length > 0 && (
          <section className={styles.section}>
            <div className={styles.sectionHead}>
              {collapsible ? (
                <button
                  type="button"
                  className={styles.sectionToggle}
                  onClick={() => setCollapsed((c) => !c)}
                  aria-expanded={!collapsed}
                >
                  <span className={`${styles.chevron} ${collapsed ? styles.chevronCollapsed : ""}`}>
                    <ChevronDown size={12} strokeWidth={1.8} />
                  </span>
                  <span className={styles.sectionLabel}>{t("project.pinnedTitle")}</span>
                  <span className={styles.count}>{pinned.length}</span>
                </button>
              ) : (
                <span className={styles.sectionLabel}>{t("project.pinnedTitle")}</span>
              )}
              <span className={styles.rule} />
            </div>

            {!collapsed && (
              <ul className={styles.pinnedGrid}>
                {pinned.map((p) => {
                  const name = baseName(p) || p;
                  return (
                    <motion.li
                      key={p}
                      layout={!reduced}
                      layoutId={p}
                      transition={{ duration: reduced ? 0 : 0.2, ease: EASE_OUT }}
                      className={styles.pinnedCard}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setMenu({ x: e.clientX, y: e.clientY, path: p });
                      }}
                    >
                      <button
                        type="button"
                        className={styles.pinnedOpen}
                        onClick={() => void openProject(p)}
                        disabled={isLoading}
                        title={p}
                      >
                        <ProjectCover path={p} size="lg" />
                        <span className={styles.pinnedIdentity}>
                          <span className={styles.pinnedName}>{name}</span>
                          <span className={styles.pathLine}>{p}</span>
                          {openedLabel(p) && <span className={styles.timeLine}>{openedLabel(p)}</span>}
                        </span>
                      </button>
                      <div className={styles.cardActions}>
                        <button
                          type="button"
                          className={`${styles.iconBtn} ${styles.iconBtnPinned}`}
                          onClick={() => togglePin(p)}
                          title={t("project.unpin")}
                          aria-label={t("project.unpin")}
                          aria-pressed
                        >
                          <Pin size={14} strokeWidth={1.5} fill="currentColor" />
                        </button>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          onClick={(e) => openMoreMenu(e, p)}
                          title={t("project.moreActions")}
                          aria-label={t("project.moreActions")}
                        >
                          <Ellipsis size={15} />
                        </button>
                      </div>
                    </motion.li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {recent.length > 0 && (
          <section className={styles.section}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>{t("project.recentTitle")}</span>
              <span className={styles.rule} />
              <button
                type="button"
                className={styles.clearBtn}
                onClick={onClear}
                disabled={isLoading}
              >
                {t("project.clearRecent")}
              </button>
            </div>

            <ul className={styles.recentList}>
              {recent.map((p) => {
                const name = baseName(p) || p;
                return (
                  <motion.li
                    key={p}
                    layout={!reduced}
                    layoutId={p}
                    transition={{ duration: reduced ? 0 : 0.2, ease: EASE_OUT }}
                    className={styles.recentRow}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, path: p });
                    }}
                  >
                    <button
                      type="button"
                      className={styles.recentOpen}
                      onClick={() => void openProject(p)}
                      disabled={isLoading}
                      title={p}
                    >
                      <ProjectCover path={p} size="sm" />
                      <span className={styles.recentIdentity}>
                        <span className={styles.recentName}>{name}</span>
                        <span className={styles.pathLine}>{p}</span>
                      </span>
                      {openedLabel(p) && <span className={styles.recentTime}>{openedLabel(p)}</span>}
                    </button>
                    <div className={styles.rowActions}>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        onClick={() => togglePin(p)}
                        title={t("project.pin")}
                        aria-label={t("project.pin")}
                        aria-pressed={false}
                      >
                        <Pin size={14} strokeWidth={1.5} />
                      </button>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        onClick={(e) => openMoreMenu(e, p)}
                        title={t("project.moreActions")}
                        aria-label={t("project.moreActions")}
                      >
                        <Ellipsis size={15} />
                      </button>
                    </div>
                  </motion.li>
                );
              })}
            </ul>
          </section>
        )}

        {showHint && (
          <div className={styles.hint}>
            <Pin size={12} strokeWidth={1.6} />
            <span>{t("project.pinHint")}</span>
          </div>
        )}
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.path)}
          onClose={() => setMenu(null)}
        />
      )}
    </main>
  );
}
