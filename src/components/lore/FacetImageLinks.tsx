import { ImageOff, Link2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { resolveFacetImages, type LoreEntity, type LoreFacet, type LoreImage } from "../../lib/lore";
import styles from "./FacetImageLinks.module.css";

export function galleryFacetIndex(entity: LoreEntity): Map<string, LoreFacet[]> {
  const result = new Map<string, LoreFacet[]>();
  for (const facet of entity.facets) {
    for (const image of resolveFacetImages(entity, facet)) {
      const facets = result.get(image.file);
      if (facets) facets.push(facet);
      else result.set(image.file, [facet]);
    }
  }
  return result;
}

export function FacetImageThumbnails({
  entity,
  facet,
  thumbnails,
  onPreview,
}: {
  entity: LoreEntity;
  facet: LoreFacet;
  thumbnails: Record<string, string>;
  onPreview: (image: LoreImage) => void;
}) {
  const { t } = useTranslation();
  if (!facet.imageIds?.length) return null;
  const images = resolveFacetImages(entity, facet);
  const missing = new Set(facet.imageIds).size - images.length;
  return (
    <div className={styles.facetThumbnails} role="group" aria-label={t("lore.facetImages.title")}>
      {images.map((image) => (
        <button
          type="button"
          key={image.file}
          className={styles.compactThumb}
          aria-label={t("lore.facetImages.preview", { file: image.file })}
          title={image.desc || image.file}
          onClick={(event) => { event.stopPropagation(); onPreview(image); }}
        >
          <FacetImageThumb src={thumbnails[image.absPath]} />
        </button>
      ))}
      {missing > 0 && (
        <span className={styles.missingCount}>
          <ImageOff size={13} aria-hidden /> {t("lore.facetImages.missingCount", { count: missing })}
        </span>
      )}
    </div>
  );
}

export function GalleryFacetLinks({
  facets,
  onNavigate,
}: {
  facets: LoreFacet[];
  onNavigate: (file: string) => void;
}) {
  const { t } = useTranslation();
  if (!facets.length) return null;
  return (
    <div className={styles.galleryLinks}>
      <Link2 size={13} aria-hidden />
      <span>{t("lore.facetImages.relatedFacets")}</span>
      {facets.map((facet) => (
        <button
          type="button"
          key={facet.file}
          className={styles.facetLink}
          onClick={(event) => { event.stopPropagation(); onNavigate(facet.file); }}
        >
          {facet.title}
        </button>
      ))}
    </div>
  );
}

export function FacetImageThumb({ src }: { src?: string }) {
  return src
    ? <img className={styles.thumbImage} src={src} alt="" />
    : <ImageOff size={16} aria-hidden />;
}
