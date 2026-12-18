import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles } from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { editorViewport, useEditorStore } from "../../stores/editorStore";
import { canSplitEditor, effectiveViewMode } from "../../lib/editor/layout";
import { matchEntitiesInText } from "../../lib/lore";
import { loadIntoEditor } from "../../stores/openDocument";
import { CodeEditor } from "../editor/CodeEditor";
import { EditorScrollNav } from "../editor/EditorScrollNav";
import { Preview } from "../editor/Preview";
import { ImagePreview } from "../editor/ImagePreview";
import { HtmlPreview } from "../editor/HtmlPreview";
import { EditorBottomStrip } from "./EditorBottomStrip";
import { DocHeader } from "./DocHeader";
import { WriteBookmarksDock } from "./WriteBookmarksDock";
import { FileNotice } from "./FileNotice";
import { MOD_KEY } from "../../lib/platform";
import { docKindOf, fileNoticeReason, isTextKind, isViewOnlyKind } from "../../lib/fs/docKind";
import { afterViewportRestore } from "../../lib/editor/viewport";
import { linkScrollers } from "../../lib/editor/scrollSync";
import { editorScrollMap, previewScrollMap } from "../../lib/editor/scrollAnchors";
import styles from "./EditorArea.module.css";
import { dirName, isSamePath } from "../../lib/paths";

const PdfPreview = lazy(() => import("../editor/PdfPreview"));

const SlidesPreview = lazy(() => import("../editor/SlidesPreview"));

