import { usePresentationExport } from "./usePresentationExport";
import { useState, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles, FolderOpen, ExternalLink, Trash2, X, Camera, Layers, ImageOff } from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  type CategoryId,
  type LoreEntity,
  collectionViews,
  entityCollections,
  categoryTypeName,
  facetSections,
  imageSections,
  indexCategories,
  slotCoverage,
  saveEntityMetaAndBody,
} from "../../lib/lore";
import {
  BUILTIN_PROFILES,
  categoryImageSlots,
  categoryLabel,
  findCategory,
  packsDeclaringCategory,
} from "../../lib/profile";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import { EMPTY_BOOKMARKS, useBookmarkStore } from "../../stores/bookmarkStore";
import { useAppStore } from "../../stores/appStore";
import { replaceLocation } from "../../stores/navStore";
import { readFile } from "../../lib/fs/fileio";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import { useImageDataUrl, useImageThumbnails } from "./useImageDataUrl";
import { useImeGuard, imeOwnsKey, type CompositionState } from "../../lib/ime";
import { isTranslateEnabled } from "../../lib/translate/flag";
import { hasOpenModal } from "../common/ModalShell";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { showToast } from "../common/Toast";
import { useNarrow } from "../common/useNarrow";
import { resolveCitation } from "../../lib/lore/citations";
import { MarkdownTextarea } from "../common/MarkdownTextarea";
import { MarkdownPreview } from "../common/MarkdownPreview";
import { CollectionAssignMenu } from "./collections/CollectionAssignMenu";
import { galleryFacetIndex } from "./FacetImageLinks";
import { LoreReadView, readViewAnchorCount } from "./LoreReadView";
import { ContextMenu, type ContextMenuEntry } from "../common/ContextMenu";
import { categoryColor } from "./catColor";
import styles from "./LoreDetail.module.css";
import { toPosixPath } from "../../lib/paths";
import { entryAvatar } from "./entryAvatar";
import { useGalleryActions } from "./useGalleryActions";
import { EntryDialogs } from "./EntryDialogs";
import { EntryLightbox } from "./EntryLightbox";
import { EntryActions } from "./EntryActions";
import { EntryGallery } from "./EntryGallery";
import { EntryInspector } from "./EntryInspector";

interface Props {
  entity: LoreEntity;
  onBack: () => void;
  /** Open directly in edit mode (used by the wall's card context menu). */
  initialEditing?: boolean;
  /** Optional wall hook to run LoreDetail's dirty-draft confirmation before leaving. */
  leaveGuardRef?: MutableRefObject<((proceed: () => void) => void) | null>;
}

