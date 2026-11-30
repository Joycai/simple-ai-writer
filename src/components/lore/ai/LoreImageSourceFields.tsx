import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LoreEntity } from "../../../lib/lore";
import { previewLoreAvatarSources, type LoreAvatarModelSettings } from "../../../lib/lore/avatarGeneration";
import type { LoreAvatarTarget } from "../../../lib/lore/avatarSources";
import { previewLoreGallerySources } from "../../../lib/lore/galleryGeneration";
import { useImageThumbnails } from "../useImageDataUrl";
import styles from "./LoreAvatarModal.module.css";

type SourcePreview = Awaited<ReturnType<typeof previewLoreAvatarSources>>;

interface Props {
  target: LoreAvatarTarget;
  modelId: string | null;
  settings: LoreAvatarModelSettings;
  gallery: boolean;
  ready: boolean;
  disabled: boolean;
  entity: LoreEntity;
  facetFiles?: string[];
  referenceFiles?: string[] | null;
  onFacets: (files: string[]) => void;
  onReferences: (files: string[]) => void;
}

function toggle(values: string[], value: string) {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value];
}

export function LoreImageSourceFields({
  target, modelId, settings, gallery, ready, disabled, entity, facetFiles, referenceFiles, onFacets, onReferences,
}: Props) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<SourcePreview | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  // Polling the persisted draft yields new arrays even when its selections
  // are unchanged. Refresh the source preview only when a selection changes.
  const sourceSelection = JSON.stringify({ facetFiles: facetFiles ?? [], referenceFiles: referenceFiles ?? null });
  const images = (gallery ? preview?.sources.images : preview?.references) ?? [];
  const thumbnails = useImageThumbnails(images.map(image => image.path), 96);
  const sent = new Set(preview?.references.map(reference => reference.file));
  const checked = referenceFiles ?? [...sent];

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    setLoading(true);
    setFailed(false);
    const request = gallery
      ? previewLoreGallerySources(target, modelId, settings, JSON.parse(sourceSelection) as {
        facetFiles: string[];
        referenceFiles: string[] | null;
      })
      : previewLoreAvatarSources(target, modelId, settings);
    void request.then(next => {
      if (alive) setPreview(next);
    }).catch(cause => {
      if (!alive) return;
      console.warn("[LoreImageSourceFields] source preview failed", cause);
      setFailed(true);
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [target, modelId, settings, gallery, ready, entity, sourceSelection]);

  return (
    <details className={styles.sources} open={gallery || undefined}>
      <summary>
        <ChevronRight size={15} aria-hidden="true" />
        <span>{t("lore.avatarGen.sources")}</span>
        {preview && !failed && (
          <span className={styles.sourceCount}>
            {t("lore.avatarGen.sourceCounts", { textCount: preview.sources.texts.length, imageCount: preview.references.length })}
          </span>
        )}
      </summary>
      <div className={styles.sourceContent} aria-busy={loading}>
        {failed ? <p role="status">{t("lore.avatarGen.sourcesFailed")}</p>
          : !preview ? <p>{t("lore.avatarGen.loadingSources")}</p>
          : <ul className={styles.sourceList}>
            {preview.sources.texts.map(source => <li key={source.file}>{source.title}<small>{source.file}</small></li>)}
          </ul>}
        {gallery && entity.facets.length > 0 && (
          <fieldset className={styles.sourceFieldset} disabled={disabled}>
            <legend>{t("lore.imageGen.facetsLabel")}</legend>
            <div className={styles.chips}>
              {entity.facets.map(facet => (
                <button key={facet.file} type="button" aria-pressed={facetFiles?.includes(facet.file) ?? false}
                  onClick={() => onFacets(toggle(facetFiles ?? [], facet.file))}>
                  {facet.title}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        {preview && !failed && (
          gallery ? preview.referenceStatus === "supported" && images.length > 0 && (
            <details className={styles.references}>
              <summary>
                <ChevronRight size={13} aria-hidden="true" />
                {t("lore.imageGen.sendReferences", { count: preview.references.length })}
              </summary>
              <ul className={styles.sourceList}>
                {images.map(reference => (
                  <li key={reference.path}>
                    <label>
                      <input type="checkbox" checked={checked.includes(reference.file)} disabled={disabled}
                        onChange={() => onReferences(toggle(checked, reference.file))} />
                      {thumbnails[reference.path] && <img alt="" src={thumbnails[reference.path]} />}
                      <span>{reference.file}</span>
                      {sent.has(reference.file) && <small>{t("lore.imageGen.referenceSent")}</small>}
                    </label>
                  </li>
                ))}
              </ul>
            </details>
          ) : images.length > 0 && (
            <ul className={styles.sourceList}>
              {images.map(reference => (
                <li key={reference.path}>
                  {thumbnails[reference.path] && <img alt="" src={thumbnails[reference.path]} />}
                  <span>{reference.file}</span>
                </li>
              ))}
            </ul>
          )
        )}
        {preview && !failed && preview.sources.images.length > preview.references.length
          && (preview.referenceStatus !== "supported" || !gallery || checked.length > preview.references.length) && (
          <p>{t(preview.referenceStatus === "supported" ? "lore.avatarGen.referenceLimit" : "lore.avatarGen.referenceSkip")}</p>
        )}
      </div>
    </details>
  );
}