export function EditorArea() {
  const { t } = useTranslation();
  const { projectPath, activeFilePath } = useProjectStore();
  const { content, filePath, loadError, editorView, setContent } = useEditorStore();
  const viewMode = useEditorStore(effectiveViewMode);
  const areaRef = useRef<HTMLDivElement>(null);
  const [areaWidth, setAreaWidth] = useState(0);
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const measure = () => {
      const w = area.clientWidth;
      setAreaWidth(w);
      useEditorStore.getState().setCanSplit(canSplitEditor(w));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => {
      observer.disconnect();
      useEditorStore.getState().setCanSplit(false);
    };
  }, []);
  const setShowCommandPalette = useAppStore((s) => s.setShowCommandPalette);
  const loreIndex = useLoreStore((s) => s.index);
  const terms = useTerms();

  // What this pane *is* for the open file is decided by the same classifier
  // the title bar's document segment uses — by extension, before anything is
  // read (`lib/fs/docKind`).
  const kind = activeFilePath ? docKindOf(activeFilePath) : null;
  const isImage = kind === "image";
  // Third file kind: edited as text like markdown, but previewed in a
  // sandboxed iframe (HtmlPreview) instead of the markdown renderer.
  const isHtml = kind === "html";
  const isSlides = kind === "slides";
  // A picture is rendered and a .docx gets a page of its own; neither is read.
  const viewOnly = isViewOnlyKind(kind);

  const previewPaneRef = useRef<HTMLDivElement>(null);

  // Split view: keep editor and preview showing the same part of the document,
  // aligned by source line (data-line anchors on the preview side, CodeMirror
  // block geometry on the editor side — see lib/editor/scrollAnchors). Neither
  // pane is the scrolling element — CodeMirror scrolls on .cm-scroller inside
  // it, and the preview scrolls on its own root — so the link binds to those
  // two.
  //
  // The editor's scroller comes from `editorView.scrollDOM` rather than a
  // querySelector, and editorView is a dependency, because CodeEditor builds
  // the view in its own effect. Reaching into the DOM at one instant meant that
  // if the scroller wasn't there yet (or was later replaced) the effect hit its
  // early return, gave up silently, and never retried — nothing in the old
  // dependency list changes when a view appears. Keying on the view instead
  // makes the link rebuild exactly when its target does.
  useEffect(() => {
    // isHtml excluded: the preview there is an iframe whose inner scroll
    // position is out of the parent's reach — there is nothing to link.
    if (viewMode !== "split" || !activeFilePath || isImage || isHtml || isSlides) return;
    const editor = editorView?.scrollDOM;
    const preview = previewPaneRef.current?.querySelector<HTMLElement>("[data-preview-scroller]");
    if (!editorView || !editor || !preview) return;
    const link = () => linkScrollers(editor, preview, {
      mapA: editorScrollMap(editorView),
      mapB: previewScrollMap(preview),
    });
    const buffer = useEditorStore.getState();
    if (!editorViewport.editor(buffer, buffer.pendingJump) && !editorViewport.preview(buffer, buffer.pendingJump)) {
      return link();
    }
    // Restoration scrolls are not user scrolling. CodeMirror initially uses
    // estimated line heights, then corrects them in its measurement loop. Do
    // not send those intermediate positions through the other pane and back.
    return afterViewportRestore(editorView, link);
  }, [viewMode, activeFilePath, isImage, isHtml, isSlides, editorView]);

  // Load file when active path changes. View-only kinds are rendered directly
  // (see below), so we must NOT read them as text — that would fill the editor
  // with binary garbage and risk overwriting the file on autosave. The buffer
  // stays on the previous document meanwhile, on purpose (`WritingFocus`).
  useEffect(() => {
    if (activeFilePath && !viewOnly && !isSamePath(activeFilePath, filePath)) {
      void loadIntoEditor(activeFilePath);
    }
  }, [activeFilePath, viewOnly, filePath]);

  const [referencedEntities, setReferencedEntities] = useState<ReturnType<typeof matchEntitiesInText>>([]);
  const prevMatchCtxRef = useRef<{
    activeFilePath: string | null;
    filePath: string | null;
    kind: typeof kind;
    loreIndex: typeof loreIndex;
  } | null>(null);

  useEffect(() => {
    if (!activeFilePath || !isTextKind(kind) || !isSamePath(activeFilePath, filePath)) {
      prevMatchCtxRef.current = { activeFilePath, filePath, kind, loreIndex };
      setReferencedEntities([]);
      return;
    }
    const prev = prevMatchCtxRef.current;
    const contextChanged =
      !prev ||
      prev.activeFilePath !== activeFilePath ||
      prev.filePath !== filePath ||
      prev.kind !== kind ||
      prev.loreIndex !== loreIndex;
    prevMatchCtxRef.current = { activeFilePath, filePath, kind, loreIndex };
    if (contextChanged) {
      setReferencedEntities(matchEntitiesInText(content, loreIndex));
      return;
    }
    const timer = window.setTimeout(() => {
      setReferencedEntities(matchEntitiesInText(content, loreIndex));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [activeFilePath, filePath, kind, content, loreIndex]);

  const dockNarrow = areaWidth > 0 && areaWidth < (viewMode === "split" ? 1020 : 880);

  const renderMainBody = () => {
    if (!projectPath || !activeFilePath) {
      return (
        <div className={styles.empty}>
          <div className={styles.emptyInner}>
            <div className={styles.emptyEyebrow}>{terms.emptyEyebrow}</div>
            <h1 className={styles.emptyTitle}>{t("empty.firstLine")}</h1>
            <div className={styles.emptyOrnament}>{t("empty.ornament")}</div>
            <p className={styles.emptyHint}>{t("empty.hint1")}</p>
            <p className={styles.emptyHint}>{t("empty.hint2")}</p>

            <div className={styles.emptyCta}>
              <span className={styles.emptyCtaText}>{t("empty.dontKnow")}</span>
              <button
                className={styles.emptyCtaBtn}
                onClick={() => setShowCommandPalette(true)}
              >
                <Sparkles size={11} />
                {t("empty.letAi", { mod: MOD_KEY })}
              </button>
            </div>

            <div className={styles.tipGrid}>
              <div className={styles.tipCard}>
                <div className={styles.tipLabel}>{t("empty.tipCmdkLabel", { mod: MOD_KEY })}</div>
                <div className={styles.tipText}>{t("empty.tipCmdk")}</div>
              </div>
              <div className={styles.tipCard}>
                <div className={styles.tipLabel}>[[ 名 ]]</div>
                <div className={styles.tipText}>
                  {t("empty.tipBrackets", { entry: terms.entry, entries: terms.entries, kb: terms.kb })}
                </div>
              </div>
              <div className={styles.tipCard}>
                <div className={styles.tipLabel}>{t("empty.tipSaveLabel", { mod: MOD_KEY })}</div>
                <div className={styles.tipText}>{t("empty.tipSave")}</div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (kind === "convertible" && /\.pdf$/i.test(activeFilePath)) {
      return (
        <div className={styles.panes}>
          <Suspense fallback={<div role="status">{t("pdf.loading")}</div>}>
            <PdfPreview key={`${projectPath}:${activeFilePath}`} path={activeFilePath} />
          </Suspense>
        </div>
      );
    }

    if (isImage) {
      return (
        <div className={styles.panes}>
          <ImagePreview path={activeFilePath} />
        </div>
      );
    }

    // The file isn't in the buffer, and won't be. Render a non-editable page
    // instead of the CodeEditor — showing it with empty content would let the
    // very next keystroke autosave over whatever is actually on disk. Which page
    // depends on why (`fileNoticeReason`): a .docx was never read and offers
    // 转换文档; a binary the decoder refused is not a failure and retrying it is
    // pointless; permissions or an I/O fault is, and isn't.
    const failedRead = loadError && isSamePath(loadError.path, activeFilePath) ? loadError.message : null;
    const notice = kind && fileNoticeReason(kind, failedRead);
    if (notice) {
      return <FileNotice key={activeFilePath} path={activeFilePath} reason={notice} message={failedRead ?? undefined} />;
    }

    const showEditor = viewMode === "editor" || viewMode === "split";
    const showPreview = viewMode === "preview" || viewMode === "split";

    return (
      <div className={styles.panes}>
        {showEditor && (
          <div className={styles.editorPane}>
            <CodeEditor value={content} onChange={setContent} toolbar={!isHtml && !isSlides} />
            <EditorScrollNav />
          </div>
        )}
        {showPreview && (
          <div className={styles.previewPane} ref={previewPaneRef}>
            {isSlides
              ? <Suspense fallback={null}>{isSamePath(activeFilePath, filePath) && <SlidesPreview key={`${projectPath}:${activeFilePath}`} source={content} filePath={activeFilePath} projectPath={projectPath} />}</Suspense>
              : isHtml
              ? <HtmlPreview source={content} filePath={filePath} />
              : <Preview source={content} filePath={filePath} basePath={filePath ? dirName(filePath) : null} />}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={styles.area} ref={areaRef}>
      <DocHeader />
      <div className={styles.workspaceRow}>
        <div className={styles.mainSlot}>{renderMainBody()}</div>
        {projectPath && (
          <WriteBookmarksDock referencedEntities={referencedEntities} narrow={dockNarrow} />
        )}
      </div>
      <EditorBottomStrip refsCount={referencedEntities.length} />
    </div>
  );
}