export function LoreDetail({ entity: initialEntity, onBack, initialEditing = false, leaveGuardRef }: Props) {
  const presentationItems = usePresentationExport();
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const { setActiveFilePath, projectPath, workspace } = useProjectStore();
  const loreIndex = useLoreStore((s) => s.index);
  const scanProject = useLoreStore((s) => s.scanProject);
  const refreshEntity = useLoreStore((s) => s.refreshEntity);
  const deleteEntity = useLoreStore((s) => s.deleteEntity);
  const openDetail = useLoreStore((s) => s.openDetail);
  const detailMode = useLoreStore((s) => s.detailMode);
  const setDetailMode = useLoreStore((s) => s.setDetailMode);
  const setMainView = useAppStore((s) => s.setMainView);
  const terms = useTerms();
  const bookmarkKey = projectPath ? toPosixPath(projectPath).replace(/\/+$/, "") : "";
  const pinnedBookmarks = useBookmarkStore((s) => (bookmarkKey ? (s.byProject[bookmarkKey] ?? EMPTY_BOOKMARKS) : EMPTY_BOOKMARKS));
  const ensureBookmarks = useBookmarkStore((s) => s.ensureLoaded);
  const toggleBookmark = useBookmarkStore((s) => s.toggleBookmark);
  useEffect(() => {
    if (projectPath) ensureBookmarks(projectPath);
  }, [projectPath, ensureBookmarks]);
  const scope = useLoreStore((st) => st.scope);
  const collections = useProjectStore((st) => st.collections);
  const fileIntoCollections = useProjectStore((st) => st.fileIntoCollections);
  const [assignAnchor, setAssignAnchor] = useState<{ x: number; y: number } | null>(null);

  // Where the entity currently lives. Normally this is where it was opened
  // from, but saving an edit with a changed category moves the folder — the
  // scanner derives category from folder location — so we track it in state.
  const [loc, setLoc] = useState({ category: initialEntity.category, id: initialEntity.id });

  // After any mutation we re-scan, which produces fresh LoreEntity objects.
  // Re-derive the entity from the store on every render so the gallery picks
  // up new/edited/removed images without the parent having to re-pass props.
  const entity = useMemo<LoreEntity>(() => {
    const fresh = loreIndex[loc.category]?.find((e) => e.id === loc.id);
    return fresh ?? initialEntity;
  }, [loreIndex, loc, initialEntity]);

  // Bumped after replacing the avatar so the data URL re-reads even when the
  // file path stayed identical (same extension overwrite).
  const [avatarVersion, setAvatarVersion] = useState(0);
  const avatarUrl = useImageDataUrl(entity.avatarPath, avatarVersion);

  const [content, setContent] = useState<string>("");
  const [contentLoaded, setContentLoaded] = useState(false);
  const [contentLoadFailed, setContentLoadFailed] = useState(false);
  const [contentVersion, setContentVersion] = useState(0);
  const loadedPathRef = useRef<string | null>(null);
  const [showAiHub, setShowAiHub] = useState(false);
  const [showImprove, setShowImprove] = useState(false);
  const [showMetaImprove, setShowMetaImprove] = useState(false);
  const [showDictNormalize, setShowDictNormalize] = useState(false);
  // Facet form modal: { file: null } → create, { file } → edit/convert.
  const [showGroups, setShowGroups] = useState(false);
  const [facetModal, setFacetModal] = useState<{ file: string | null; slot?: string | null } | null>(null);
  const [showSplit, setShowSplit] = useState(false);
  // The hero's ⋯ button opens the secondary actions (open in editor / reveal /
  // delete) as a menu instead of a button row — 设计稿 03a's three-button hero.
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);

  // Previous/next entity in wall order, for the breadcrumb's pager. Uses the
  // same flattening as the wall so the ‹ › order matches what the author saw.
  // index/total (1-based) feed the read mode's 过渡行 「第 i / n 条」.
  const neighbors = useMemo(() => {
    const flat: LoreEntity[] = [];
    for (const c of indexCategories(loreIndex)) for (const e of (loreIndex[c.id] ?? [])) flat.push(e);
    const i = flat.findIndex((e) => e.dirPath === entity.dirPath);
    return {
      prev: i > 0 ? flat[i - 1] : null,
      next: i >= 0 && i < flat.length - 1 ? flat[i + 1] : null,
      index: i + 1,
      total: flat.length,
    };
  }, [loreIndex, entity.dirPath]);

  // Draft metadata + body for Editing Workbench, committed via saveEntityMetaAndBody.
  const [editingOverride, setEditingOverride] = useState(initialEditing);
  const isEditMode = detailMode === "manage" || editingOverride;
  const [dName, setDName] = useState(initialEntity.name);
  const [dAliases, setDAliases] = useState<string[]>(initialEntity.aliases);
  const [aliasInput, setAliasInput] = useState("");
  const [dCategory, setDCategory] = useState<CategoryId>(initialEntity.category);
  const [dSummary, setDSummary] = useState(initialEntity.summary);
  const [dDict, setDDict] = useState(initialEntity.dict === true);
  const [dBody, setDBody] = useState("");
  const [editBodyView, setEditBodyView] = useState<"editor" | "preview">("editor");
  const [tocOpen, setTocOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [compactPanelOpen, setCompactPanelOpen] = useState(false);
  const detailMainRef = useRef<HTMLDivElement>(null);
  const compact = useNarrow(detailMainRef, 850);
  const draftBaseRef = useRef<{
    dirPath: string;
    name: string;
    aliases: string[];
    category: CategoryId;
    summary: string;
    dict: boolean;
    body: string;
  } | null>(null);

  const [busy, setBusy] = useState(false);

  const [imagePurpose, setImagePurpose] = useState<"avatar" | "gallery" | null>(null);

  // Lightbox state: which gallery image to show at full size (index into
  // entity.images), or null when the lightbox is closed.
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const facetRows = useRef(new Map<string, HTMLDivElement>());
  const navigateToFacet = (file: string) => {
    const row = facetRows.current.get(file);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  };

  // 阅读模式「改完那节」的一次性淡染（设计稿 03c 屏 1d）：保存回调点名要闪的
  // 锚点，动画由 CSS 播一次，超时清掉以免模式切换回来时重播。管理台没有这个
  // 记号，所以只在阅读态点亮。
  const [flashId, setFlashId] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerFlash = (id: string) => {
    if (useLoreStore.getState().detailMode !== "read") return;
    if (flashTimer.current) clearTimeout(flashTimer.current);
    // 先置 null 再下一帧设回，否则连续两次保存同一节时 setFlashId 拿到相同值、
    // React 跳过重渲染，.flash 类从未离开元素，sectFlash 不重播——第二次保存
    // 静默无回执。同 ProvidersModelsPane.tsx 的 flashId 的既有处方。
    setFlashId(null);
    requestAnimationFrame(() => setFlashId(id));
    flashTimer.current = setTimeout(() => setFlashId(null), 1500);
  };
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);

  // Every close of the lightbox goes through the shell's animated close; the
  // fallback hard-close only runs if the ref is read before the shell mounts.
  const lightboxCloseRef = useRef<(() => void) | null>(null);
  const closeLightbox = () => (lightboxCloseRef.current ?? (() => setPreviewIndex(null)))();

  const moveLightbox = (direction: -1 | 1) => {
    const count = entity.images.length;
    if (count < 2) return;
    setPreviewIndex((index) => index === null ? null : (index + direction + count) % count);
  };

  useEffect(() => {
    setCompactPanelOpen(false);
  }, [entity.dirPath, isEditMode, compact]);

  // Keep draft synced to disk state on entity change / load when not locally dirty.
  const prevBase = draftBaseRef.current;
  const draftDirty = Boolean(
    contentLoaded &&
    !contentLoadFailed &&
    prevBase &&
    prevBase.dirPath === entity.dirPath &&
    (dName !== prevBase.name ||
      dCategory !== prevBase.category ||
      dSummary !== prevBase.summary ||
      dDict !== prevBase.dict ||
      dBody !== prevBase.body ||
      JSON.stringify(dAliases) !== JSON.stringify(prevBase.aliases)),
  );

  // Dirty-draft confirmation before navigating away or leaving edit mode.
  const [discardAsk, setDiscardAsk] = useState<{ action: () => void } | null>(null);
  const requestDiscard = (action: () => void) => {
    if (!draftDirty) {
      action();
      return;
    }
    setDiscardAsk({ action });
  };
  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = requestDiscard;
    return () => {
      if (leaveGuardRef.current === requestDiscard) leaveGuardRef.current = null;
    };
  });

  // Guard external initialEntity switches when mounted without a changing key.
  const prevInitialDirRef = useRef(initialEntity.dirPath);
  useEffect(() => {
    if (prevInitialDirRef.current === initialEntity.dirPath) return;
    const nextInitial = initialEntity;
    prevInitialDirRef.current = nextInitial.dirPath;
    requestDiscard(() => {
      setLoc({ category: nextInitial.category, id: nextInitial.id });
    });
  });

  useEffect(() => {
    if (!contentLoaded || contentLoadFailed) return;
    if (draftDirty && draftBaseRef.current?.dirPath === entity.dirPath) return;
    const base = {
      dirPath: entity.dirPath,
      name: entity.name,
      aliases: entity.aliases,
      category: entity.category,
      summary: entity.summary,
      dict: entity.dict === true,
      body: content,
    };
    draftBaseRef.current = base;
    setDName(base.name);
    setDAliases(base.aliases);
    setAliasInput("");
    setDCategory(base.category);
    setDSummary(base.summary);
    setDDict(base.dict);
    setDBody(base.body);
  }, [entity.dirPath, entity.name, entity.aliases, entity.category, entity.summary, entity.dict, content, contentLoaded, contentLoadFailed, draftDirty]);

  // R toggles Read Preview <-> Edit Workbench when no modal/input owns focus.
  const switchToRead = () => {
    requestDiscard(() => {
      if (contentLoaded && !contentLoadFailed) resetDraft();
      setEditingOverride(false);
      setDetailMode("read");
    });
  };
  const switchToReadRef = useRef(switchToRead);
  switchToReadRef.current = switchToRead;
  const switchToEdit = () => {
    setDetailMode("manage");
  };

  const anyOverlayOpen =
    showAiHub || showImprove || showMetaImprove || showDictNormalize ||
    facetModal !== null || showSplit || showGroups || imagePurpose !== null || moreMenu !== null ||
    assignAnchor !== null || previewIndex !== null || discardAsk !== null;
  useEffect(() => {
    if (anyOverlayOpen) return;
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onKey = (ev: KeyboardEvent) => {
      const app = useAppStore.getState();
      if (hasOpenModal() || app.showCommandPalette || app.showSettings || app.showProjectConfig) return;
      if (imeOwnsKey(ev, comp, performance.now())) return;
      if (ev.key === "Escape" && compact && compactPanelOpen) {
        ev.preventDefault();
        setCompactPanelOpen(false);
        return;
      }
      if (ev.key !== "r" && ev.key !== "R") return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      if (useLoreStore.getState().detailMode === "manage" || editingOverride) {
        switchToReadRef.current();
      } else {
        setDetailMode("manage");
      }
    };
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [anyOverlayOpen, compact, compactPanelOpen, editingOverride, setDetailMode, draftDirty]);

  // If the previewed image gets removed (delete) while the lightbox is open,
  // close it rather than render an out-of-bounds slide.
  useEffect(() => {
    if (previewIndex !== null && previewIndex >= entity.images.length) {
      setPreviewIndex(null);
    }
  }, [entity.images.length, previewIndex]);

  // Gallery rendering: data URLs (the `ai-writer-asset://` protocol is
  // unreliable on Windows drive-letter paths), at *thumbnail* tier — the grid
  // renders cards, and inlining every full-size picture held the whole gallery
  // as base64 in state. The hook keys on the path list, so the rescan after
  // every mutation (which rebuilds `entity.images` with fresh identity)
  // re-encodes nothing when no path actually changed — the exact failure mode
  // LoreWall's avatar loading was already written to avoid.
  const galleryPaths = useMemo(() => entity.images.map((img) => img.absPath), [entity.images]);
  const imageDataUrls = useImageThumbnails(galleryPaths, 480);
  const linkedFacets = useMemo(() => galleryFacetIndex(entity), [entity]);
  // Full resolution only for the open lightbox slide — that surface exists to
  // review pixels. Falls back to the thumbnail while the full read is landing.
  const lightboxPath = previewIndex !== null ? entity.images[previewIndex]?.absPath ?? null : null;
  const lightboxUrl = useImageDataUrl(lightboxPath);

  // Also keyed on `loreIndex`: the same "Edit → Save writes a stale body back"
  // hazard applies to an *agent* rewriting this entity's index.md while the
  // page is open, and only a rescan announces that. Re-reading during an edit
  // is safe — `dBody` is a separate draft, seeded from `content` once when edit
  // mode opens — and it is what makes the *next* edit start from the truth.
  useEffect(() => {
    const indexPath = `${entity.dirPath}/index.md`;
    // Only a genuine navigation clears these: they gate the Edit button and the
    // autoEdit effect below, so flipping them on every rescan would flicker the
    // button and could re-trip autoEdit mid-session.
    if (loadedPathRef.current !== indexPath) {
      loadedPathRef.current = indexPath;
      setContentLoaded(false);
      setContentLoadFailed(false);
    }
    // Now that this fires on every rescan, two reads can be in flight at once;
    // without the guard the slower (older) one wins and reinstates a stale body.
    let cancelled = false;
    readFile(indexPath)
      .then((rawFile) => {
        if (cancelled) return;
        const raw = rawFile.replace(/\r\n/g, "\n"); // CRLF-safe frontmatter match
        const m = raw.match(/^---\n[\s\S]*?\n---\n?/);
        setContent(m ? raw.slice(m[0].length) : raw);
        setContentLoadFailed(false);
      })
      .catch(() => {
        if (cancelled) return;
        setContent("");
        setContentLoadFailed(true);
      })
      .finally(() => { if (!cancelled) setContentLoaded(true); });
    return () => { cancelled = true; };
  }, [entity.dirPath, contentVersion, loreIndex]);

  const cat = findCategory(entity.category);
  const cols = entityCollections(entity);
  /** 每个集合各有多少条——右侧那个小数字。全项目的计数，不是这一条的。 */
  const collectionCounts = useMemo(
    () => new Map(collectionViews(loreIndex, collections).map((v) => [v.name, v.count])),
    [loreIndex, collections],
  );

  // ── The category's type schema, as this entry sees it (设计稿 03a 屏 19–23) ──
  // Facets grouped per slot, gallery grouped per image slot, and the coverage
  // note. All three are empty for a category with no schema — a user-defined
  // one, the `custom` bucket, or one whose pack is disabled — and then every
  // column renders the flat list it always did. That flat rendering *is* the
  // degraded presentation (屏 23); nothing here changes what gets injected.
  const sections = useMemo(() => facetSections(entity), [entity, workspace]);
  const imgSections = useMemo(() => imageSections(entity), [entity, workspace]);
  const coverage = useMemo(() => slotCoverage(entity), [entity, workspace]);
  const imageSlots = categoryImageSlots(entity.category);
  const typeName = categoryTypeName(entity.category, isZh);

  // An orphan category (no enabled pack declares it) whose type a *disabled*
  // pack would restore — the one case worth a banner, because it is the only one
  // where something was lost and one click brings it back. A category that
  // simply has no schema (user-defined, `custom`) gets no banner: nothing is
  // missing there. See lib/profile → packsDeclaringCategory.
  const customPacks = useProjectStore((s) => s.customPacks);
  const orphanPack = useMemo(() => {
    if (cat) return null;
    const candidates = [
      ...BUILTIN_PROFILES.map((b) => customPacks.find((c) => c.id === b.id) ?? b),
      ...customPacks.filter((c) => !BUILTIN_PROFILES.some((b) => b.id === c.id)),
    ];
    return packsDeclaringCategory(entity.category, candidates)[0] ?? null;
  }, [cat, customPacks, entity.category]);

  const enableOrphanPack = async () => {
    if (!orphanPack || busy) return;
    const store = useProjectStore.getState();
    const enabled = store.workspace.enabled.map((p) => p.id);
    if (enabled.includes(orphanPack.id)) return;
    await store.setPacks([...enabled, orphanPack.id]);
  };

  // Opening a file only sets the active path — the editor lives in the
  // "editor" main view, so switch back to it or the open is invisible.
  const openFileInEditor = (filename: string) => {
    setActiveFilePath(`${entity.dirPath}/${filename}`);
    setMainView("editor");
  };
  const openInEditor = () => openFileInEditor("index.md");
  const reveal = async () => {
    try {
      await revealItemInDir(entity.dirPath);
    } catch (e) {
      // 与这一面其余的失败同一个出口（window.alert）。
      console.error("[LoreDetail] reveal failed:", e);
      window.alert(`${t("fileTree.revealFailed", { name: entity.name })} ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleDelete = async () => {
    if (!projectPath || busy) return;
    if (!window.confirm(t("lore.panel.deleteConfirm", { name: entity.name }))) return;
    setBusy(true);
    try {
      await deleteEntity(projectPath, entity);
      onBack();
    } finally {
      setBusy(false);
    }
  };

  const { handleAvatarPick, handleAvatarRemove } = entryAvatar({
    projectPath, busy, setActive: (entry) => setBusy(!!entry),
    changed: () => setAvatarVersion((v) => v + 1),
  });

  const enterEditWorkbench = () => {
    if (contentLoadFailed) return;
    setDetailMode("manage");
  };

  const resetDraft = () => {
    draftBaseRef.current = {
      dirPath: entity.dirPath,
      name: entity.name,
      aliases: entity.aliases,
      category: entity.category,
      summary: entity.summary,
      dict: entity.dict === true,
      body: content,
    };
    setDName(entity.name);
    setDAliases(entity.aliases);
    setAliasInput("");
    setDCategory(entity.category);
    setDSummary(entity.summary);
    setDDict(entity.dict === true);
    setDBody(content);
  };

  const aliasIme = useImeGuard();
  const addDraftAlias = () => {
    const v = aliasInput.trim();
    if (v && !dAliases.includes(v)) setDAliases([...dAliases, v]);
    setAliasInput("");
  };

  const handleSaveEdit = async () => {
    if (!projectPath || busy || !dName.trim() || !contentLoaded || contentLoadFailed) return;
    setBusy(true);
    try {
      const savedName = dName.trim();
      const pendingAlias = aliasInput.trim();
      const rawAliases = pendingAlias && !dAliases.includes(pendingAlias) ? [...dAliases, pendingAlias] : dAliases;
      const savedAliases = rawAliases.map((a) => a.trim()).filter(Boolean);
      const savedSummary = dSummary.trim();
      const savedBody = dBody.trimStart();
      const moved = await saveEntityMetaAndBody(projectPath, entity, {
        name: savedName,
        aliases: savedAliases,
        category: dCategory,
        summary: savedSummary,
        dict: dDict,
      }, dBody);
      if (moved.dirPath === entity.dirPath) await refreshEntity(projectPath, moved);
      else {
        await scanProject(projectPath);
        useLoreStore.getState().markMutated();
      }
      setLoc({ category: moved.category, id: moved.id });
      replaceLocation(() => useLoreStore.getState().openDetail(moved.dirPath, editingOverride));
      draftBaseRef.current = {
        dirPath: moved.dirPath,
        name: savedName,
        aliases: savedAliases,
        category: dCategory,
        summary: savedSummary,
        dict: dDict,
        body: savedBody,
      };
      setDName(savedName);
      setDAliases(savedAliases);
      setAliasInput("");
      setDSummary(savedSummary);
      setContent(savedBody);
      setDBody(savedBody);
      triggerFlash("index");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  // Every caller of this changed something *inside* this entity's folder — a
  // picture, the cover, a facet file, a description — so one folder is
  // re-read rather than the whole knowledge base. Saving the edit form takes
  // the same path unless the save actually relocated the folder (a rename or
  // a category change), which is the one case the walk is for.
  const refresh = async () => {
    if (projectPath) await refreshEntity(projectPath, entity);
  };

  const { editingFile, handleSetCover, handleAiDesc, visionReady, aiDescFile, startEdit,
    handleRemove, editingDraft, setEditingDraft, editingSlot, setEditingSlot, commitEdit,
    cancelEdit, handleAddImages } = useGalleryActions({
    projectPath, busy, setBusy, entity, refresh, i18n, linkedFacets, t, isZh,
  });

  const previewImg = previewIndex !== null ? entity.images[previewIndex] : null;

  return (
    <div className={styles.detail}>
      <EntryDialogs
        entry={{ entity, projectPath, busy, content, refresh, setContentVersion, setAvatarVersion }}
        ai={{ showAiHub, setShowAiHub, showMetaImprove, setShowMetaImprove, showImprove,
          setShowImprove, showDictNormalize, setShowDictNormalize }}
        media={{ imagePurpose, setImagePurpose, imageDataUrls }}
        organize={{ showGroups, setShowGroups, facetModal, setFacetModal, triggerFlash, showSplit,
          setShowSplit }}
      />
      <EntryLightbox
        previewImg={previewImg}
        setPreviewIndex={setPreviewIndex}
        lightboxCloseRef={lightboxCloseRef}
        moveLightbox={moveLightbox}
        entity={entity}
        t={t}
        closeLightbox={closeLightbox}
        lightboxUrl={lightboxUrl}
        imageDataUrls={imageDataUrls}
        previewIndex={previewIndex}
        handleSetCover={handleSetCover}
        busy={busy}
      />

      {(() => {
        const readHasToc = contentLoaded
          ? readViewAnchorCount(entity, content, contentLoadFailed, contentLoaded) > 1
          : false;
        const showSideControl = isEditMode || readHasToc;
        const sideOpen = showSideControl && (compact ? compactPanelOpen : isEditMode ? inspectorOpen : tocOpen);
        const compactOverlayOpen = showSideControl && compact && compactPanelOpen;
        const toggleSide = () => {
          if (!showSideControl) return;
          if (compact) setCompactPanelOpen((v) => !v);
          else if (isEditMode) setInspectorOpen((v) => !v);
          else setTocOpen((v) => !v);
        };
        const resolvedCitations = (entity.refs ?? [])
          .map((target: string) => ({ target, resolved: resolveCitation(target, loreIndex) }))
          .filter((c): c is { target: string; resolved: LoreEntity } => c.resolved !== null && c.resolved.dirPath !== entity.dirPath);
        const sideLabel = isEditMode
          ? t("lore.detail.toggleInspector")
          : t("lore.read.toggleToc", { defaultValue: sideOpen ? "收起条目目录" : "展开条目目录" });

        return (
          <>
            <EntryActions
              entry={{ terms, entity, cat, neighbors, projectPath, pinnedBookmarks, toggleBookmark }}
              links={{ requestDiscard, onBack, openDetail }}
              edit={{ isEditMode, switchToRead, switchToEdit, draftDirty, resetDraft, busy, handleSaveEdit,
                dName, contentLoaded, contentLoadFailed }}
              display={{ setShowAiHub, showSideControl, sideOpen, toggleSide, sideLabel, setMoreMenu }}
            />

            <div ref={detailMainRef} className={styles.detailMain}>
              {compactOverlayOpen && (
                <button
                  type="button"
                  className={styles.sideScrim}
                  aria-label={t("common.close", { defaultValue: "关闭" })}
                  onClick={() => setCompactPanelOpen(false)}
                />
              )}

              {!isEditMode ? (
                <LoreReadView
                  key={entity.dirPath}
                  entity={entity}
                  indexBody={content}
                  indexLoaded={contentLoaded}
                  indexLoadFailed={contentLoadFailed}
                  onRetryIndex={() => setContentVersion((v) => v + 1)}
                  avatarUrl={avatarUrl}
                  imageDataUrls={imageDataUrls}
                  onEditEntity={enterEditWorkbench}
                  onEditFacet={(file) => setFacetModal({ file })}
                  onPreviewImage={setPreviewIndex}
                  onOpenManage={switchToEdit}
                  next={neighbors.next ? { name: neighbors.next.name, open: () => requestDiscard(() => openDetail(neighbors.next!.dirPath)) } : null}
                  position={neighbors.index > 0 ? { index: neighbors.index, total: neighbors.total } : null}
                  degraded={orphanPack !== null}
                  flashId={flashId}
                  showToc={sideOpen}
                  floatingToc={compactOverlayOpen}
                  onCloseToc={() => setCompactPanelOpen(false)}
                />
              ) : (
                <>
                  <div className={`${styles.paperScroll} with-scrollbar`} inert={compactOverlayOpen}>
                    {orphanPack && (
                      <div className={styles.degradedBar}>
                        <span className={styles.degradedDot} />
                        <span className={styles.degradedText}>
                          {t("lore.slot.degradedBanner", {
                            type: `${orphanPack.id}/${entity.category}`,
                            defaultValue: `这个条目的类型「${orphanPack.id}/${entity.category}」来自未启用的能力包 · 内容完好 · 启用后恢复分组`,
                          })}
                        </span>
                        <span className={styles.spacer} />
                        <button type="button" className={styles.degradedBtn} onClick={() => void enableOrphanPack()} disabled={busy}>
                          {t("lore.slot.enablePack", { pack: orphanPack.id, defaultValue: `启用 ${orphanPack.id}` })}
                        </button>
                      </div>
                    )}

                    <div className={styles.paper}>
                      <header className={styles.paperHero}>
                        <div className={styles.heroAvatarBox}>
                          {avatarUrl ? (
                            <img src={avatarUrl} alt={entity.name} className={styles.heroAvatarImg} />
                          ) : (
                            <div className={styles.heroAvatarFallback} style={{ background: categoryColor(dCategory) }}>
                              {(dName || entity.name).charAt(0)}
                            </div>
                          )}
                          <div className={styles.avatarOverlay}>
                            <button
                              type="button"
                              className={styles.avatarAction}
                              onClick={() => setImagePurpose("avatar")}
                              disabled={busy || !projectPath}
                              title={t("lore.avatarGen.title")}
                              aria-label={t("lore.avatarGen.title")}
                            >
                              <Sparkles size={13} strokeWidth={1.8} />
                            </button>
                            <button
                              type="button"
                              className={styles.avatarAction}
                              onClick={() => handleAvatarPick(entity)}
                              disabled={busy}
                              title={t("lore.wall.changeAvatar", { defaultValue: "更换头像" })}
                            >
                              <Camera size={13} strokeWidth={1.8} />
                            </button>
                            {entity.avatarPath && (
                              <button
                                type="button"
                                className={styles.avatarAction}
                                onClick={() => handleAvatarRemove(entity)}
                                disabled={busy}
                                title={t("lore.wall.removeAvatar")}
                              >
                                <ImageOff size={13} strokeWidth={1.8} />
                              </button>
                            )}
                          </div>
                        </div>
                        <div className={styles.heroTitleCol}>
                          <input
                            type="text"
                            className={styles.titleInput}
                            value={dName}
                            onChange={(e) => setDName(e.target.value)}
                            disabled={!contentLoaded || contentLoadFailed}
                            placeholder={t("lore.form.namePlaceholder", { defaultValue: "未命名条目" })}
                            aria-label={t("lore.detail.fieldName", { defaultValue: isZh ? "名称" : "Name" })}
                          />
                          <div className={styles.heroMeta}>
                            <span>{cat ? categoryLabel(cat, isZh) : dCategory}</span>
                            {typeName && <span>· {typeName}</span>}
                            <span className={styles.heroId}>· id: {entity.id}</span>
                          </div>
                        </div>
                      </header>

                      <div className={styles.aliasesBlock}>
                        <span className={styles.fieldLabel}>
                          {t("lore.detail.fieldAliases", { defaultValue: isZh ? "别名与触发词" : "Aliases" })}
                        </span>
                        <div className={styles.aliasChips}>
                          {dAliases.map((a, i) => (
                            <span key={`${a}-${i}`} className={styles.chipTag}>
                              <span>{a}</span>
                              <button
                                type="button"
                                className={styles.chipRemove}
                                disabled={!contentLoaded || contentLoadFailed}
                                onClick={() => setDAliases(dAliases.filter((_, x) => x !== i))}
                                title={t("lore.detail.removeAlias", { defaultValue: isZh ? "移除" : "Remove" })}
                              >
                                <X size={10} />
                              </button>
                            </span>
                          ))}
                          <input
                            type="text"
                            className={styles.aliasInlineInput}
                            value={aliasInput}
                            onChange={(e) => setAliasInput(e.target.value)}
                            {...aliasIme.imeProps}
                            onBlur={addDraftAlias}
                            onKeyDown={(e) => {
                              if (aliasIme.isComposing(e)) return;
                              if (e.key === "Enter") { e.preventDefault(); addDraftAlias(); }
                            }}
                            disabled={!contentLoaded || contentLoadFailed}
                            placeholder={t("lore.detail.aliasPlaceholder", { defaultValue: isZh ? "+ 添加别名（回车）" : "+ Add alias (Enter)" })}
                          />
                        </div>
                      </div>

                      <div className={styles.fieldBlock}>
                        <div className={styles.fieldHeadRow}>
                          <label className={styles.fieldLabel}>
                            {t("lore.detail.fieldSummary", { defaultValue: isZh ? "概要" : "Summary" })}
                          </label>
                          <span className={styles.fieldHint}>{t("lore.detail.summaryHint")}</span>
                        </div>
                        <MarkdownTextarea
                          className={styles.summaryTextarea}
                          rows={2}
                          value={dSummary}
                          onChange={(e) => setDSummary(e.target.value)}
                          disabled={!contentLoaded || contentLoadFailed}
                          placeholder={t("lore.detail.summaryEmpty", { defaultValue: "一句话概括，命中即注入上下文…" })}
                        />
                      </div>

                      <div className={styles.fieldBlock}>
                        <div className={styles.fieldHeadRow}>
                          <label className={styles.fieldLabel}>
                            {t("lore.detail.fieldBody", { defaultValue: isZh ? "条目正文 · Markdown" : "Body · Markdown" })}
                          </label>
                          <span className={styles.bodyCount}>
                            {dBody.length} {isZh ? "字" : "ch"} ≈ {estimateTextTokens(dBody)} tokens
                          </span>
                          <div className={styles.editViewToggle}>
                            {(["editor", "preview"] as const).map((v) => (
                              <button
                                key={v}
                                type="button"
                                className={`${styles.editViewBtn} ${editBodyView === v ? styles.editViewBtnActive : ""}`}
                                onClick={() => setEditBodyView(v)}
                              >
                                {t(`editor.viewMode.${v}`)}
                              </button>
                            ))}
                          </div>
                        </div>
                        {contentLoadFailed ? (
                          <div className={styles.loadErrorBox}>
                            <span>{t("lore.detail.loadError", { defaultValue: "内容读取失败，磁盘上的文件未被改动" })}</span>
                            <button type="button" className={styles.actionBtn} onClick={() => setContentVersion((v) => v + 1)}>
                              {t("common.retry", { defaultValue: "重试" })}
                            </button>
                          </div>
                        ) : editBodyView === "editor" ? (
                          <MarkdownTextarea
                            className={styles.bodyTextarea}
                            rows={8}
                            value={dBody}
                            disabled={!contentLoaded}
                            onChange={(e) => setDBody(e.target.value)}
                            spellCheck={false}
                            placeholder={t("lore.detail.noContent")}
                          />
                        ) : dBody.trim() ? (
                          <MarkdownPreview source={dBody} basePath={entity.dirPath} className={styles.bodyPreview} />
                        ) : (
                          <div className={`${styles.bodyPreview} ${styles.bodyPreviewEmpty}`}>
                            {t("lore.facet.previewEmpty", { defaultValue: "暂无内容" })}
                          </div>
                        )}
                        {isTranslateEnabled() && (
                          <label className={styles.dictCheck}>
                            <input
                              type="checkbox"
                              checked={dDict}
                              disabled={!contentLoaded || contentLoadFailed}
                              onChange={(e) => setDDict(e.target.checked)}
                            />
                            <span>
                              {t("lore.detail.dictHint", {
                                defaultValue: isZh
                                  ? "作为日中翻译术语表：正文一行一条「原文->译文 #备注」"
                                  : "JA→ZH glossary source: one 原文->译文 #note per body line",
                              })}
                            </span>
                          </label>
                        )}
                      </div>

                      <EntryGallery
                        gallery={{ entity, projectPath, imageDataUrls, setPreviewIndex, imageSlots, imgSections }}
                        edit={{ editingFile, editingDraft, setEditingDraft, editingSlot, setEditingSlot, startEdit,
                          commitEdit, cancelEdit }}
                        actions={{ handleSetCover, handleAiDesc, handleRemove, handleAddImages, setImagePurpose }}
                        state={{ busy, visionReady, aiDescFile }}
                        facets={{ linkedFacets, navigateToFacet }}
                      />
                    </div>
                  </div>

                  {sideOpen && (
                    <EntryInspector
                      entry={{ entity, refresh, contentLoaded, contentLoadFailed, dCategory, setDCategory, coverage }}
                      actions={{ busy, setBusy, openInEditor, reveal, requestDiscard, openDetail, setShowSplit }}
                      facets={{ facetRows, setFacetModal, openFileInEditor, imageDataUrls, setPreviewIndex, sections }}
                      groups={{ cols, setAssignAnchor, collections, collectionCounts, fileIntoCollections, scope,
                        setShowGroups }}
                      view={{ compact, resolvedCitations }}
                    />
                  )}
                </>
              )}
            </div>
          </>
        );
      })()}

      {/* 分支之外：⋯ 菜单从 subbar 打开，阅读/编辑两态都要能用 */}
      {moreMenu && (
        <ContextMenu
          x={moreMenu.x}
          y={moreMenu.y}
          items={([
            { kind: "item", icon: <Sparkles size={13} />, label: t("lore.avatarGen.title"),
              disabled: busy || !projectPath, action: () => setImagePurpose("avatar") },
            { kind: "item", icon: <Layers size={13} />, label: t("lore.detail.splitEntry", { defaultValue: "拆分条目" }),
              action: () => setShowSplit(true) },
            { kind: "item", icon: <Layers size={13} />, label: t("lore.stateGroups.manage"),
              action: () => setShowGroups(true) },
            { kind: "divider" },
            ...presentationItems(entity, busy),
            { kind: "divider" },
            { kind: "item", icon: <ExternalLink size={13} />, label: t("lore.detail.openInEditor", { defaultValue: "在编辑器中打开" }),
              action: openInEditor },
            { kind: "item", icon: <FolderOpen size={13} />, label: t("lore.panel.showInBrowser"),
              action: () => void reveal() },
            { kind: "divider" },
            { kind: "item", icon: <Trash2 size={13} />, label: t("lore.panel.deleteEntity"), danger: true,
              action: () => void handleDelete() },
          ] satisfies ContextMenuEntry[])}
          onClose={() => setMoreMenu(null)}
        />
      )}

      {assignAnchor && (
        <CollectionAssignMenu
          index={loreIndex}
          declared={collections}
          entities={[entity]}
          mode="single"
          anchor={assignAnchor}
          onCommit={(add, remove) => void fileIntoCollections([entity], add, remove)}
          onClose={() => setAssignAnchor(null)}
        />
      )}

      {discardAsk && (
        <ConfirmDialog
          title={t("common.unsavedTitle", { defaultValue: "未保存的更改" })}
          message={t("common.unsavedConfirm", { defaultValue: "有未保存的修改，确认丢弃并离开？" })}
          confirmLabel={t("common.discard", { defaultValue: "丢弃" })}
          danger
          onConfirm={() => {
            const action = discardAsk.action;
            setDiscardAsk(null);
            action();
          }}
          onClose={() => setDiscardAsk(null)}
        />
      )}
    </div>
  );
}
