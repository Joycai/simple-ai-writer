import { useTranslation } from "react-i18next";
import { Sparkles, Plus, Pencil, Star, Trash2, Check, X } from "lucide-react";
import { type LoreEntity, type LoreFacet, type LoreImage, imageSections } from "../../lib/lore";
import { categoryImageSlots, slotLabel } from "../../lib/profile";
import { MarkdownTextarea } from "../common/MarkdownTextarea";
import { GalleryFacetLinks } from "./FacetImageLinks";
import styles from "./LoreDetail.module.css";

interface EntryGalleryProps {
  gallery: {
    entity: LoreEntity;
    projectPath: string | null;
    imageDataUrls: Record<string, string>;
    setPreviewIndex: React.Dispatch<React.SetStateAction<number | null>>;
    imageSlots: ReturnType<typeof categoryImageSlots>;
    imgSections: ReturnType<typeof imageSections>;
  };
  edit: {
    editingFile: string | null;
    editingDraft: string;
    setEditingDraft: React.Dispatch<React.SetStateAction<string>>;
    editingSlot: string | null;
    setEditingSlot: React.Dispatch<React.SetStateAction<string | null>>;
    startEdit: (file: string, desc: string) => void;
    commitEdit: () => Promise<void>;
    cancelEdit: () => void;
  };
  actions: {
    handleSetCover: (file: string) => Promise<void>;
    handleAiDesc: (img: LoreImage) => Promise<void>;
    handleRemove: (file: string) => Promise<void>;
    handleAddImages: (slot?: string | null) => Promise<void>;
    setImagePurpose: React.Dispatch<React.SetStateAction<"avatar" | "gallery" | null>>;
  };
  state: {
    busy: boolean;
    visionReady: boolean;
    aiDescFile: string | null;
  };
  facets: {
    linkedFacets: Map<string, LoreFacet[]>;
    navigateToFacet: (file: string) => void;
  };
}

export function EntryGallery({
  gallery: { entity, projectPath, imageDataUrls, setPreviewIndex, imageSlots, imgSections },
  edit: { editingFile, editingDraft, setEditingDraft, editingSlot, setEditingSlot, startEdit,
    commitEdit, cancelEdit },
  actions: { handleSetCover, handleAiDesc, handleRemove, handleAddImages, setImagePurpose },
  state: { busy, visionReady, aiDescFile },
  facets: { linkedFacets, navigateToFacet },
}: EntryGalleryProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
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
  return (
    <>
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
    </>
  );
}
