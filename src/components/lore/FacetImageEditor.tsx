import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ImageOff, Images, Upload, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IMAGE_EXTENSIONS, isImagePath } from "../../lib/fs/images";
import { resolveFacetImages, type FacetImageDraft, type LoreImage } from "../../lib/lore";
import { ModalShell } from "../common/ModalShell";
import { FacetImageThumb } from "./FacetImageLinks";
import { useImageDataUrl } from "./useImageDataUrl";
import gallery from "./LoreDetail.module.css";
import styles from "./FacetImageEditor.module.css";

export type FacetImageSelection = Exclude<FacetImageDraft, { kind: "upload" }>
  | { kind: "upload"; key: string; file: File; sendToModel?: boolean };

type Preview = { name: string; desc?: string; path?: string; fallback?: string; upload?: File };

function useFilePreview(file?: File): string | undefined {
  const [preview, setPreview] = useState<{ file: File; url: string }>();
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return preview?.file === file ? preview?.url : undefined;
}

function UploadThumbnail({ file }: { file: File }) {
  return <FacetImageThumb src={useFilePreview(file)} />;
}

function ImagePreview({ image, onClose }: { image: Preview; onClose: () => void }) {
  const { t } = useTranslation();
  const closeRef = useRef<(() => void) | null>(null);
  const diskUrl = useImageDataUrl(image.path ?? null);
  const uploadUrl = useFilePreview(image.upload);
  const src = uploadUrl ?? diskUrl ?? image.fallback;
  return (
    <ModalShell overlayClassName={gallery.lightbox} focusScopeLabel={image.name} closeRef={closeRef} onClose={onClose}>
      <div className={gallery.lightboxDialog}>
        <button
          type="button"
          className={gallery.lightboxClose}
          onClick={() => closeRef.current?.()}
          aria-label={t("common.close")}
        >
          <X size={20} strokeWidth={1.8} />
        </button>
        <figure className={gallery.lightboxStage}>
          {src && <img src={src} alt={image.desc || image.name} className={gallery.lightboxImg} />}
          <figcaption className={gallery.lightboxCaption}>
            <div className={gallery.lightboxFile}>{image.name}</div>
            {image.desc && <div className={gallery.lightboxDesc}>{image.desc}</div>}
          </figcaption>
        </figure>
      </div>
    </ModalShell>
  );
}

