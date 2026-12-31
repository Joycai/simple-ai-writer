import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  BookOpen,
  Bookmark,
  Sparkles,
  ListTree,
  Pencil,
  RotateCcw,
  Check,
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import { type LoreEntity } from "../../lib/lore";
import { categoryLabel, findCategory } from "../../lib/profile";
import { useTerms } from "../../stores/projectStore";
import { categoryColor } from "./catColor";
import styles from "./LoreDetail.module.css";

interface EntryActionsProps {
  entry: {
    terms: ReturnType<typeof useTerms>;
    entity: LoreEntity;
    cat: ReturnType<typeof findCategory>;
    neighbors: { prev: LoreEntity | null; next: LoreEntity | null; index: number; total: number; };
    projectPath: string | null;
    pinnedBookmarks: readonly string[];
    toggleBookmark: (projectPath: string, dirPath: string) => void;
  };
  links: {
    requestDiscard: (action: () => void) => void;
    onBack: () => void;
    openDetail: (dirPath: string | null, editing?: boolean) => void;
  };
  edit: {
    isEditMode: boolean;
    switchToRead: () => void;
    switchToEdit: () => void;
    draftDirty: boolean;
    resetDraft: () => void;
    busy: boolean;
    handleSaveEdit: () => Promise<void>;
    dName: string;
    contentLoaded: boolean;
    contentLoadFailed: boolean;
  };
  display: {
    setShowAiHub: React.Dispatch<React.SetStateAction<boolean>>;
    showSideControl: boolean;
    sideOpen: boolean;
    toggleSide: () => void;
    sideLabel: string;
    setMoreMenu: React.Dispatch<React.SetStateAction<{ x: number; y: number; } | null>>;
  };
}

