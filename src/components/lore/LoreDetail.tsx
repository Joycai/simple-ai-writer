import { usePresentationExport } from "./usePresentationExport";
import { useState, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Bookmark, Sparkles, FolderOpen, ExternalLink, FileText, Plus, Pencil, Trash2, Check, X, Camera, ChevronLeft, ChevronRight, Layers, MoreHorizontal, ImageOff, EyeOff, PanelRightClose, PanelRightOpen } from "lucide-react";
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
  scopeHas,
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
import { useImeGuard } from "../../lib/ime";
import { isTranslateEnabled } from "../../lib/translate/flag";
import { ModalShell } from "../common/ModalShell";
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
import { LoreReadView } from "./LoreReadView";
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
}

export function LoreDetail({ entity: initialEntity, onBack, initialEditing = false }: Props) {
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

  // In-place edit mode: draft metadata + body, committed via saveEntityMetaAndBody.
  const [editing, setEditing] = useState(false);
  const [dName, setDName] = useState("");
  const [dAliases, setDAliases] = useState<string[]>([]);
  const [aliasInput, setAliasInput] = useState("");
  const [dCategory, setDCategory] = useState<CategoryId>(initialEntity.category);
  const [dSummary, setDSummary] = useState("");
  const [dDict, setDDict] = useState(false);
  const [dBody, setDBody] = useState("");
  const [editBodyView, setEditBodyView] = useState<"editor" | "preview">("editor");
  const [editInspectorTab, setEditInspectorTab] = useState<"props" | "gallery">("props");
  const [editNarrowPane, setEditNarrowPane] = useState<"prose" | "inspector">("prose");
  const [inspectorOpen, setInspectorOpen] = useState(true);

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

  // R 在阅读/管理两态间来回（设计稿 03c 屏 1d）。编辑表单、任何模态/菜单开着、
  // 或焦点在输入框里时不生效——一个字母键必须让位于正在打字的人。
  const anyOverlayOpen =
    showAiHub || showImprove || showMetaImprove || showDictNormalize ||
    facetModal !== null || showSplit || imagePurpose !== null || moreMenu !== null ||
    assignAnchor !== null || previewIndex !== null;
  useEffect(() => {
    if (editing || anyOverlayOpen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "r" && ev.key !== "R") return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.isComposing) return;
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      setDetailMode(useLoreStore.getState().detailMode === "read" ? "manage" : "read");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, anyOverlayOpen, setDetailMode]);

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

  const [contentLoaded, setContentLoaded] = useState(false);
  // True when the read above failed (permissions, non-UTF-8, a transient I/O
  // fault) rather than the entity genuinely having no body yet. Distinct from
  // `!content`, which is also true for a real empty entity — conflating the
  // two would let editing/saving proceed from a blank draft that overwrites
  // whatever is actually on disk.
  const [contentLoadFailed, setContentLoadFailed] = useState(false);
  // Bumped when something outside the edit form rewrites index.md in place
  // (e.g. LoreSplitModal Apply) — the body must be re-read, or a later Edit →
  // Save would write the stale pre-split body back and undo the split.
  const [contentVersion, setContentVersion] = useState(0);
  /** Which path the flags below describe, so a same-path reload doesn't reset them. */
  const loadedPathRef = useRef<string | null>(null);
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

  const startEntityEdit = () => {
    // The button that calls this is disabled in the same state (see the
    // render below), but startEntityEdit is also called from the autoEdit
    // effect right below, so the refusal has to live here too.
    if (contentLoadFailed) return;
    setDName(entity.name);
    setDAliases(entity.aliases);
    setAliasInput("");
    setDCategory(entity.category);
    setDSummary(entity.summary);
    setDDict(entity.dict === true);
    setDBody(content);
    setEditBodyView("editor");
    setEditInspectorTab("props");
    setEditNarrowPane("prose");
    setEditing(true);
  };

  // When opened via the wall's "编辑" context-menu item, enter edit mode as
  // soon as the body has loaded — drafting from unloaded content would save
  // back an empty body. Also holds off (rather than consuming autoEdit) when
  // the load itself failed: retrying startEntityEdit here would be a no-op
  // per the guard above, so autoEdit would never get cleared and the author
  // would be stuck unable to enter edit mode even after a successful retry.
  const [autoEdit, setAutoEdit] = useState(initialEditing);
  useEffect(() => {
    if (autoEdit && contentLoaded && !contentLoadFailed) {
      startEntityEdit();
      setAutoEdit(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoEdit, contentLoaded]);

  const aliasIme = useImeGuard();
  const addDraftAlias = () => {
    const v = aliasInput.trim();
    if (v && !dAliases.includes(v)) setDAliases([...dAliases, v]);
    setAliasInput("");
  };

  const handleSaveEdit = async () => {
    if (!projectPath || busy || !dName.trim()) return;
    setBusy(true);
    try {
      const moved = await saveEntityMetaAndBody(projectPath, entity, {
        name: dName.trim(),
        aliases: dAliases.map((a) => a.trim()).filter(Boolean),
        category: dCategory,
        summary: dSummary.trim(),
        dict: dDict,
      }, dBody);
      // 改名或换分类会把文件夹搬走，索引里的分类键也跟着变——那才要全量重扫。
      // 只改了简介 / 触发词 / 正文的那一次（常见得多）只重读一个文件夹。
      if (moved.dirPath === entity.dirPath) await refreshEntity(projectPath, moved);
      else await scanProject(projectPath);
      // Follow the entity to its (possibly new) folder, and refresh the local
      // body copy — the read-back effect only reruns when dirPath changes.
      setLoc({ category: moved.category, id: moved.id });
      // The wall resolves its detail view by dirPath, so it has to follow too.
      // replaceLocation, not a plain call: the author is still looking at the
      // same entry, so this must not become a step in the history.
      replaceLocation(() => useLoreStore.getState().openDetail(moved.dirPath));
      setContent(dBody.trimStart());
      setEditing(false);
      // 从阅读模式进的编辑，回去时同一记号：改过的主条目节淡染一次。
      triggerFlash("index");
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

      <div className={styles.crumbBar}>
        <button className={styles.back} onClick={onBack} title={t("common.back", { defaultValue: "返回" })}>
          <ArrowLeft size={11} strokeWidth={1.8} />
        </button>
        <span className={styles.crumbPart}>{terms.kb}</span>
        <span className={styles.crumbSep}>/</span>
        <span className={styles.crumbCat}>
          <span className={styles.crumbDot} style={{ background: categoryColor(entity.category) }} />
          {/* Through `categoryLabel`, like every other category label in this
              file — reading `labelZh` directly showed an English UI the
              Chinese name. */}
          {cat ? categoryLabel(cat, isZh) : entity.category}
        </span>
        <span className={styles.crumbSep}>/</span>
        <span className={styles.crumbName}>{entity.name}</span>
        <span className={styles.spacer} />
        {editing ? (
          <>
            <button
              type="button"
              className={`${styles.actionBtn} ${!inspectorOpen ? styles.actionBtnPrimary : ""}`}
              onClick={() => setInspectorOpen((v) => !v)}
              aria-pressed={!inspectorOpen}
              title={t("lore.detail.toggleInspector")}
              aria-label={t("lore.detail.toggleInspector")}
            >
              {inspectorOpen ? <PanelRightClose size={12} strokeWidth={1.8} /> : <PanelRightOpen size={12} strokeWidth={1.8} />}
            </button>
            <button className={styles.actionBtn} onClick={() => setEditing(false)} disabled={busy}>
              <X size={11} /> {t("lore.detail.cancelEdit", { defaultValue: "取消" })}
            </button>
            <button
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              onClick={handleSaveEdit}
              disabled={busy || !dName.trim()}
            >
              <Check size={11} />
              {busy
                ? t("lore.detail.saving", { defaultValue: "保存中…" })
                : t("lore.detail.saveEdit", { defaultValue: "保存" })}
            </button>
          </>
        ) : (
          <>
            <span className={styles.crumbId}>id: {entity.id}</span>
            <span className={styles.crumbDivider} />
            {/* 两态写字不用图标：一个扭转的图标要靠记忆（设计稿 03c 屏 1d）。
                快捷键 R 来回；hover 未选那格是中性底，绝不赭石。 */}
            <div
              className={styles.modeSwitch}
              role="group"
              aria-label={t("lore.read.modeSwitch", { defaultValue: "查看模式" })}
            >
              <button
                className={`${styles.modeBtn} ${detailMode === "read" ? styles.modeBtnActive : ""}`}
                onClick={() => setDetailMode("read")}
                title={t("lore.read.modeSwitchKey", { defaultValue: "R 切换" })}
              >
                {t("lore.read.modeRead", { defaultValue: "阅读" })}
              </button>
              <button
                className={`${styles.modeBtn} ${detailMode === "manage" ? styles.modeBtnActive : ""}`}
                onClick={() => setDetailMode("manage")}
                title={t("lore.read.modeSwitchKey", { defaultValue: "R 切换" })}
              >
                {t("lore.read.modeManage", { defaultValue: "管理" })}
              </button>
            </div>
            <button
              className={`${styles.actionBtn} ${pinnedBookmarks.includes(entity.dirPath) ? styles.actionBtnPrimary : ""}`}
              onClick={() => { if (projectPath) toggleBookmark(projectPath, entity.dirPath); }}
              title={pinnedBookmarks.includes(entity.dirPath) ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite")}
            >
              <Bookmark size={11} strokeWidth={1.8} />
              {pinnedBookmarks.includes(entity.dirPath) ? t("writeBookmarks.pinned") : t("writeBookmarks.pinToWrite")}
            </button>
            <button
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              onClick={startEntityEdit}
              disabled={contentLoadFailed}
              title={contentLoadFailed ? t("lore.detail.loadErrorEditTitle", { defaultValue: "内容未能读取，暂不能编辑" }) : undefined}
            >
              <Pencil size={11} strokeWidth={1.8} />
              {t("lore.detail.edit", { defaultValue: "编辑" })}
            </button>
            {detailMode === "manage" && (
              <button
                type="button"
                className={`${styles.actionBtn} ${!inspectorOpen ? styles.actionBtnPrimary : ""}`}
                onClick={() => setInspectorOpen((v) => !v)}
                aria-pressed={!inspectorOpen}
                title={t("lore.detail.toggleInspector")}
                aria-label={t("lore.detail.toggleInspector")}
              >
                {inspectorOpen ? <PanelRightClose size={12} strokeWidth={1.8} /> : <PanelRightOpen size={12} strokeWidth={1.8} />}
              </button>
            )}
            <button
              className={styles.actionBtn}
              onClick={(ev) => {
                const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                setMoreMenu({ x: r.left, y: r.bottom + 4 });
              }}
              title={t("lore.detail.moreActions", { defaultValue: "更多操作" })}
            >
              <MoreHorizontal size={12} strokeWidth={1.8} />
            </button>
            {(neighbors.prev || neighbors.next) && <span className={styles.crumbDivider} />}
            {neighbors.prev && (
              <button className={styles.navBtn} onClick={() => openDetail(neighbors.prev!.dirPath)}>
                ‹ {neighbors.prev.name}
              </button>
            )}
            {neighbors.next && (
              <button className={styles.navBtn} onClick={() => openDetail(neighbors.next!.dirPath)}>
                {neighbors.next.name} ›
              </button>
            )}
          </>
        )}
      </div>

      {editing ? (
        <div className={styles.editWorkspace}>
          <div className={styles.editNarrowBar}>
            <button
              type="button"
              className={`${styles.editNarrowBtn} ${editNarrowPane === "prose" ? styles.editNarrowBtnActive : ""}`}
              onClick={() => setEditNarrowPane("prose")}
            >
              {t("lore.detail.editNarrowProse")}
            </button>
            <button
              type="button"
              className={`${styles.editNarrowBtn} ${editNarrowPane === "inspector" ? styles.editNarrowBtnActive : ""}`}
              onClick={() => setEditNarrowPane("inspector")}
            >
              {t("lore.detail.editNarrowProps")}
            </button>
          </div>

          <div className={`${styles.editDual} ${!inspectorOpen ? styles.editDualNoInspector : ""}`}>
            {/* ── Left: Writing-first prose canvas ── */}
            <div className={`${styles.editProsePane} ${editNarrowPane !== "prose" ? styles.editNarrowHide : ""}`}>
              <div className={styles.editNameRow}>
                <label className={styles.eLabel}>
                  {t("lore.detail.fieldName", { defaultValue: isZh ? "名称" : "Name" })}
                </label>
                <input
                  className={styles.editNameInput}
                  value={dName}
                  onChange={(e) => setDName(e.target.value)}
                  autoFocus
                />
              </div>

              <div className={styles.editSummaryRow}>
                <div className={styles.editFieldHead}>
                  <label className={styles.eLabel}>
                    {t("lore.detail.fieldSummary", { defaultValue: isZh ? "概要" : "Summary" })}
                  </label>
                  <span className={styles.editFieldHint}>{t("lore.detail.summaryHint")}</span>
                </div>
                <MarkdownTextarea
                  className={`${styles.eInput} ${styles.eTextarea}`}
                  rows={2}
                  value={dSummary}
                  onChange={(e) => setDSummary(e.target.value)}
                />
              </div>

              <div className={styles.editBodyPane}>
                <div className={styles.editBodyHead}>
                  <label className={styles.eLabel}>
                    {t("lore.detail.fieldBody", { defaultValue: isZh ? "正文 · Markdown" : "Content · Markdown" })}
                  </label>
                  <span className={styles.editBodyCount}>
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
                {editBodyView === "editor" ? (
                  <MarkdownTextarea
                    className={styles.editBodyTextarea}
                    value={dBody}
                    onChange={(e) => setDBody(e.target.value)}
                    spellCheck={false}
                  />
                ) : dBody.trim() ? (
                  <MarkdownPreview source={dBody} basePath={entity.dirPath} className={styles.editBodyPreview} />
                ) : (
                  <div className={`${styles.editBodyPreview} ${styles.editBodyPreviewEmpty}`}>
                    {t("lore.facet.previewEmpty", { defaultValue: "暂无内容" })}
                  </div>
                )}
              </div>
            </div>

            {/* ── Right: Identity + 2-tab inspector (属性与特征 | 参考图库) ── */}
            {inspectorOpen && (
            <aside className={`${styles.editInspector} ${editNarrowPane !== "inspector" ? styles.editNarrowHide : ""}`}>
              <div className={styles.editIdentityStrip}>
                <div className={styles.editAvatarBox}>
                  {avatarUrl ? (
                    <img src={avatarUrl} alt={entity.name} className={styles.editAvatarImg} />
                  ) : (
                    <div className={styles.editAvatarFallback} style={{ background: categoryColor(dCategory) }}>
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
                      <Sparkles size={14} strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      className={styles.avatarAction}
                      onClick={handleAvatarPick}
                      disabled={busy}
                      title={t("lore.wall.changeAvatar", { defaultValue: "更换头像" })}
                    >
                      <Camera size={14} strokeWidth={1.8} />
                    </button>
                    {entity.avatarPath && (
                      <button
                        type="button"
                        className={styles.avatarAction}
                        onClick={handleAvatarRemove}
                        disabled={busy}
                        title={t("lore.wall.removeAvatar")}
                      >
                        <ImageOff size={14} strokeWidth={1.8} />
                      </button>
                    )}
                  </div>
                </div>
                <div className={styles.editIdentityText}>
                  <div className={styles.editIdentityName}>{dName.trim() || entity.name}</div>
                  <div className={styles.editIdentityMeta}>id: {entity.id}</div>
                </div>
              </div>

              <div className={styles.editTabs} role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={editInspectorTab === "props"}
                  className={`${styles.editTab} ${editInspectorTab === "props" ? styles.editTabActive : ""}`}
                  onClick={() => setEditInspectorTab("props")}
                >
                  {t("lore.detail.editPropsTab")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editInspectorTab === "gallery"}
                  className={`${styles.editTab} ${editInspectorTab === "gallery" ? styles.editTabActive : ""}`}
                  onClick={() => setEditInspectorTab("gallery")}
                >
                  {t("lore.detail.editGalleryTab")}
                  <span className={styles.editTabCount}>{entity.images.length}</span>
                </button>
              </div>

              <div className={styles.editTabBody}>
                {editInspectorTab === "props" ? (
                  <div className={styles.editPropsStack}>
                    <div className={styles.editPropSection}>
                      <label className={styles.eLabel}>
                        {t("lore.detail.fieldCategory", { defaultValue: isZh ? "分类" : "Category" })}
                      </label>
                      <Select
                        className={styles.eSelect}
                        value={dCategory}
                        onChange={(v) => setDCategory(v as CategoryId)}
                        // Includes this entry's own category when it is an orphan —
                        // otherwise the picker would display a category the entry isn't
                        // in, and saving would move the folder (lib/lore/categories).
                        options={assignableCategories(entity.category).map((c) => ({
                          value: c.id,
                          label: categoryLabel(c, isZh),
                        }))}
                      />
                    </div>

                    <div className={styles.editPropSection}>
                      <label className={styles.eLabel}>
                        {t("lore.detail.fieldAliases", { defaultValue: isZh ? "别名" : "Aliases" })}
                      </label>
                      {dAliases.length > 0 && (
                        <div className={styles.chips}>
                          {dAliases.map((a, i) => (
                            <span key={`${a}-${i}`} className={styles.chipTag}>
                              {a}
                              <button
                                type="button"
                                className={styles.chipRemove}
                                onClick={() => setDAliases(dAliases.filter((_, x) => x !== i))}
                                title={t("lore.detail.removeAlias", { defaultValue: isZh ? "移除" : "Remove" })}
                              >
                                <X size={10} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <input
                        className={styles.eInput}
                        value={aliasInput}
                        onChange={(e) => setAliasInput(e.target.value)}
                        {...aliasIme.imeProps}
                        onKeyDown={(e) => {
                          if (aliasIme.isComposing(e)) return;
                          if (e.key === "Enter") { e.preventDefault(); addDraftAlias(); }
                        }}
                        placeholder={t("lore.detail.aliasPlaceholder", { defaultValue: isZh ? "添加别名（回车确认）" : "Add alias (press Enter)" })}
                      />
                    </div>

                    <div className={styles.editPropSection}>
                      <div className={styles.editFieldHead}>
                        <span className={styles.eLabel}>{t("lore.detail.fieldCollections")}</span>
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
                      {cols.length === 0 ? (
                        <span className={cs.detailNone}>{t("lore.collections.detail.none")}</span>
                      ) : (
                        <div className={styles.chips}>
                          {cols.map((name) => (
                            <span key={name} className={styles.chipTag}>{name}</span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className={styles.editPropSection}>
                      <div className={styles.editFieldHead}>
                        <span className={styles.eLabel}>
                          {t("lore.detail.mountedFacets")} ({entity.facets.length})
                        </span>
                        <button
                          type="button"
                          className={styles.addLink}
                          onClick={() => setFacetModal({ file: null })}
                        >
                          + {t("lore.facet.new", { defaultValue: "新建特征" })}
                        </button>
                      </div>
                      {entity.facets.length === 0 ? (
                        <div className={styles.editEmptyHint}>{t("lore.detail.noFacetsYet")}</div>
                      ) : (
                        <div className={styles.editFacetList}>
                          {entity.facets.map((f) => (
                            <button
                              key={f.file}
                              type="button"
                              className={styles.editFacetItem}
                              onClick={() => setFacetModal({ file: f.file })}
                            >
                              <span className={styles.editFacetItemTitle}>{f.title}</span>
                              {f.hidden && (
                                <span className={styles.facetHiddenBadge}>
                                  <EyeOff size={10} strokeWidth={2} />
                                  {t("lore.facet.hiddenBadge")}
                                </span>
                              )}
                              <span className={`${styles.facetMode} ${MODE_CLASS[f.mode]}`}>
                                {modeLabel(f.mode)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* 翻译词典开关只在翻译 Beta 打开时露面；关着时 dDict 仍随
                        entity.dict 初始化并原样保存，隐藏不等于丢标记。 */}
                    {isTranslateEnabled() && (
                      <div className={styles.editPropSection}>
                        <label className={styles.eLabel}>
                          {t("lore.detail.fieldDict", { defaultValue: isZh ? "翻译词典" : "Dictionary" })}
                        </label>
                        <label className={styles.eCheck}>
                          <input
                            type="checkbox"
                            checked={dDict}
                            onChange={(e) => setDDict(e.target.checked)}
                          />
                          {t("lore.detail.dictHint", {
                            defaultValue: isZh
                              ? "日中翻译的术语表来源：正文一行一条「原文->译文 #备注」"
                              : "JA→ZH glossary source: one 原文->译文 #note per body line",
                          })}
                        </label>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className={styles.editGalleryTab}>
                    <div className={styles.editGalleryActions}>
                      <button
                        type="button"
                        className={styles.addLink}
                        onClick={() => void handleAddImages()}
                        disabled={busy}
                      >
                        + {t("lore.detail.addImageShort", { defaultValue: "添加" })}
                      </button>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        onClick={() => setImagePurpose("gallery")}
                        disabled={busy || !projectPath}
                        title={t("lore.detail.aiGenImage")}
                        aria-label={t("lore.detail.aiGenImage")}
                      >
                        <Sparkles size={13} strokeWidth={1.8} />
                      </button>
                    </div>
                    {entity.images.length === 0 ? (
                      <div className={styles.galleryEmpty}>
                        {t("lore.detail.galleryEmpty", { defaultValue: "暂无图片 — 点击「添加」选择本地图片，然后填写描述" })}
                      </div>
                    ) : (
                      <div className={styles.editGalleryList}>
                        {entity.images.map(renderImageCard)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </aside>
            )}
          </div>
        </div>
      ) : detailMode === "read" ? (
        <LoreReadView
          // 换条目＝重新挂载：这既让入场淡入落在真正的内容替换上（不换 key 的话
          // entity prop 变了但组件不重挂，整张纸一帧硬切），也顺带把 .wall 的
          // scrollTop 归零——它自己就是滚动容器，否则翻到下一条会落在上一条的
          // 滚动偏移上、正文中段。
          key={entity.dirPath}
          entity={entity}
          indexBody={content}
          indexLoaded={contentLoaded}
          indexLoadFailed={contentLoadFailed}
          onRetryIndex={() => setContentVersion((v) => v + 1)}
          avatarUrl={avatarUrl}
          imageDataUrls={imageDataUrls}
          onEditEntity={startEntityEdit}
          onEditFacet={(file) => setFacetModal({ file })}
          onPreviewImage={setPreviewIndex}
          onOpenManage={() => setDetailMode("manage")}
          next={neighbors.next ? { name: neighbors.next.name, open: () => openDetail(neighbors.next!.dirPath) } : null}
          position={neighbors.index > 0 ? { index: neighbors.index, total: neighbors.total } : null}
          degraded={orphanPack !== null}
          flashId={flashId}
        />
      ) : (<>
      {/* 屏 23 — the type came from a pack that is off. Muted, never an error
          colour: the entry is intact and still injected exactly as before, so an
          alarming treatment here would misreport the state. */}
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
          <button className={styles.degradedBtn} onClick={() => void enableOrphanPack()} disabled={busy}>
            {t("lore.slot.enablePack", { pack: orphanPack.id, defaultValue: `启用 ${orphanPack.id}` })}
          </button>
        </div>
      )}

      {/* 设计稿 03a · 屏 15 — 三段结构直接对应数据模型:
          主条目 index.md | 特征 *.md | 配图 images.md */}
      <div className={styles.cols}>

        {/* ── 主条目 · index.md ─────────────────────────────────────────── */}
        <div className={styles.colIndex}>
          <div className={styles.indexHead}>
            <span className={styles.colHead}>
              {t("lore.detail.colIndex", { defaultValue: "主条目 · index.md" })}
            </span>
          </div>

          <div className={styles.indexScroll}>
            <div className={styles.avatarWrap}>
              {avatarUrl ? (
                <img src={avatarUrl} alt={entity.name} className={styles.avatarImg} />
              ) : (
                <div className={styles.avatar} style={{ background: categoryColor(entity.category) }}>
                  {entity.name.charAt(0)}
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
                  <Sparkles size={17} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className={styles.avatarAction}
                  onClick={handleAvatarPick}
                  disabled={busy}
                  title={t("lore.wall.changeAvatar", { defaultValue: "更换头像" })}
                >
                  <Camera size={18} strokeWidth={1.8} />
                </button>
                {entity.avatarPath && (
                  <button
                    type="button"
                    className={styles.avatarAction}
                    onClick={handleAvatarRemove}
                    disabled={busy}
                    title={t("lore.wall.removeAvatar")}
                  >
                    <ImageOff size={18} strokeWidth={1.8} />
                  </button>
                )}
              </div>
            </div>

            <div>
              <div className={styles.heroName}>{entity.name}</div>
              {entity.aliases.length > 0 && (
                <div className={styles.heroAliases}>
                  {t("lore.detail.fieldAliases", { defaultValue: "别名" })}：{entity.aliases.join(" · ")}
                </div>
              )}
            </div>

            <div className={styles.catRow}>
              <span className={styles.catLabel}>
                {t("lore.detail.fieldCategory", { defaultValue: "分类" })}
              </span>
              <button
                className={styles.catChip}
                onClick={startEntityEdit}
                disabled={contentLoadFailed}
                title={t("lore.detail.edit", { defaultValue: "编辑" })}
              >
                <span className={styles.crumbDot} style={{ background: categoryColor(entity.category) }} />
                {cat ? categoryLabel(cat, isZh) : entity.category}
              </button>
            </div>
            {/* 集合落在元信息区，**不做面包屑**：多归属没有单一路径，把两条归属
                串成一行面包屑会读成一条层级，而它们是并列的（设计稿 03b 屏 30）。 */}
            <div className={cs.detailBlock}>
              <div className={cs.detailHead}>
                <span className={cs.detailLabel}>
                  {cols.length > 0
                    ? t("lore.collections.detail.label", { n: cols.length })
                    : t("lore.collections.detail.labelEmpty")}
                </span>
                <span className={cs.detailHint}>{t("lore.collections.detail.anyNumber")}</span>
                <span style={{ flex: 1 }} />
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
              {cols.length === 0 ? (
                <span className={cs.detailNone}>{t("lore.collections.detail.none")}</span>
              ) : (
                <div className={cs.detailList}>
                  {cols.map((name) => (
                    <div key={name} className={cs.detailItem}>
                      <span className={cs.detailItemName}>{name}</span>
                      <span style={{ flex: 1 }} />
                      {scopeHas(scope, name) ? (
                        <span className={cs.detailItemScope}>
                          {t("lore.collections.scope.current")}
                        </span>
                      ) : (
                        <span className={cs.detailItemTail}>{collectionCounts.get(name) ?? 0}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <span className={cs.detailNote}>{t("lore.collections.detail.fileNote")}</span>
            </div>

            {/* 打开的条目一定进上下文——不管围栏是哪个集合。只在它**确实**在围栏外时
                才说这句：范围内的条目说这句等于在解释一件没发生的事。 */}
            {scope !== null && !inScope(entity, scope) && (
              <div className={cs.detailFence}>
                <span className={cs.detailFenceZh}>{t("lore.collections.scope.detailNote")}</span>
                <span style={{ flex: 1 }} />
                <span className={cs.detailFenceEn}>{t("lore.collections.scope.detailNoteEn")}</span>
              </div>
            )}

            {/* 屏 19's mono type line: which type this entry has, and how much of
                it exists at all. Absent when no pack declares the category —
                there is no type to name then. */}
            {typeName ? (
              <div className={styles.typeLine}>
                {t("lore.slot.typeLine", {
                  type: typeName,
                  facets: sections.filter((x) => x.slot).length,
                  images: imageSlots.length,
                  defaultValue: `类型 ${typeName} · ${sections.filter((x) => x.slot).length} 特征面 · ${imageSlots.length} 配图组`,
                })}
              </div>
            ) : orphanPack ? (
              <div className={styles.typeLine}>
                {t("lore.slot.typeLineOff", {
                  type: `${orphanPack.id}/${entity.category}`,
                  defaultValue: `类型 ${orphanPack.id}/${entity.category} · 能力包未启用`,
                })}
              </div>
            ) : null}

            <div>
              <div className={styles.fieldHead}>
                {t("lore.detail.summaryHead", { defaultValue: "摘要 · 命中即注入" })}
              </div>
              {entity.summary ? (
                <div className={styles.summaryBox}>{entity.summary}</div>
              ) : (
                <button className={styles.summaryEmpty} onClick={startEntityEdit} disabled={contentLoadFailed}>
                  {t("lore.detail.summaryEmpty", { defaultValue: "（无摘要 — 点击填写）" })}
                </button>
              )}
            </div>

            <div className={styles.indexBody}>
              <div className={styles.fieldHead}>
                {t("lore.detail.bodyHead", { defaultValue: "正文" })}
              </div>
              {content ? (
                <MarkdownPreview
                  source={content}
                  basePath={entity.dirPath}
                  className={styles.markdown}
                />
              ) : contentLoadFailed ? (
                <div className={styles.notLoaded}>
                  {t("lore.detail.loadError", { defaultValue: "内容读取失败，磁盘上的文件未被改动" })}
                </div>
              ) : (
                <div className={styles.notLoaded}>{t("lore.detail.noContent")}</div>
              )}
            </div>
          </div>

          {/* 落款: 屏 15 把文件清单和两个按钮压在栏底 — 钉住, 不随正文滚。 */}
          <div className={styles.indexFoot}>
            {/* 屏 20 — how much of the type's suggestion this entry has taken up.
                Only shown when something is actually missing: a complete entry
                doesn't need to be told it is complete. */}
            {coverage.missing.length > 0 && (
              <div className={styles.coverageNote}>
                <div>
                  {t("lore.slot.coverage", {
                    total: coverage.total,
                    covered: coverage.covered,
                    defaultValue: `本类型建议的 ${coverage.total} 面已有 ${coverage.covered}`,
                  })}
                </div>
                <div>
                  {t("lore.slot.coverageMissing", {
                    names: coverage.missing.map((sl) => slotLabel(sl, isZh)).join(" · "),
                    defaultValue: `缺：${coverage.missing.map((sl) => slotLabel(sl, isZh)).join(" · ")}`,
                  })}
                </div>
              </div>
            )}
            {/* What the entity is on disk — the mockup's mono file listing. */}
            <div className={styles.fileTree}>
              <div>lore/{entity.category}/{entity.id}/</div>
              <div>├ index.md</div>
              <div>├ images.md{entity.images.length > 0 ? ` · ${entity.images.length}` : ""}</div>
              <div>└ {entity.facets.length} × {t("lore.facet.section", { defaultValue: "特征" })} .md</div>
            </div>

            <div className={styles.colActions}>
              <button className={styles.colActionPrimary} onClick={() => setShowAiHub(true)}>
                <Sparkles size={11} strokeWidth={2} />
                {t("lore.aiHub.title", { defaultValue: "AI 编辑助手" })}
              </button>
              <button className={styles.colAction} onClick={() => setShowSplit(true)}>
                {t("lore.detail.splitEntry", { defaultValue: "拆分条目" })}
              </button>
            </div>
          </div>
        </div>

        {/* ── 特征 ──────────────────────────────────────────────────────── */}
        <div className={styles.colFacets}>
          <div className={styles.sectionHeader}>
            <span className={styles.colHead}>
              {t("lore.facet.section", { defaultValue: "特征" })} · {entity.facets.length}
            </span>
            <span className={styles.sectionHint}>
              {sections.length === 0
                ? orphanPack
                  // 屏 23: say what still works, since the grouping just vanished.
                  ? t("lore.slot.hintFlat", { defaultValue: "平铺列表 · 每条的注入方式、触发词、状态组照常生效" })
                  : t("lore.facet.sectionHint", { defaultValue: "每条特征独立决定是否注入上下文" })
                : coverage.missing.length > 0
                  ? t("lore.slot.hintGaps", { defaultValue: "空着的面只是缺口提示，不影响已有特征的注入" })
                  : t("lore.slot.hintGrouped", {
                      count: coverage.total,
                      defaultValue: `按类型的 ${coverage.total} 个面归组 · 面只是归类与提示，注入仍由每条自定`,
                    })}
            </span>
            <span className={styles.spacer} />
            <button className={styles.addBtn} disabled={busy} onClick={() => setShowGroups(true)}>{t("lore.stateGroups.manage")}</button>
            <button
              className={styles.addBtn}
              onClick={() => setFacetModal({ file: null })}
              disabled={busy}
            >
              <Plus size={12} strokeWidth={2} />
              {t("lore.facet.new", { defaultValue: "新建特征" })}
            </button>
          </div>

          <div className={styles.colScroll}>
            {/* The generic empty state still applies when the schema has nothing to
                invite either — otherwise the column would render as blank. */}
            {entity.facets.length === 0 && !sections.some((x) => x.missing) ? (
              <div className={styles.facetsEmpty}>
                {t("lore.facet.empty", { defaultValue: "暂无特征 — 把条目的不同侧面拆成独立特征，写作时按需注入" })}
              </div>
            ) : sections.length === 0 ? (
              // No schema (or the pack is off): the flat list, as it always was.
              renderBlocks(facetBlocks)
            ) : (
              sections.map((section) => {
                const slotId = section.slot?.id ?? null;
                const label = section.slot
                  ? slotLabel(section.slot, isZh)
                  : t("lore.slot.unclassified", { defaultValue: "未归类" });
                // 屏 20: an expected slot with nothing in it is an invitation —
                // dashed, sienna link, no warning colour anywhere.
                if (section.slot && section.facets.length === 0 && section.missing) {
                  const hint = isZh ? section.slot.hintZh : section.slot.hintEn;
                  return (
                    <div key={`s:${slotId}`} className={styles.slotGap}>
                      <span className={styles.slotGapName}>{label}</span>
                      {hint && <span className={styles.slotGapHint}>{hint}</span>}
                      <span className={styles.spacer} />
                      <button
                        className={styles.slotGapAdd}
                        onClick={() => setFacetModal({ file: null, slot: slotId })}
                        disabled={busy}
                      >
                        + {t("lore.slot.fillFacet", { defaultValue: "补上这一面" })}
                      </button>
                    </div>
                  );
                }
                // A declared slot nobody expected and nobody filled: no row at
                // all. The checklist lives in the coverage note, not as blanks.
                if (section.slot && section.facets.length === 0) return null;
                return (
                  <div key={`s:${slotId ?? "none"}`} className={styles.slotSection}>
                    <div className={`${styles.slotHead} ${section.slot ? "" : styles.slotHeadLoose}`}>
                      <span className={styles.slotName}>{label}</span>
                      <span className={styles.slotCount}>{section.facets.length}</span>
                      <span className={styles.slotRule} />
                      {section.slot && (
                        <button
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
              })
            )}

            {attachments.length > 0 && (
              <>
                <div className={styles.filesHead}>
                  {t("lore.facet.attachments", { defaultValue: "附件（不参与注入）" })}
                </div>
                <div className={styles.fileList}>
                  {attachments.map((f) => (
                    <div key={f} className={styles.attachmentRow}>
                      <button
                        className={styles.fileItem}
                        onClick={() => openFileInEditor(f)}
                        title={t("lore.detail.openInEditor", { defaultValue: "在编辑器中打开" })}
                      >
                        <FileText size={11} strokeWidth={1.8} />
                        <span className={styles.fileName}>{f}</span>
                      </button>
                      <button
                        className={styles.convertBtn}
                        onClick={() => setFacetModal({ file: f })}
                        disabled={busy}
                        title={t("lore.facet.convertHint", { defaultValue: "补全触发关键词等信息，使其可被按需注入" })}
                      >
                        <Layers size={10} strokeWidth={1.8} />
                        {t("lore.facet.convert", { defaultValue: "转为特征" })}
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        {/* ── 配图 · images.md ──────────────────────────────────────────── */}
        {inspectorOpen && (
        <div className={styles.colImages}>
          <div className={styles.sectionHeader}>
            <span className={styles.colHead}>
              {t("lore.detail.colImages", { defaultValue: "配图 · images.md" })}
            </span>
            <span className={styles.galleryCount}>{entity.images.length}</span>
            <span className={styles.spacer} />
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => setImagePurpose("gallery")}
              disabled={busy || !projectPath}
              title={t("lore.detail.aiGenImage")}
              aria-label={t("lore.detail.aiGenImage")}
            >
              <Sparkles size={13} strokeWidth={1.8} />
            </button>
            <button className={styles.addLink} onClick={() => void handleAddImages()} disabled={busy}>
              + {t("lore.detail.addImageShort", { defaultValue: "添加" })}
            </button>
          </div>

          <div className={styles.colScroll}>
            {entity.images.length === 0 && imgSections.length === 0 ? (
              <div className={styles.galleryEmpty}>
                {t("lore.detail.galleryEmpty", { defaultValue: "暂无图片 — 点击「添加」选择本地图片，然后填写描述" })}
              </div>
            ) : imgSections.length === 0 ? (
              entity.images.map(renderImageCard)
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
                          className={styles.slotGapAdd}
                          onClick={() => void handleAddImages(slotId)}
                          disabled={busy}
                        >
                          + {t("lore.slot.fillImages", { defaultValue: "补上这组图" })}
                        </button>
                      </div>
                    ) : (
                      section.images.map(renderImageCard)
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className={styles.colFootNote}>
            {t("lore.detail.imagesFootNote", { defaultValue: "文字描述供纯文本模型阅读，也用于图库检索。" })}
            {imgSections.length > 0 && (
              <div className={styles.imgSlotNote}>
                {t("lore.slot.imageStorageNote", { defaultValue: "※ 分组写入 images.md 的 slot 行" })}
              </div>
            )}
          </div>
        </div>
        )}
      </div>
      </>)}

      {/* 分支之外：⋯ 菜单从 crumbBar 打开，阅读/管理两态都要能用 */}
      {moreMenu && (
        <ContextMenu
          x={moreMenu.x}
          y={moreMenu.y}
          items={([
            { kind: "item", icon: <Sparkles size={13} />, label: t("lore.avatarGen.title"),
              disabled: busy || !projectPath, action: () => setImagePurpose("avatar") },
            { kind: "divider" },
            ...presentationItems(entity, busy || editing),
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
    </div>
  );
}
