import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Pin, PinOff, X, ZoomIn, ZoomOut } from "lucide-react";
import { renderMarkdown } from "../../lib/fs/markdown";
import { useAppStore } from "../../stores/appStore";
import {
  formatPreviewZoom,
  PREVIEW_ZOOM_DEFAULT,
  PREVIEW_ZOOM_MAX,
  PREVIEW_ZOOM_MIN,
} from "../../lib/editor/previewZoom";
import { imageToDataUrl } from "../../lib/fs/images";
import { resolveLinkPath } from "../../lib/paths";
import { annotateCitations, CITE_ATTR, resolveCitation } from "../../lib/lore/citations";
import type { LoreEntity } from "../../lib/lore";
import { categoryLabel, findCategory } from "../../lib/profile";
import { categoryColor } from "../lore/catColor";
import { EMPTY_BOOKMARKS, useBookmarkStore } from "../../stores/bookmarkStore";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore } from "../../stores/projectStore";
import { MD_BODY_CLASS } from "../../lib/theme/markdownThemes";
import { useScheme } from "../../lib/theme/scheme";
import { editorViewport, useEditorStore } from "../../stores/editorStore";
import { hasOpenModal } from "../common/ModalShell";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import styles from "./Preview.module.css";

interface Props {
  source: string;
  /** Actual buffer identity; basePath cannot distinguish sibling documents. */
  filePath?: string | null;
  /** Directory of the source file, used to resolve relative image links. */
  basePath?: string | null;
}

/**
 * How long typing must pause before the preview rebuilds. Same idea as
 * HtmlPreview's REBUILD_DEBOUNCE_MS: a full markdown-it parse (linkify +
 * typographer + KaTeX) plus an innerHTML swap of the whole document is fine
 * once, but per keystroke it scales with document length — a novel chapter
 * froze the editor for the parse on every character. Slightly shorter than
 * the HTML pane's 400ms since nothing here restarts scripts.
 */
const TYPING_DEBOUNCE_MS = 300;

