import { useTranslation } from "react-i18next";
import { X, ChevronLeft, ChevronRight } from "lucide-react";
import { type LoreEntity, type LoreImage } from "../../lib/lore";
import { ModalShell } from "../common/ModalShell";
import styles from "./LoreDetail.module.css";

interface EntryLightboxProps {
  previewImg: LoreImage | null;
  setPreviewIndex: React.Dispatch<React.SetStateAction<number | null>>;
  lightboxCloseRef: React.RefObject<(() => void) | null>;
  moveLightbox: (direction: -1 | 1) => void;
  entity: LoreEntity;
  t: ReturnType<typeof useTranslation>["t"];
  closeLightbox: () => void;
  lightboxUrl: string | null;
  imageDataUrls: Record<string, string>;
  previewIndex: number | null;
  handleSetCover: (file: string) => Promise<void>;
  busy: boolean;
}

export function EntryLightbox({
  previewImg, setPreviewIndex, lightboxCloseRef, moveLightbox, entity, t, closeLightbox,
  lightboxUrl, imageDataUrls, previewIndex, handleSetCover, busy,
}: EntryLightboxProps) {
  return (
    <>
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
    </>
  );
}
