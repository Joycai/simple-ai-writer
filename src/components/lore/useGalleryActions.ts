import { useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  type LoreEntity,
  type LoreFacet,
  type LoreImage,
  addLoreImage,
  setEntityCover,
  updateLoreImageDesc,
  updateLoreImageSlot,
  removeLoreImage,
} from "../../lib/lore";
import { connOptions } from "../../lib/ai/conn";
import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { useAiStore } from "../../stores/aiStore";
import { loadApiKey } from "../../lib/keyStore";
import { chainCanSeeImages, resolveVisionConn } from "../../lib/agent/subagentModel";
import { describeLoreImage } from "../../lib/lore/vision";
import { IMAGE_EXTENSIONS, readImageBytes } from "../../lib/fs/images";
import { imageForModel } from "../../lib/image/normalize";
import { baseName } from "../../lib/paths";

interface GalleryActionsProps {
  projectPath: string | null;
  busy: boolean;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  entity: LoreEntity;
  refresh: () => Promise<void>;
  i18n: ReturnType<typeof useTranslation>["i18n"];
  linkedFacets: Map<string, LoreFacet[]>;
  t: ReturnType<typeof useTranslation>["t"];
  isZh: boolean;
}

export function useGalleryActions({
  projectPath, busy, setBusy, entity, refresh, i18n, linkedFacets, t, isZh,
}: GalleryActionsProps) {
  // Gallery edit state
  const [editingFile, setEditingFile] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  /** Image slot picked in the open edit area (屏 22); null = 未归类. */
  const [editingSlot, setEditingSlot] = useState<string | null>(null);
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
  return { editingFile, handleSetCover, handleAiDesc, visionReady, aiDescFile, startEdit,
    handleRemove, editingDraft, setEditingDraft, editingSlot, setEditingSlot, commitEdit,
    cancelEdit, handleAddImages };
}