export function Preview({ source, basePath, filePath = null }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const ref = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const peekRef = useRef<HTMLDivElement>(null);
  const lastScroll = useRef({ top: 0, left: 0 });
  const viewportRevision = useEditorStore((s) => s.viewportRevision);
  const renderedDocument = useRef({ filePath, content: source, viewportRevision });
  const zoom = useAppStore((s) => s.previewZoom);
  const setZoom = useAppStore((s) => s.setPreviewZoom);
  const stepZoom = useAppStore((s) => s.stepPreviewZoom);
  const projectPath = useProjectStore((s) => s.projectPath);
  useProjectStore((s) => s.workspace);
  const projectKey = projectPath ? projectPath.replace(/\\/g, "/").replace(/\/+$/, "") : "";
  const pinnedPaths = useBookmarkStore((s) => (projectKey ? (s.byProject[projectKey] ?? EMPTY_BOOKMARKS) : EMPTY_BOOKMARKS));
  const [peek, setPeek] = useState<{ entity: LoreEntity; left: number; top: number } | null>(null);
  // Mermaid bakes a palette into each rendered SVG, so a theme switch has to
  // rebuild the diagrams; the rest of the page follows the tokens on its own.
  const uiScheme = useScheme();
  const contentMode = useAppStore((s) => s.contentMode);
  const scheme = contentMode === "light" || contentMode === "dark" ? contentMode : uiScheme;

  // ⌘/Ctrl + wheel over the page, the gesture every reader already knows.
  //
  // A native listener with `passive: false` rather than React's `onWheel`:
  // React registers wheel handlers on the root as passive, so `preventDefault`
  // there is ignored — and without it the webview runs its own page zoom on
  // top of ours, scaling the whole app chrome along with the manuscript.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      useAppStore.getState().stepPreviewZoom(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    setPeek(null);
  }, [filePath]);

  const overlayOpen = useAppStore((s) => s.showSettings || s.showCommandPalette || s.showProjectConfig);
  useEffect(() => {
    if (overlayOpen) setPeek(null);
  }, [overlayOpen]);

  useEffect(() => {
    if (!peek) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (peekRef.current?.contains(target) || target?.closest?.(`[${CITE_ATTR}]`)) return;
      setPeek(null);
    };
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (hasOpenModal() || useAppStore.getState().showCommandPalette || useAppStore.getState().showSettings) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      e.stopPropagation();
      setPeek(null);
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [peek]);

  const onPreviewClick = (event: MouseEvent<HTMLDivElement>) => {
    const el = (event.target as HTMLElement | null)?.closest?.(`[${CITE_ATTR}]`) as HTMLElement | null;
    if (!el) return;
    const target = el.getAttribute(CITE_ATTR) ?? "";
    const entity = resolveCitation(target, useLoreStore.getState().index);
    if (!entity) return;
    event.stopPropagation();
    const r = el.getBoundingClientRect();
    const width = Math.min(308, window.innerWidth - 24);
    const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12));
    const top = Math.min(window.innerHeight - 190, r.bottom + 8);
    setPeek((cur) => (cur?.entity.dirPath === entity.dirPath ? null : { entity, left, top }));
  };

  // The source the DOM currently shows. Trails `source` by the debounce while
  // the author types; a *different document* (buffer identity change) applies at once
  // so the old document's text is never resolved against the new folder.
  const [shown, setShown] = useState(source);
  const documentKey = `${viewportRevision}:${filePath ?? basePath ?? ""}`;
  const [prevDocument, setPrevDocument] = useState(documentKey);
  if (prevDocument !== documentKey) {
    setPrevDocument(documentKey);
    setShown(source);
  }
  useEffect(() => {
    if (shown === source) return;
    const id = window.setTimeout(() => setShown(source), TYPING_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [source, shown]);
  /**
   * Decoded pictures, by absolute path — the value once it has landed, or the
   * in-flight read that will produce it.
   *
   * This effect re-runs on **every debounced rebuild** in split view (the whole
   * DOM is rebuilt from `shown`), so without a cache each rebuild meant
   * re-reading every illustration off disk and base64-encoding it again, and
   * each rebuilt `<img>` showed a broken icon until that landed — an
   * illustrated chapter visibly flickered as you wrote in it. A hit is applied
   * synchronously, before the browser ever paints the new element.
   */
  const decoded = useRef(new Map<string, string | Promise<string>>());

  // Another document is another neighbourhood of files; keeping the old one's
  // decoded pictures would just be megabytes nobody is going to ask for.
  useEffect(() => { decoded.current.clear(); }, [basePath]);

  useEffect(() => {
    if (!ref.current) return;
    const previous = renderedDocument.current;
    if (scrollerRef.current && (previous.filePath !== filePath || previous.viewportRevision !== viewportRevision)) {
      scrollerRef.current.scrollTop = 0;
      scrollerRef.current.scrollLeft = 0;
      lastScroll.current = { top: 0, left: 0 };
    }
    renderedDocument.current = { filePath, content: shown, viewportRevision };
    // lineAnchors: the data-line stamps EditorArea's split-view scroll link
    // aligns on. Harmless when the pane is shown alone, and always stamping
    // keeps the rendered DOM identical between preview and split mode.
    ref.current.innerHTML = renderMarkdown(shown, { lineAnchors: true });

    // Mark lore citations that don't resolve against the current index — the
    // visible half of the grounding audit (click navigation is app-global).
    annotateCitations(ref.current, useLoreStore.getState().index);

    // Resolve local image links into inline data URLs. The webview can't load
    // file paths directly (CSP + the base URL isn't the document's folder), so
    // for every relative/local <img> we read the referenced file relative to the
    // markdown file and inline it — same approach ImagePreview uses.
    if (basePath) {
      ref.current.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
        const raw = img.getAttribute("src") ?? "";
        if (!raw || /^(https?:|data:|blob:|ai-writer-asset:)/i.test(raw)) return;
        // Shared with the exporter (lib/paths) rather than decoded here: this
        // used `decodeURI`, which leaves reserved characters escaped, so a
        // document titled "第1章 & 终局" looked for a folder with a literal
        // "%26" in it and showed none of its illustrations — while the same
        // document exported fine.
        const abs = resolveLinkPath(basePath, raw);

        const hit = decoded.current.get(abs);
        if (typeof hit === "string") { img.src = hit; return; }
        // The `src` the renderer wrote is a relative path this webview cannot
        // load. Drop it now, or the browser spends the wait showing its own
        // broken-image icon; the CSS marks the gap instead.
        img.removeAttribute("src");
        img.setAttribute("data-loading", "true");

        const pending = hit ?? imageToDataUrl(abs).then(({ dataUrl }) => {
          decoded.current.set(abs, dataUrl);
          return dataUrl;
        });
        if (!hit) decoded.current.set(abs, pending);
        pending
          .then((dataUrl) => { img.removeAttribute("data-loading"); img.src = dataUrl; })
          .catch(() => {
            // Forgotten rather than remembered as broken: the author is most
            // likely mid-way through typing the path, or about to create the
            // file, and a cached failure would outlive the fix.
            decoded.current.delete(abs);
            img.removeAttribute("data-loading");
            img.setAttribute("data-broken", "true");
          });
      });
    }

    // Lazy-render Mermaid blocks
    const mermaidBlocks = ref.current.querySelectorAll<HTMLElement>("code.language-mermaid");
    if (mermaidBlocks.length === 0) return;

    import("mermaid").then(({ default: mermaid }) => {
      // Follow the app's polarity so diagrams aren't dark-on-white in light
      // mode — the scheme, never the theme id (lib/theme/scheme).
      // securityLevel must stay "strict": "loose" permits raw HTML/click
      // handlers inside diagram labels, letting a malicious markdown file
      // inject script into the app webview.
      mermaid.initialize({ startOnLoad: false, theme: scheme === "light" ? "default" : "dark", securityLevel: "strict" });
      mermaidBlocks.forEach((block, i) => {
        const pre = block.parentElement;
        if (!pre) return;
        const def = block.textContent || "";
        const div = document.createElement("div");
        div.className = "mermaid";
        div.id = `mermaid-${Date.now()}-${i}`;
        pre.replaceWith(div);
        mermaid.render(div.id + "-svg", def).then(({ svg }) => {
          div.innerHTML = svg;
        });
      });
    });
    // `basePath` belongs here too: two documents in different folders can hold
    // identical text (a template, a duplicated draft), and without it the
    // second one would render the first one's pictures — or none at all.
  }, [shown, basePath, filePath, viewportRevision, scheme]);

  // React removes the preceding Sidebar before this cleanup. Reading scrollTop
  // here forces the now-wider preview to reflow and can clamp its position.
  // Save the last on-screen scroll instead, with the text actually rendered.
  useLayoutEffect(() => () => {
    editorViewport.savePreview(renderedDocument.current, lastScroll.current);
  }, []);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const page = ref.current;
    const doc = renderedDocument.current;
    const saved = editorViewport.preview(doc, useEditorStore.getState().pendingJump);
    if (!scroller || !page || !saved) return;
    let stopped = false;
    const restore = () => {
      // A new jump clears the snapshot, even if CodeEditor already consumed
      // pendingJump. Late image/diagram sizing must never undo that jump.
      if (stopped || editorViewport.preview(doc, useEditorStore.getState().pendingJump) !== saved) return;
      scroller.scrollTop = saved.top;
      scroller.scrollLeft = saved.left;
      lastScroll.current = { top: scroller.scrollTop, left: scroller.scrollLeft };
    };
    const stop = () => {
      stopped = true;
      // Retire it as well as stopping this effect: a later theme rebuild must
      // not reinstate the old position after the author has taken over.
      editorViewport.clearPreview();
      observer.disconnect();
    };
    const observer = new ResizeObserver(restore);
    observer.observe(page);
    restore();
    // Keep restoring as images / Mermaid settle, until the author takes over.
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("pointerdown", stop);
    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    return () => {
      observer.disconnect();
      window.removeEventListener("wheel", stop);
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [shown, filePath, viewportRevision, scheme]);

  // data-preview-scroller marks the element that actually scrolls (the one
  // carrying `overflow-y: auto` — no longer this component's root since the
  // zoom control moved outside it). EditorArea's split-view sync finds it by
  // this attribute rather than by firstElementChild, which is exactly why
  // adding that wrapper couldn't silently break scroll linking.
  //
  // The inner element holds the measure (max-width + auto margins) and the
  // markdown theme: themes set element margins outright, so centring each
  // rendered child individually would be a specificity fight the theme wins.
  return (
    // The wrapper exists so the zoom control can sit *outside* the scrolling
    // element: an absolutely positioned child of a scroller is placed against
    // its content, so the pill would drift away on the first scroll.
    <div className={styles.wrap}>
      <div
        className={styles.preview}
        data-md-surface
        data-preview-scroller
        ref={scrollerRef}
        onClick={onPreviewClick}
        onScroll={(event) => {
          lastScroll.current = { top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft };
        }}
        // Consumed by .page for both the scale and the max-width that cancels
        // it out — see Preview.module.css.
        style={{ "--preview-zoom": zoom } as CSSProperties}
      >
        <div ref={ref} data-document-base={basePath ?? undefined} className={`${styles.page} ${MD_BODY_CLASS}`} data-ai-selection />
      </div>
      {peek && createPortal(
        <div
          ref={peekRef}
          className={styles.peek}
          style={{ left: peek.left, top: peek.top }}
          role="dialog"
          aria-label={peek.entity.name}
        >
          <div className={styles.peekHead}>
            <span
              className={styles.peekDot}
              style={{ background: categoryColor(peek.entity.category) }}
              aria-hidden="true"
            />
            <strong className={styles.peekTitle}>{peek.entity.name}</strong>
            <span className={styles.peekCat}>
              {(() => {
                const cat = findCategory(peek.entity.category);
                return cat ? categoryLabel(cat, isZh) : peek.entity.category;
              })()}
            </span>
            <button
              type="button"
              className={styles.peekClose}
              onClick={() => setPeek(null)}
              aria-label={t("common.close")}
            >
              <X size={13} />
            </button>
          </div>
          {peek.entity.summary && <p className={styles.peekSummary}>{peek.entity.summary}</p>}
          <div className={styles.peekFoot}>
            {projectPath ? (
              <button
                type="button"
                className={styles.peekPin}
                onClick={() => useBookmarkStore.getState().toggleBookmark(projectPath, peek.entity.dirPath)}
              >
                {pinnedPaths.includes(peek.entity.dirPath) ? (
                  <>
                    <PinOff size={12} />
                    <span>{t("writeBookmarks.unpin")}</span>
                  </>
                ) : (
                  <>
                    <Pin size={12} />
                    <span>{t("writeBookmarks.pin")}</span>
                  </>
                )}
              </button>
            ) : <span />}
            <button
              type="button"
              className={styles.peekOpen}
              onClick={() => {
                useLoreStore.getState().openDetail(peek.entity.dirPath);
                useAppStore.getState().setMainView("lore-wall");
                setPeek(null);
              }}
            >
              <span>{t("writeBookmarks.openInKb")}</span>
              <ArrowUpRight size={12} />
            </button>
          </div>
        </div>,
        document.body,
      )}
      <div className={styles.zoom} role="group" aria-label={t("editor.zoom.label")}>
        <button
          type="button"
          className={styles.zoomBtn}
          onClick={() => stepZoom(-1)}
          disabled={zoom <= PREVIEW_ZOOM_MIN}
          title={t("editor.zoom.out")}
          aria-label={t("editor.zoom.out")}
        >
          <ZoomOut size={13} />
        </button>
        <button
          type="button"
          className={styles.zoomValue}
          onClick={() => setZoom(PREVIEW_ZOOM_DEFAULT)}
          disabled={zoom === PREVIEW_ZOOM_DEFAULT}
          title={t("editor.zoom.reset")}
        >
          {formatPreviewZoom(zoom)}
        </button>
        <button
          type="button"
          className={styles.zoomBtn}
          onClick={() => stepZoom(1)}
          disabled={zoom >= PREVIEW_ZOOM_MAX}
          title={t("editor.zoom.in")}
          aria-label={t("editor.zoom.in")}
        >
          <ZoomIn size={13} />
        </button>
      </div>
    </div>
  );
}
