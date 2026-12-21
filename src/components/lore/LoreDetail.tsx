import { usePresentationExport } from "./usePresentationExport";
import { useState, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft, ArrowUpRight, BookOpen, Bookmark, Sparkles, FolderOpen, ExternalLink, FileText,
  ListTree, Plus, Pencil, RotateCcw, Star, Trash2, Check, X, Camera, ChevronLeft, ChevronRight,
  Layers, MoreHorizontal, ImageOff, EyeOff, PanelRightClose, PanelRightOpen,
} from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  type CategoryId,
  type FacetBlock,
  type LoreEntity,
  type LoreFacet,
  type LoreImage,
  addLoreImage,
  buildFacetBlocks,
  setEntityCover,
  assignableCategories,
  collectionViews,
  entityCollections,
  inScope,
  categoryTypeName,
  facetSections,
  imageSections,
  indexCategories,
  slotCoverage,
  updateLoreImageDesc,
  updateLoreImageSlot,
  removeLoreImage,
  saveEntityMetaAndBody,
  clearEntityAvatar,
  setEntityAvatar,
} from "../../lib/lore";
import {
  BUILTIN_PROFILES,
  categoryImageSlots,
  categoryLabel,
  findCategory,
  packsDeclaringCategory,
  slotLabel,
} from "../../lib/profile";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import { EMPTY_BOOKMARKS, useBookmarkStore } from "../../stores/bookmarkStore";
import { connOptions } from "../../lib/ai/conn";
import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { useAppStore } from "../../stores/appStore";
import { replaceLocation } from "../../stores/navStore";
import { useAiStore } from "../../stores/aiStore";
import { loadApiKey } from "../../lib/keyStore";
import { chainCanSeeImages, resolveVisionConn } from "../../lib/agent/subagentModel";
import { describeLoreImage } from "../../lib/lore/vision";
import { publishLoreChanges } from "../../lib/lore/stateGroups";
import { readFile } from "../../lib/fs/fileio";
import { IMAGE_EXTENSIONS, readImageBytes } from "../../lib/fs/images";
import { imageForModel } from "../../lib/image/normalize";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import { useImageDataUrl, useImageThumbnails } from "./useImageDataUrl";
import { useImeGuard, imeOwnsKey, type CompositionState } from "../../lib/ime";
import { isTranslateEnabled } from "../../lib/translate/flag";
import { ModalShell, hasOpenModal } from "../common/ModalShell";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { showToast } from "../common/Toast";
import { useNarrow } from "../common/useNarrow";
import { resolveCitation } from "../../lib/lore/citations";
import { MarkdownTextarea } from "../common/MarkdownTextarea";
import { MarkdownPreview } from "../common/MarkdownPreview";
import { CollectionAssignMenu } from "./collections/CollectionAssignMenu";
import cs from "./collections/collections.module.css";
import { LoreImproveModal } from "./LoreImproveModal";
import { LoreMetaImproveModal } from "./LoreMetaImproveModal";
import { LoreDictNormalizeModal } from "./LoreDictNormalizeModal";
import { parseDictBody } from "../../lib/translate/glossary";
import { StateGroupModal } from "./StateGroupModal";
import { FacetEditModal } from "./FacetEditModal";
import { FacetImageThumbnails, GalleryFacetLinks, galleryFacetIndex } from "./FacetImageLinks";
import { LoreSplitModal } from "./LoreSplitModal";
import { EntityAiHubModal } from "./ai/EntityAiHubModal";
import { LoreReadView, readViewAnchorCount } from "./LoreReadView";
import { LoreImageGenerationModal } from "./ai/LoreAvatarModal";
import { ContextMenu, type ContextMenuEntry } from "../common/ContextMenu";
import { categoryColor } from "./catColor";
import { Select } from "../common/Select";
import styles from "./LoreDetail.module.css";
import { baseName, toPosixPath } from "../../lib/paths";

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

  // Gallery edit state
  const [editingFile, setEditingFile] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  /** Image slot picked in the open edit area (屏 22); null = 未归类. */
  const [editingSlot, setEditingSlot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // AI image description: which gallery file is being generated for (null =
  // idle). The output streams into the open edit area so the user reviews and
  // commits it through the normal save flow — nothing touches disk until then.
  const [aiDescFile, setAiDescFile] = useState<string | null>(null);
  const aiDescAbort = useRef<AbortController | null>(null);
  const models = useAiStore((s) => s.models);
  const modelGroups = useAiStore((s) => s.modelGroups);
  const providers = useAiStore((s) => s.providers);
  const activeModelId = useAiStore((s) => s.activeModelId);
  const subAgents = useAiStore((s) => s.subAgents);
  const visionReady = resolveModelSelection(activeModelId, chatModels(models), modelGroups)
    .some((model) => chainCanSeeImages(model, subAgents, models, modelGroups)) || chainCanSeeImages(undefined, subAgents, models, modelGroups);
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

  // Same flow as the wall cards: pick a local image, replace avatar.<ext>,
  // re-scan, then bump the version so the unchanged path still re-reads.
  const handleAvatarPick = async () => {
    if (!projectPath || busy) return;
    const picked = await openDialog({
      multiple: false,
      // `IMAGE_EXTENSIONS` rather than a list written out here: four pickers
      // each kept their own, no two the same, and adding a format meant
      // finding all four — the one that got missed would not error, it would
      // just quietly fail to offer the file.
      filters: [{ name: "Images", extensions: [...IMAGE_EXTENSIONS] }],
    });
    if (typeof picked !== "string") return;
    setBusy(true);
    try {
      const { bytes, ext } = await readImageBytes(picked);
      await setEntityAvatar(entity.dirPath, bytes, ext);
      await refreshEntity(projectPath, entity);
      setAvatarVersion((v) => v + 1);
    } finally {
      setBusy(false);
    }
  };

  // 在它之前头像只能换不能摘：作者设错一次就再也回不到「这条没有头像」，而卡片会
  // 一直挂着那张错的图。
  const handleAvatarRemove = async () => {
    if (!projectPath || busy) return;
    setBusy(true);
    try {
      await clearEntityAvatar(entity.dirPath);
      await refreshEntity(projectPath, entity);
      setAvatarVersion((v) => v + 1);
    } finally {
      setBusy(false);
    }
  };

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

  // 设为 / 取消档案头图（设计稿 03c 屏 1z/1f 的建议入口，落在 lightbox——
  // 两种看法都从这里放大图片，一个入口两处可达）。同一张再点一次即取消。
  const handleSetCover = async (file: string) => {
    if (!projectPath || busy) return;
    setBusy(true);
    try {
      await setEntityCover(entity, entity.cover === file ? null : file);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleAddImages = async (slot: string | null = null) => {
    if (busy) return;
    const picked = await openDialog({
      multiple: true,
      filters: [{ name: "Images", extensions: [...IMAGE_EXTENSIONS] }],
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    if (!paths.length) return;
    setBusy(true);
    try {
      for (const srcPath of paths) {
        const { bytes } = await readImageBytes(srcPath);
        const basename = baseName(srcPath) || "image";
        await addLoreImage(entity.dirPath, basename, bytes, "", slot);
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (file: string, desc: string) => {
    setEditingFile(file);
    setEditingDraft(desc);
    // The slot rides along in the same edit: 屏 22 gives a section a ＋ for new
    // pictures, but a gallery that predates the schema needs a way to classify
    // the images it already has, and this is the affordance that already exists.
    setEditingSlot(entity.images.find((i) => i.file === file)?.slot ?? null);
  };
  const cancelEdit = () => {
    aiDescAbort.current?.abort(); // also stops an in-flight AI description
    setEditingFile(null);
    setEditingDraft("");
    setEditingSlot(null);
  };
  const commitEdit = async () => {
    if (!editingFile || busy || aiDescFile) return;
    setBusy(true);
    try {
      await updateLoreImageDesc(entity.dirPath, editingFile, editingDraft);
      const before = entity.images.find((i) => i.file === editingFile)?.slot ?? null;
      if ((editingSlot ?? null) !== before) {
        await updateLoreImageSlot(entity.dirPath, editingFile, editingSlot);
      }
      await refresh();
      cancelEdit();
    } finally {
      setBusy(false);
    }
  };

  // Generate a textual description of one gallery image with the active
  // multimodal model or configured vision subagent. Streams into the edit area;
  // the user commits via the regular ✓ button, so a bad generation is just an X away.
  const handleAiDesc = async (img: LoreImage) => {
    if (busy || aiDescFile) return;
    const conn = await resolveVisionConn(models, providers, activeModelId, subAgents, loadApiKey, modelGroups);
    // Say why rather than doing nothing: the author just pressed a button that
    // the chain-level check said was available, so silence reads as a bug.
    if ("error" in conn) { window.alert(conn.error); return; }

    const ctrl = new AbortController();
    aiDescAbort.current = ctrl;
    setAiDescFile(img.file);
    startEdit(img.file, img.desc);
    try {
      // Always a fresh read of the file rather than the gallery map, which
      // now holds ~320px thumbnails: a vision model describing one of those
      // would miss exactly the details the description exists to capture.
      // `imageForModel` is not that — it leaves anything within the author's
      // ceiling untouched, and a gallery image past it could not have been
      // sent at all.
      const dataUrl = (await imageForModel(img.absPath)).dataUrl;
      const text = await describeLoreImage({
        dataUrl,
        entityName: entity.name,
        entitySummary: entity.summary,
        existingDesc: img.desc,
        language: i18n.language,
        ...connOptions(conn),
        signal: ctrl.signal,
        onProgress: (acc) => setEditingDraft(acc),
      });
      setEditingDraft(text);
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        window.alert(e instanceof Error ? e.message : String(e));
      }
    } finally {
      aiDescAbort.current = null;
      setAiDescFile(null);
    }
  };

  const handleRemove = async (file: string) => {
    if (busy) return;
    const image = entity.images.find((item) => item.file === file);
    if (!image) return;
    const facets = linkedFacets.get(file) ?? [];
    const question = t("lore.detail.removeConfirm", { file, defaultValue: `删除「${file}」？` });
    const impact = facets.length > 0 ? `\n\n${t("lore.facetImages.deleteImpact", { facets: facets.map((facet) => facet.title).join(isZh ? "、" : ", ") })}` : "";
    if (!window.confirm(question + impact)) return;
    setBusy(true);
    try {
      await removeLoreImage(entity.dirPath, file, image.id ?? null);
      if (editingFile === file) cancelEdit();
      await refresh();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteFacet = async (file: string, title: string) => {
    if (busy) return;
    if (!window.confirm(t("lore.facet.deleteConfirm", { title, defaultValue: `删除特征「${title}」？文件将从磁盘移除。` }))) return;
    setBusy(true);
    try {
      const expected = await readFile(`${entity.dirPath}/${file}`);
      await publishLoreChanges(entity.dirPath, [{ file, expected, content: null, remove: true }]);
      await refresh();
    } catch (e) {
      // Surface instead of leaving an unhandled rejection — the card staying
      // put after a confirmed delete needs an explanation.
      window.alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Facet cards + leftover plain attachments (non-facet, non-reserved mds).
  const facetFileSet = new Set(entity.facets.map((f) => f.file));
  const attachments = entity.mdFiles
    .filter((f) => f !== "index.md" && f !== "images.md" && !facetFileSet.has(f))
    .sort((a, b) => a.localeCompare(b));

  // 屏 15 lays the 特征 column out as loose rows with the mutual-exclusion
  // groups boxed together, so the flat facet list is folded into blocks: a
  // group takes the position of its first member and collects the rest,
  // highest priority first (only one of them ever injects).
  const facetBlocks = useMemo(() => buildFacetBlocks(entity.facets), [entity.facets]);

  const modeLabel = (mode: LoreFacet["mode"]) =>
    mode === "auto"
      ? t("lore.facet.modeAutoShort", { defaultValue: "自动" })
      : mode === "always"
        ? t("lore.facet.modeAlwaysShort", { defaultValue: "常驻" })
        : t("lore.facet.modeManualShort", { defaultValue: "手动" });
  const modeTitle = (mode: LoreFacet["mode"]) =>
    mode === "auto"
      ? t("lore.facet.modeAutoHint", { defaultValue: "主条目命中 + 出现任一触发词" })
      : mode === "always"
        ? t("lore.facet.modeAlwaysHint", { defaultValue: "主条目命中即注入" })
        : t("lore.facet.modeManualHint", { defaultValue: "仅在对话中手动引用时注入" });
  const MODE_CLASS: Record<LoreFacet["mode"], string> = {
    auto: styles.facetModeAuto,
    always: styles.facetModeAlways,
    manual: styles.facetModeManual,
  };

  /**
   * One gallery card. Extracted so the flat column and each image-slot section
   * (屏 22) render the identical card — the sections only decide the order and
   * the headings.
   */
  const renderImageCard = (img: LoreImage) => {
                const isEditing = editingFile === img.file;
                return (
                  <figure key={img.file} className={styles.galleryItem}>
                    <img
                      src={imageDataUrls[img.absPath] ?? ""}
                      alt={img.desc || img.file}
                      className={styles.galleryImg}
                      style={!imageDataUrls[img.absPath] ? { background: "var(--color-bg-surface)" } : undefined}
                      onClick={() => setPreviewIndex(entity.images.indexOf(img))}
                      title={t("lore.detail.previewImage", { defaultValue: "点击放大预览" })}
                    />
                    <figcaption className={styles.galleryCaption}>
                      <div className={styles.galleryFileRow}>
                        <span className={styles.galleryFile}>{img.file}</span>
                        <div className={styles.galleryActions}>
                          <button
                            className={`${styles.iconBtn} ${entity.cover === img.file ? styles.iconBtnAccent : ""}`}
                            onClick={() => void handleSetCover(img.file)}
                            disabled={busy}
                            title={entity.cover === img.file
                              ? t("lore.read.unsetCover", { defaultValue: "取消档案头图" })
                              : t("lore.read.setCover", { defaultValue: "设为档案头图" })}
                          >
                            <Star size={11} strokeWidth={1.8} fill={entity.cover === img.file ? "currentColor" : "none"} />
                          </button>
                          <button
                            className={styles.iconBtn}
                            onClick={() => handleAiDesc(img)}
                            disabled={busy || !visionReady || aiDescFile !== null}
                            title={visionReady
                              ? t("lore.detail.aiDesc", { defaultValue: "AI 生成描述" })
                              : t("lore.detail.aiDescNeedMultimodal", { defaultValue: "需要多模态模型 — 请在设置中选择支持图片输入的模型" })}
                          >
                            <Sparkles size={11} strokeWidth={1.8} />
                          </button>
                          {!isEditing && (
                            <button
                              className={styles.iconBtn}
                              onClick={() => startEdit(img.file, img.desc)}
                              disabled={busy}
                              title={t("lore.detail.editDesc", { defaultValue: "编辑描述" })}
                            >
                              <Pencil size={11} strokeWidth={1.8} />
                            </button>
                          )}
                          <button
                            className={styles.iconBtn}
                            onClick={() => handleRemove(img.file)}
                            disabled={busy}
                            title={t("lore.detail.removeImage", { defaultValue: "删除图片" })}
                          >
                            <Trash2 size={11} strokeWidth={1.8} />
                          </button>
                        </div>
                      </div>
                      {isEditing ? (
                        <div className={styles.editArea}>
                          <MarkdownTextarea
                            format={false}
                            className={styles.editTextarea}
                            value={editingDraft}
                            onChange={(e) => setEditingDraft(e.target.value)}
                            placeholder={t("lore.detail.descPlaceholder", { defaultValue: "一句话描述这张图片…" })}
                            autoFocus
                            rows={3}
                          />
                          {imageSlots.length > 0 && (
                            <div className={styles.imgSlotPick}>
                              <button
                                className={`${styles.imgSlotChip} ${editingSlot === null ? styles.imgSlotChipActive : ""}`}
                                onClick={() => setEditingSlot(null)}
                              >
                                {t("lore.slot.none", { defaultValue: "不归类" })}
                              </button>
                              {imageSlots.map((sl) => (
                                <button
                                  key={sl.id}
                                  className={`${styles.imgSlotChip} ${editingSlot === sl.id ? styles.imgSlotChipActive : ""}`}
                                  onClick={() => setEditingSlot(sl.id)}
                                  title={(isZh ? sl.hintZh : sl.hintEn) ?? undefined}
                                >
                                  {slotLabel(sl, isZh)}
                                </button>
                              ))}
                            </div>
                          )}
                          <div className={styles.editButtons}>
                            <button className={styles.iconBtnCommit} onClick={commitEdit} disabled={busy || aiDescFile !== null} title="保存">
                              <Check size={12} strokeWidth={2} />
                            </button>
                            <button className={styles.iconBtn} onClick={cancelEdit} disabled={busy} title="取消">
                              <X size={12} strokeWidth={2} />
                            </button>
                          </div>
                        </div>
                      ) : img.desc ? (
                        <span className={styles.galleryDesc}>{img.desc}</span>
                      ) : (
                        <span
                          className={styles.galleryDescEmpty}
                          onClick={() => startEdit(img.file, "")}
                        >
                          {t("lore.detail.noDesc", { defaultValue: "（无描述 — 点击添加）" })}
                        </span>
                      )}
                      <GalleryFacetLinks facets={linkedFacets.get(img.file) ?? []} onNavigate={navigateToFacet} />
                    </figcaption>
                  </figure>
                );
              };

  /** Rows for one block list — plain facets and dashed exclusion boxes (屏 15). */
  const renderBlocks = (blocks: FacetBlock[]) =>
    blocks.map((block) =>
      block.kind === "facet"
        ? renderFacetRow(block.facet, false)
        : (
          <div key={`g:${block.group}`} className={styles.groupBox}>
            <div className={styles.groupHead}>
              <span className={styles.groupName}>
                {t("lore.facet.groupBoxHead", { group: entity.stateGroups?.find((g) => g.id === block.group)?.name ?? block.group, defaultValue: `状态组 · ${block.group}` })}
              </span>
              <span className={styles.groupHint}>
                {entity.stateGroups?.find((g) => g.id === block.group)?.description || t("lore.facet.groupBoxHint")}
              </span>
            </div>
            <div className={styles.groupRows}>
              {block.facets.map((f) => renderFacetRow(f, true))}
            </div>
          </div>
        ),
    );

  /** One facet row (屏 15). `inGroup` swaps the metric for 优先级 N · 字数. */
  const renderFacetRow = (f: LoreFacet, inGroup: boolean) => (
    <div
      key={f.file}
      className={`${styles.facetRow} ${f.mode === "always" ? styles.facetRowAlways : ""} ${f.mode === "manual" ? styles.facetRowManual : ""}`}
      ref={(row) => {
        if (row) facetRows.current.set(f.file, row);
        else facetRows.current.delete(f.file);
      }}
      tabIndex={-1}
      onClick={() => setFacetModal({ file: f.file })}
      title={t("lore.facet.editTitle", { defaultValue: "编辑特征" })}
    >
      <div className={styles.facetRowHead}>
        <span className={styles.facetTitle}>{f.title}</span>
        {f.hidden && (
          <span className={styles.facetHiddenBadge} title={t("lore.facet.hiddenBadge", { defaultValue: "隐藏信息" })}>
            <EyeOff size={10} strokeWidth={2} />
            {t("lore.facet.hiddenBadge", { defaultValue: "隐藏信息" })}
          </span>
        )}
        <span className={`${styles.facetMode} ${MODE_CLASS[f.mode]}`} title={modeTitle(f.mode)}>
          {modeLabel(f.mode)}
        </span>
        {f.mode === "manual" && (
          <span className={styles.facetNote}>
            {t("lore.facet.manualNote", { defaultValue: "仅在手动引用时注入" })}
          </span>
        )}
        <span className={styles.spacer} />
        <span className={styles.facetChars}>
          {inGroup
            ? t("lore.facet.priorityChars", {
                priority: f.priority,
                chars: f.charCount.toLocaleString("en-US"),
                defaultValue: `优先级 ${f.priority} · ${f.charCount} 字`,
              })
            : t("lore.facet.chars", {
                chars: f.charCount.toLocaleString("en-US"),
                defaultValue: `${f.charCount} 字`,
              })}
        </span>
        <div className={styles.facetActions} onClick={(ev) => ev.stopPropagation()}>
          <button
            className={styles.iconBtn}
            onClick={() => openFileInEditor(f.file)}
            disabled={busy}
            title={t("lore.detail.openInEditor", { defaultValue: "在编辑器中打开" })}
          >
            <ExternalLink size={11} strokeWidth={1.8} />
          </button>
          <button
            className={styles.iconBtn}
            onClick={() => handleDeleteFacet(f.file, f.title)}
            disabled={busy}
            title={t("lore.facet.delete", { defaultValue: "删除特征" })}
          >
            <Trash2 size={11} strokeWidth={1.8} />
          </button>
        </div>
      </div>
      {f.hidden && f.hiddenNote && (
        <div className={styles.facetHiddenNote}>
          {t("lore.read.hiddenNotePrefix", { defaultValue: "保密条件：" })} {f.hiddenNote}
        </div>
      )}
      {f.keys.length > 0 ? (
        <div className={styles.facetKeys}>
          <span className={styles.facetKeysLabel}>
            {t("lore.facet.fieldKeys", { defaultValue: "触发词" })}
          </span>
          {f.keys.map((k) => (
            <span key={k} className={styles.facetKey}>{k}</span>
          ))}
        </div>
      ) : f.mode === "auto" && !f.group ? (
        <div className={styles.facetWarn}>
          {t("lore.facet.keysEmptyWarn", { defaultValue: "自动模式下没有关键词，此特征永远不会被自动注入" })}
        </div>
      ) : null}
      <FacetImageThumbnails
        entity={entity}
        facet={f}
        thumbnails={imageDataUrls}
        onPreview={(image) => setPreviewIndex(entity.images.indexOf(image))}
      />
    </div>
  );

  const previewImg = previewIndex !== null ? entity.images[previewIndex] : null;

  return (
    <div className={styles.detail}>
      {showAiHub && (
        <EntityAiHubModal
          entityName={entity.name}
          imageGenAvailable={Boolean(projectPath) && !busy}
          dictEntry={entity.dict === true}
          dictStats={entity.dict === true
            ? { parsed: parseDictBody(content).length, lines: content.split("\n").filter((l) => l.trim()).length }
            : undefined}
          onClose={() => setShowAiHub(false)}
          onPick={(task) => {
            setShowAiHub(false);
            if (task === "meta") setShowMetaImprove(true);
            else if (task === "improve") setShowImprove(true);
            else if (task === "image") setImagePurpose("gallery");
            else if (task === "dict") setShowDictNormalize(true);
            else setShowSplit(true);
          }}
        />
      )}
      {showImprove && (
        <LoreImproveModal
          entity={entity}
          // Re-read on close: the modal may have rewritten index.md (Apply);
          // re-reading on cancel is a harmless no-op.
          onClose={() => { setShowImprove(false); setContentVersion((v) => v + 1); }}
        />
      )}
      {showMetaImprove && (
        <LoreMetaImproveModal entity={entity} onClose={() => setShowMetaImprove(false)} />
      )}
      {showDictNormalize && (
        <LoreDictNormalizeModal
          entity={entity}
          // 应用会重写 index.md 的正文，关掉时重读一次；取消时重读无害。
          onClose={() => { setShowDictNormalize(false); setContentVersion((v) => v + 1); }}
        />
      )}
      {showGroups && <StateGroupModal entity={entity} refresh={refresh} onClose={() => setShowGroups(false)} />}
      {facetModal && (
        <FacetEditModal
          entity={entity}
          imageDataUrls={imageDataUrls}
          file={facetModal.file}
          initialSlot={facetModal.slot ?? null}
          onClose={() => setFacetModal(null)}
          onSaved={(file) => triggerFlash(`facet-${file}`)}
        />
      )}
      {showSplit && (
        <LoreSplitModal
          entity={entity}
          onClose={() => setShowSplit(false)}
          onApplied={() => setContentVersion((v) => v + 1)}
        />
      )}

      {imagePurpose && projectPath && (
        <LoreImageGenerationModal
          key={`${projectPath}:${entity.dirPath}:${imagePurpose}`}
          mode={imagePurpose}
          projectPath={projectPath}
          entity={entity}
          onClose={() => setImagePurpose(null)}
          onSaved={({ avatarChanged }) => {
            if (useProjectStore.getState().projectPath !== projectPath) return;
            void refresh().then(() => {
              if (avatarChanged) setAvatarVersion((version) => version + 1);
            }).catch((cause) => console.warn("[LoreDetail] image refresh failed", cause));
          }}
        />
      )}

      {previewImg && (
        <ModalShell
          overlayClassName={styles.lightbox}
          onClose={() => setPreviewIndex(null)}
          focusScopeLabel={previewImg.desc || previewImg.file}
          closeRef={lightboxCloseRef}
        >
          <div
            className={styles.lightboxDialog}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              moveLightbox(event.key === "ArrowLeft" ? -1 : 1);
            }}
          >
            {entity.images.length > 1 && (
              <button
                className={`${styles.lightboxNav} ${styles.lightboxPrev}`}
                onClick={() => moveLightbox(-1)}
                title={t("lore.detail.previewPrev", { defaultValue: "上一张" })}
              >
                <ChevronLeft size={28} strokeWidth={1.5} />
              </button>
            )}
            <button
              className={styles.lightboxClose}
              onClick={closeLightbox}
              title={t("common.close", { defaultValue: "关闭" })}
            >
              <X size={20} strokeWidth={1.8} />
            </button>
            <figure className={styles.lightboxStage}>
              <img
                src={lightboxUrl ?? imageDataUrls[previewImg.absPath] ?? ""}
                alt={previewImg.desc || previewImg.file}
                className={styles.lightboxImg}
              />
              <figcaption className={styles.lightboxCaption}>
                <div className={styles.lightboxFile}>
                  {previewImg.file}
                  {entity.images.length > 1 && (
                    <span className={styles.lightboxCounter}>
                      {(previewIndex ?? 0) + 1} / {entity.images.length}
                    </span>
                  )}
                  <button
                    className={styles.lightboxCoverBtn}
                    onClick={() => void handleSetCover(previewImg.file)}
                    disabled={busy}
                  >
                    {entity.cover === previewImg.file
                      ? t("lore.read.unsetCover", { defaultValue: "取消档案头图" })
                      : t("lore.read.setCover", { defaultValue: "设为档案头图" })}
                  </button>
                </div>
                {previewImg.desc && <div className={styles.lightboxDesc}>{previewImg.desc}</div>}
              </figcaption>
            </figure>
            {entity.images.length > 1 && (
              <button
                className={`${styles.lightboxNav} ${styles.lightboxNext}`}
                onClick={() => moveLightbox(1)}
                title={t("lore.detail.previewNext", { defaultValue: "下一张" })}
              >
                <ChevronRight size={28} strokeWidth={1.5} />
              </button>
            )}
          </div>
        </ModalShell>
      )}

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
                              onClick={handleAvatarPick}
                              disabled={busy}
                              title={t("lore.wall.changeAvatar", { defaultValue: "更换头像" })}
                            >
                              <Camera size={13} strokeWidth={1.8} />
                            </button>
                            {entity.avatarPath && (
                              <button
                                type="button"
                                className={styles.avatarAction}
                                onClick={handleAvatarRemove}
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

                      <section className={styles.gallerySection} aria-label={t("lore.detail.colImages", { defaultValue: "配图" })}>
                        <div className={styles.fieldHeadRow}>
                          <span className={styles.fieldLabel}>
                            {t("lore.detail.colImages", { defaultValue: "配图图库" })} · {entity.images.length}
                          </span>
                          <span className={styles.spacer} />
                          <button
                            type="button"
                            className={styles.actionBtn}
                            onClick={() => setImagePurpose("gallery")}
                            disabled={busy || !projectPath}
                          >
                            <Sparkles size={12} strokeWidth={1.8} className={styles.accentIcon} />
                            <span>{t("lore.detail.aiGenImage")}</span>
                          </button>
                          <button type="button" className={styles.actionBtn} onClick={() => void handleAddImages()} disabled={busy}>
                            <Plus size={12} strokeWidth={2} />
                            <span>{t("lore.detail.addImageShort", { defaultValue: "添加" })}</span>
                          </button>
                        </div>

                        {entity.images.length === 0 && imgSections.length === 0 ? (
                          <div className={styles.galleryEmpty}>
                            {t("lore.detail.galleryEmpty", { defaultValue: "暂无图片 — 点击「添加」选择本地图片，或使用 AI 生成配图" })}
                          </div>
                        ) : imgSections.length === 0 ? (
                          <div className={styles.galleryGrid}>
                            {entity.images.map(renderImageCard)}
                          </div>
                        ) : (
                          imgSections.map((section) => {
                            const slotId = section.slot?.id ?? null;
                            const label = section.slot
                              ? slotLabel(section.slot, isZh)
                              : t("lore.slot.unclassified", { defaultValue: "未归类" });
                            if (section.slot && section.images.length === 0 && !section.missing) return null;
                            return (
                              <div key={`is:${slotId ?? "none"}`} className={styles.imgSection}>
                                <div className={`${styles.slotHead} ${section.slot ? "" : styles.slotHeadLoose}`}>
                                  <span className={styles.slotName}>{label}</span>
                                  <span className={styles.slotCount}>{section.images.length}</span>
                                  <span className={styles.slotRule} />
                                  {section.slot && (
                                    <button
                                      type="button"
                                      className={styles.slotAdd}
                                      onClick={() => void handleAddImages(slotId)}
                                      disabled={busy}
                                      title={t("lore.slot.addToImageSlot", { slot: label, defaultValue: `添加「${label}」配图` })}
                                    >
                                      ＋
                                    </button>
                                  )}
                                </div>
                                {section.images.length === 0 ? (
                                  <div className={styles.slotGapImages}>
                                    {section.slot && (isZh ? section.slot.hintZh : section.slot.hintEn) && (
                                      <span className={styles.slotGapHint}>
                                        {isZh ? section.slot.hintZh : section.slot.hintEn}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      className={styles.slotGapAdd}
                                      onClick={() => void handleAddImages(slotId)}
                                      disabled={busy}
                                    >
                                      + {t("lore.slot.fillImages", { defaultValue: "补上这组图" })}
                                    </button>
                                  </div>
                                ) : (
                                  <div className={styles.galleryGrid}>
                                    {section.images.map(renderImageCard)}
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </section>
                    </div>
                  </div>

                  {sideOpen && (
                    <aside
                      className={`${styles.inspector} ${compact ? styles.inspectorFloating : ""} with-scrollbar`}
                      aria-label={t("lore.detail.inspector", { defaultValue: "条目分类、集合与特征" })}
                    >
                      <div className={styles.inspectorBlock}>
                        <span className={styles.inspectorLabel}>
                          {t("lore.detail.fieldCategory", { defaultValue: isZh ? "所属分类" : "Category" })}
                        </span>
                        <Select
                          className={styles.eSelect}
                          value={dCategory}
                          disabled={!contentLoaded || contentLoadFailed}
                          onChange={(v) => setDCategory(v as CategoryId)}
                          options={assignableCategories(entity.category).map((c) => ({
                            value: c.id,
                            label: categoryLabel(c, isZh),
                          }))}
                        />
                        {coverage.missing.length > 0 && (
                          <div className={styles.coverageNote}>
                            {t("lore.slot.coverage", {
                              total: coverage.total,
                              covered: coverage.covered,
                              defaultValue: `建议 ${coverage.total} 面已有 ${coverage.covered}`,
                            })} · {t("lore.slot.coverageMissing", {
                              names: coverage.missing.map((sl) => slotLabel(sl, isZh)).join(" · "),
                              defaultValue: `缺：${coverage.missing.map((sl) => slotLabel(sl, isZh)).join(" · ")}`,
                            })}
                          </div>
                        )}
                      </div>

                      <div className={styles.inspectorBlock}>
                        <div className={styles.inspectorHead}>
                          <span className={styles.inspectorLabel}>
                            {cols.length > 0
                              ? t("lore.collections.detail.label", { n: cols.length })
                              : t("lore.collections.detail.labelEmpty")}
                          </span>
                          <button
                            type="button"
                            className={cs.detailChange}
                            onClick={(ev) => {
                              const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                              setAssignAnchor({ x: r.left - 180, y: r.bottom + 4 });
                            }}
                          >
                            {t("lore.collections.detail.change")}
                          </button>
                        </div>
                        {collections.length > 0 ? (
                          <div className={styles.togglePillWrap}>
                            {collections.map((name) => {
                              const active = cols.includes(name);
                              const count = collectionCounts.get(name) ?? 0;
                              return (
                                <button
                                  key={name}
                                  type="button"
                                  aria-pressed={active}
                                  className={`${styles.togglePill} ${active ? styles.togglePillActive : ""}`}
                                  onClick={() => void fileIntoCollections([entity], active ? [] : [name], active ? [name] : [])}
                                  title={`${name} (${count})`}
                                >
                                  {active && <Check size={11} strokeWidth={2.2} />}
                                  <span>{name}</span>
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <span className={cs.detailNone}>{t("lore.collections.detail.none")}</span>
                        )}
                        {scope !== null && !inScope(entity, scope) && (
                          <div className={cs.detailFence}>
                            <span className={cs.detailFenceZh}>{t("lore.collections.scope.detailNote")}</span>
                          </div>
                        )}
                      </div>

                      <div className={styles.inspectorBlock}>
                        <div className={styles.inspectorHead}>
                          <span className={styles.inspectorLabel}>
                            {t("lore.facet.section", { defaultValue: "结构化特征" })} · {entity.facets.length}
                          </span>
                          <div className={styles.inspectorMiniActions}>
                            <button
                              type="button"
                              className={styles.linkAction}
                              disabled={busy}
                              onClick={() => setShowGroups(true)}
                            >
                              {t("lore.stateGroups.manage")}
                            </button>
                            <button
                              type="button"
                              className={styles.linkActionAccent}
                              onClick={() => setFacetModal({ file: null })}
                              disabled={busy}
                            >
                              + {t("lore.facet.new", { defaultValue: "新建" })}
                            </button>
                          </div>
                        </div>

                        {entity.facets.length === 0 && !sections.some((x) => x.missing) ? (
                          <div className={styles.facetsEmpty}>
                            {t("lore.facet.empty", { defaultValue: "暂无特征 — 拆成独立特征，写作时按需注入" })}
                          </div>
                        ) : sections.length === 0 ? (
                          <div className={styles.facetList}>{renderBlocks(facetBlocks)}</div>
                        ) : (
                          <div className={styles.facetList}>
                            {sections.map((section) => {
                              const slotId = section.slot?.id ?? null;
                              const label = section.slot
                                ? slotLabel(section.slot, isZh)
                                : t("lore.slot.unclassified", { defaultValue: "未归类" });
                              if (section.slot && section.facets.length === 0 && section.missing) {
                                return (
                                  <div key={`s:${slotId}`} className={styles.slotGap}>
                                    <span className={styles.slotGapName}>{label}</span>
                                    <span className={styles.spacer} />
                                    <button
                                      type="button"
                                      className={styles.slotGapAdd}
                                      onClick={() => setFacetModal({ file: null, slot: slotId })}
                                      disabled={busy}
                                    >
                                      + {t("lore.slot.fillFacet", { defaultValue: "补上" })}
                                    </button>
                                  </div>
                                );
                              }
                              if (section.slot && section.facets.length === 0) return null;
                              return (
                                <div key={`s:${slotId ?? "none"}`} className={styles.slotSection}>
                                  <div className={`${styles.slotHead} ${section.slot ? "" : styles.slotHeadLoose}`}>
                                    <span className={styles.slotName}>{label}</span>
                                    <span className={styles.slotCount}>{section.facets.length}</span>
                                    <span className={styles.slotRule} />
                                    {section.slot && (
                                      <button
                                        type="button"
                                        className={styles.slotAdd}
                                        onClick={() => setFacetModal({ file: null, slot: slotId })}
                                        disabled={busy}
                                        title={t("lore.slot.addToSlot", { slot: label, defaultValue: `新增「${label}」特征` })}
                                      >
                                        ＋
                                      </button>
                                    )}
                                  </div>
                                  {renderBlocks(buildFacetBlocks(section.facets))}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {attachments.length > 0 && (
                          <div className={styles.attachmentsBlock}>
                            <div className={styles.filesHead}>
                              {t("lore.facet.attachments", { defaultValue: "附件（不参与注入）" })}
                            </div>
                            <div className={styles.fileList}>
                              {attachments.map((f) => (
                                <div key={f} className={styles.attachmentRow}>
                                  <button
                                    type="button"
                                    className={styles.fileItem}
                                    onClick={() => openFileInEditor(f)}
                                    title={t("lore.detail.openInEditor", { defaultValue: "在编辑器中打开" })}
                                  >
                                    <FileText size={11} strokeWidth={1.8} />
                                    <span className={styles.fileName}>{f}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className={styles.convertBtn}
                                    onClick={() => setFacetModal({ file: f })}
                                    disabled={busy}
                                  >
                                    <Layers size={10} strokeWidth={1.8} />
                                    {t("lore.facet.convert", { defaultValue: "转为特征" })}
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>

                      {resolvedCitations.length > 0 && (
                        <div className={styles.inspectorBlock}>
                          <span className={styles.inspectorLabel}>
                            {t("lore.detail.citations", { defaultValue: "引用条目" })} · {resolvedCitations.length}
                          </span>
                          <div className={styles.citationList}>
                            {resolvedCitations.map(({ target, resolved }) => (
                              <button
                                key={target}
                                type="button"
                                className={styles.citationBtn}
                                onClick={() => resolved && requestDiscard(() => openDetail(resolved.dirPath))}
                              >
                                <span>{resolved?.name ?? target}</span>
                                <ArrowUpRight size={12} strokeWidth={1.8} />
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className={styles.inspectorBlock}>
                        <div className={styles.inspectorActionRow}>
                          <button type="button" className={styles.actionBtn} onClick={() => setShowSplit(true)}>
                            <span>{t("lore.detail.splitEntry", { defaultValue: "拆分条目" })}</span>
                          </button>
                          <button type="button" className={styles.actionBtn} onClick={openInEditor}>
                            <ExternalLink size={12} strokeWidth={1.8} />
                            <span>{t("lore.detail.openInEditor", { defaultValue: "源码" })}</span>
                          </button>
                          <button type="button" className={styles.actionBtn} onClick={() => void reveal()}>
                            <FolderOpen size={12} strokeWidth={1.8} />
                          </button>
                        </div>
                      </div>
                    </aside>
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
