import { useTranslation } from "react-i18next";
import { useAppStore } from "../../stores/appStore";
import { useBookmarkStore } from "../../stores/bookmarkStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { useEditorStore } from "../../stores/editorStore";
import { clearTarget, markTargetEnd, markTargetStart } from "../../lib/editor/aiTarget";
import { MOD_KEY } from "../../lib/platform";
import { docKindOf, isTextKind } from "../../lib/fs/docKind";
import styles from "./EditorBottomStrip.module.css";

interface Props {
  paragraph?: number;
  sentence?: number;
  refsCount?: number;
}

export function EditorBottomStrip({ paragraph, sentence, refsCount = 0 }: Props) {
  const { t } = useTranslation();
  const setShowCommandPalette = useAppStore((s) => s.setShowCommandPalette);
  const wordCount = useEditorStore((s) => s.wordCount);
  const activeFilePath = useProjectStore((s) => s.activeFilePath);
  const editorView = useEditorStore((s) => s.editorView);
  const aiTarget = useEditorStore((s) => s.aiTarget);
  const bookmarksOpen = useBookmarkStore((s) => s.open);
  const setBookmarksOpen = useBookmarkStore((s) => s.setOpen);
  const terms = useTerms();

  // Marking is the durable alternative to dragging: the range lives in editor
  // state, survives clicking into the AI panel, and is mapped through edits.
  const marked = aiTarget && aiTarget.to !== null ? aiTarget.to - aiTarget.from : null;
  const pending = !!aiTarget && aiTarget.to === null;
  const isTextDoc = !!activeFilePath && isTextKind(docKindOf(activeFilePath));
  const readMinutes = Math.max(1, Math.ceil(wordCount / 400));

  return (
    <div className={styles.strip}>
      <span
        className={styles.markGroup}
        // Like the formatting toolbar, marker controls must leave the editor's
        // selection and focus intact. Refocusing an off-screen caret on the
        // next document click can otherwise move the viewport under the pointer.
        onMouseDown={(event) => {
          if (event.button === 0) event.preventDefault();
        }}
      >
        {editorView && (
          <>
            <button
              className={styles.markBtn}
              aria-label={t("editorStrip.markStart")}
              onClick={() => markTargetStart(editorView)}
              title={t("editorStrip.markStartHint", {
                defaultValue: "在光标处标记 AI 选区的开头（{{mod}}+Shift+[）",
                mod: MOD_KEY,
              })}
            >
              <span aria-hidden="true">⟦</span>
              <span className={styles.markLabel}>{t("editorStrip.markStart", { defaultValue: "标记开头" })}</span>
            </button>
            <button
              className={styles.markBtn}
              aria-label={t("editorStrip.markEnd")}
              onClick={() => markTargetEnd(editorView)}
              title={t("editorStrip.markEndHint", {
                defaultValue: "在光标处标记 AI 选区的结尾（{{mod}}+Shift+]）",
                mod: MOD_KEY,
              })}
            >
              <span className={styles.markLabel}>{t("editorStrip.markEnd", { defaultValue: "标记结尾" })}</span>
              <span aria-hidden="true">⟧</span>
            </button>
            {marked !== null && (
              <span className={styles.markState}>
                {t("editorStrip.markCount", { defaultValue: "AI 选区 · 已选 {{chars}} 字", chars: marked })}
              </span>
            )}
            {pending && (
              <span className={`${styles.markState} ${styles.markStatePending}`}>
                {t("editorStrip.markPending", { defaultValue: "待标记结尾" })}
              </span>
            )}
            {aiTarget && (
              <button
                className={styles.markClear}
                onClick={() => clearTarget(editorView)}
                title={t("editorStrip.markClearHint", {
                  defaultValue: "清除 AI 选区（{{mod}}+Shift+\\）",
                  mod: MOD_KEY,
                })}
                aria-label={t("editorStrip.markClear", { defaultValue: "清除" })}
              >
                ×
              </button>
            )}
          </>
        )}
        {paragraph !== undefined && sentence !== undefined
          ? t("editorStrip.paragraph", { p: paragraph, s: sentence })
          : ""}
      </span>
      <span className={styles.right}>
        {/* Same rule as the title bar's 字数: the count belongs to the editor
            buffer, which keeps the last document while an image (or anything
            unreadable) is on screen — so it drops out rather than report that
            document's length under another file. */}
        {isTextDoc && (
          <>
            <span className={styles.total}>
              {t("editorStrip.totalPrefix")}
              <span className={styles.value}>{wordCount.toLocaleString()}</span>
              {t("editorStrip.totalSuffix")}
            </span>
            <span className={styles.readTime}>
              {t("editorStrip.readTime", { defaultValue: "约 {{min}} 分钟", min: readMinutes })}
            </span>
          </>
        )}
        <button
          type="button"
          className={styles.refs}
          onClick={() => setBookmarksOpen(!bookmarksOpen)}
          title={t("editorStrip.toggleRefsTitle", { defaultValue: "打开或收起右侧书签栏" })}
        >
          {t("editorStrip.refsPrefix")}
          <span className={styles.value}>{refsCount}</span>
          {" "}{terms.entries}
        </button>
        <button type="button" className={styles.summon} onClick={() => setShowCommandPalette(true)}>
          {t("editorStrip.summon", { mod: MOD_KEY })}
        </button>
      </span>
    </div>
  );
}