export function FacetImageEditor({
  images,
  thumbnails,
  selections,
  setSelections,
  disabled,
}: {
  images: LoreImage[];
  thumbnails: Record<string, string>;
  selections: FacetImageSelection[];
  setSelections: Dispatch<SetStateAction<FacetImageSelection[]>>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const pickerId = useId();
  const input = useRef<HTMLInputElement>(null);
  const pickerPanel = useRef<HTMLDivElement>(null);
  const [showPicker, setShowPicker] = useState(false);
  const [query, setQuery] = useState("");
  const [uploadError, setUploadError] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  useEffect(() => {
    if (showPicker) pickerPanel.current?.scrollIntoView({ block: "nearest" });
  }, [showPicker]);
  const search = query.trim().toLocaleLowerCase();
  const shown = showPicker
    ? images.filter((image) => `${image.file} ${image.desc}`.toLocaleLowerCase().includes(search))
    : [];
  const savedLinks = new Set(resolveFacetImages({ images }, {
    imageIds: selections.flatMap((item) => item.kind === "id" ? [item.id] : []),
  }));
  const selectedFor = (image: LoreImage, item: FacetImageSelection) =>
    (item.kind === "id" && item.id === image.id && savedLinks.has(image)) ||
    (item.kind === "existing" && item.file === image.file && item.expectedId === (image.id ?? null));

  const choose = (image: LoreImage, checked: boolean) => {
    setSelections((current) => {
      if (!checked) return current.filter((item) => !selectedFor(image, item));
      if (current.some((item) => selectedFor(image, item))) return current;
      // Choosing the current image expressly replaces a stale draft of this filename.
      const next = current.filter((item) => item.kind !== "existing" || item.file !== image.file);
      return [...next, { kind: "existing", file: image.file, expectedId: image.id ?? null }];
    });
  };

  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <div className={styles.headingRow}>
        <h3 id={headingId} className={styles.heading}>{t("lore.facetImages.title")}</h3>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            aria-expanded={showPicker}
            aria-controls={showPicker ? pickerId : undefined}
            onClick={() => { setShowPicker((open) => !open); setQuery(""); }}
            disabled={disabled}
          >
            <Images size={13} aria-hidden /> {t("lore.facetImages.choose")}
          </button>
          <button type="button" className={styles.action} onClick={() => input.current?.click()} disabled={disabled}>
            <Upload size={13} aria-hidden /> {t("lore.facetImages.upload")}
          </button>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            aria-label={t("lore.facetImages.upload")}
            accept={IMAGE_EXTENSIONS.map((ext) => `.${ext}`).join(",")}
            disabled={disabled}
            onChange={(event) => {
              const files = [...(event.currentTarget.files ?? [])];
              const valid = files.filter((file) => isImagePath(file.name));
              setUploadError(valid.length !== files.length);
              const staged = valid.map((file) => ({ kind: "upload" as const, key: crypto.randomUUID(), file }));
              setSelections((current) => [...current, ...staged]);
              event.currentTarget.value = "";
            }}
          />
        </div>
      </div>
      <p className={styles.hint}>{t("lore.facetImages.hint")}</p>
      {uploadError && <p className={styles.missing} role="status">{t("lore.facetImages.unsupported")}</p>}
      {!!selections.length && (
        <div className={styles.selection}>
          {selections.map((item, index) => {
            const image = item.kind === "upload" ? undefined : images.find((candidate) => selectedFor(candidate, item));
            const name = item.kind === "upload" ? item.file.name : (image?.file ?? t("lore.facetImages.missing"));
            const key = item.kind === "upload" ? item.key : item.kind === "existing" ? item.file : item.id;
            const open = () => {
              if (item.kind === "upload") setPreview({ name, upload: item.file });
              else if (image) setPreview({ name, desc: image.desc, path: image.absPath, fallback: thumbnails[image.absPath] });
            };
            return (
              <div key={`${item.kind}:${key}`} className={styles.tile}>
                {item.kind === "upload" || image ? (
                  <button type="button" className={styles.tilePreview} onClick={open} aria-label={t("lore.facetImages.preview", { file: name })} title={image?.desc || name} disabled={disabled}>
                    {item.kind === "upload" ? <UploadThumbnail file={item.file} /> : <FacetImageThumb src={image && thumbnails[image.absPath]} />}
                  </button>
                ) : <div className={styles.tilePlaceholder}><ImageOff size={17} aria-hidden /></div>}
                <div className={styles.tileCaption}>
                  <span className={item.kind !== "upload" && !image ? styles.missingLabel : undefined} title={name}>{name}</span>
                  <button
                    type="button"
                    className={styles.unlink}
                    onClick={() => setSelections((current) => current.filter((_, i) => i !== index))}
                    aria-label={t("lore.facetImages.unlink", { file: name })}
                    title={t("lore.facetImages.unlink", { file: name })}
                    disabled={disabled}
                  >
                    <X size={13} aria-hidden />
                  </button>
                </div>
                <label className={styles.sendOption}>
                  <input
                    type="checkbox"
                    aria-label={t("lore.facetImages.sendToModelForImage", { file: name })}
                    checked={item.sendToModel === true}
                    onChange={(event) => {
                      const sendToModel = event.currentTarget.checked;
                      setSelections((current) => current.map((selection, i) =>
                        i === index ? { ...selection, sendToModel } : selection));
                    }}
                    disabled={disabled}
                  />
                  {t("lore.facetImages.sendToModel")}
                </label>
              </div>
            );
          })}
        </div>
      )}
      {showPicker && (
        // An in-flow panel stays inside the form scroll area, even in short windows.
        <div id={pickerId} ref={pickerPanel} className={styles.picker} role="group" aria-label={t("lore.facetImages.choose")}>
          {images.length > 0 && (
            <input
              className={styles.search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("lore.facetImages.search")}
              aria-label={t("lore.facetImages.search")}
              autoFocus
            />
          )}
          {shown.length > 0 ? (
            <div className={styles.options}>
              {shown.map((image) => (
                <label key={image.file} className={styles.option} title={image.desc || image.file}>
                  <span className={styles.optionThumb}>
                    <FacetImageThumb src={thumbnails[image.absPath]} />
                  </span>
                  <span className={styles.optionName}>{image.file}</span>
                  <input type="checkbox" checked={selections.some((item) => selectedFor(image, item))} onChange={(event) => choose(image, event.target.checked)} disabled={disabled} />
                </label>
              ))}
            </div>
          ) : (
            <p className={styles.empty}>{t(images.length ? "lore.facetImages.noMatches" : "lore.facetImages.empty")}</p>
          )}
        </div>
      )}
      {preview && <ImagePreview image={preview} onClose={() => setPreview(null)} />}
    </section>
  );
}