export function EntryActions({
  entry: { terms, entity, cat, neighbors, projectPath, pinnedBookmarks, toggleBookmark },
  links: { requestDiscard, onBack, openDetail },
  edit: { isEditMode, switchToRead, switchToEdit, draftDirty, resetDraft, busy, handleSaveEdit,
    dName, contentLoaded, contentLoadFailed },
  display: { setShowAiHub, showSideControl, sideOpen, toggleSide, sideLabel, setMoreMenu },
}: EntryActionsProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");

  return (
    <>
      <header className={styles.subbar}>
        <div className={styles.subbarLeft}>
          <button type="button" className={styles.backBtn} onClick={() => requestDiscard(onBack)} title={t("common.back", { defaultValue: "返回" })}>
            <ArrowLeft size={14} strokeWidth={1.8} />
            <span>{terms.kb}</span>
          </button>
          <span className={styles.crumbCat}>
            <span className={styles.crumbDot} style={{ background: categoryColor(entity.category) }} />
            {cat ? categoryLabel(cat, isZh) : entity.category}
          </span>
          {neighbors.total > 1 && (
            <div className={styles.pager}>
              <button
                type="button"
                className={styles.iconBtn}
                disabled={!neighbors.prev}
                onClick={() => neighbors.prev && requestDiscard(() => openDetail(neighbors.prev!.dirPath))}
                aria-label={t("lore.detail.prevEntry", { defaultValue: "上一条" })}
                title={neighbors.prev?.name}
              >
                <ChevronLeft size={14} strokeWidth={1.8} />
              </button>
              <span className={styles.pagerCount}>{neighbors.index} / {neighbors.total}</span>
              <button
                type="button"
                className={styles.iconBtn}
                disabled={!neighbors.next}
                onClick={() => neighbors.next && requestDiscard(() => openDetail(neighbors.next!.dirPath))}
                aria-label={t("lore.detail.nextEntry", { defaultValue: "下一条" })}
                title={neighbors.next?.name}
              >
                <ChevronRight size={14} strokeWidth={1.8} />
              </button>
            </div>
          )}
        </div>

        <div className={styles.subbarActions}>
          <div
            className={styles.modeSwitch}
            role="group"
            aria-label={t("lore.read.modeSwitch", { defaultValue: "查看模式" })}
          >
            <button
              type="button"
              aria-pressed={!isEditMode}
              className={`${styles.modeBtn} ${!isEditMode ? styles.modeBtnActive : ""}`}
              onClick={switchToRead}
              title={t("lore.read.modeSwitchKey", { defaultValue: "R 切换" })}
            >
              <BookOpen size={13} strokeWidth={1.8} />
              <span>{t("lore.read.modeRead", { defaultValue: "阅读预览" })}</span>
            </button>
            <button
              type="button"
              aria-pressed={isEditMode}
              className={`${styles.modeBtn} ${isEditMode ? styles.modeBtnActive : ""}`}
              onClick={switchToEdit}
              title={t("lore.read.modeSwitchKey", { defaultValue: "R 切换" })}
            >
              <Pencil size={13} strokeWidth={1.8} />
              <span>{t("lore.read.modeEdit", { defaultValue: "编辑工作台" })}</span>
            </button>
          </div>

          {isEditMode && draftDirty && (
            <div className={styles.saveGroup}>
              <button type="button" className={styles.actionBtn} onClick={resetDraft} disabled={busy}>
                <RotateCcw size={12} strokeWidth={1.8} />
                <span>{t("lore.detail.resetEdit", { defaultValue: "还原" })}</span>
              </button>
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                onClick={() => void handleSaveEdit()}
                disabled={busy || !dName.trim() || !contentLoaded || contentLoadFailed}
              >
                <Check size={12} strokeWidth={2} />
                <span>
                  {busy
                    ? t("lore.detail.saving", { defaultValue: "保存中…" })
                    : t("lore.detail.saveEdit", { defaultValue: "保存" })}
                </span>
              </button>
            </div>
          )}

          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => setShowAiHub(true)}
            title={t("lore.aiHub.title", { defaultValue: "AI 编辑助手" })}
          >
            <Sparkles size={13} strokeWidth={1.8} className={styles.accentIcon} />
            <span className={styles.hideBelowMd}>{t("lore.aiHub.title", { defaultValue: "AI 编辑助手" })}</span>
          </button>

          <button
            type="button"
            className={`${styles.actionBtn} ${pinnedBookmarks.includes(entity.dirPath) ? styles.actionBtnAccent : ""}`}
            onClick={() => { if (projectPath) toggleBookmark(projectPath, entity.dirPath); }}
            aria-pressed={pinnedBookmarks.includes(entity.dirPath)}
            title={pinnedBookmarks.includes(entity.dirPath) ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite")}
          >
            <Bookmark size={13} strokeWidth={1.8} fill={pinnedBookmarks.includes(entity.dirPath) ? "currentColor" : "none"} />
            <span className={styles.hideBelowLg}>
              {pinnedBookmarks.includes(entity.dirPath) ? t("writeBookmarks.pinned") : t("writeBookmarks.pinToWrite")}
            </span>
          </button>

          {showSideControl && (
            <button
              type="button"
              className={`${styles.iconBtn} ${sideOpen ? styles.iconBtnActive : ""}`}
              onClick={toggleSide}
              aria-pressed={sideOpen}
              aria-label={sideLabel}
              title={sideLabel}
            >
              {!isEditMode
                ? <ListTree size={15} strokeWidth={1.8} />
                : sideOpen
                  ? <PanelRightClose size={15} strokeWidth={1.8} />
                  : <PanelRightOpen size={15} strokeWidth={1.8} />}
            </button>
          )}

          <button
            type="button"
            className={styles.iconBtn}
            onClick={(ev) => {
              const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
              setMoreMenu({ x: r.left, y: r.bottom + 4 });
            }}
            title={t("lore.detail.moreActions", { defaultValue: "更多操作" })}
            aria-label={t("lore.detail.moreActions", { defaultValue: "更多操作" })}
          >
            <MoreHorizontal size={15} strokeWidth={1.8} />
          </button>
        </div>
      </header>
    </>
  );
}
