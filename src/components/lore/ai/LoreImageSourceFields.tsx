import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LoreEntity } from "../../../lib/lore";
import { previewLoreAvatarSources, type LoreAvatarModelSettings } from "../../../lib/lore/avatarGeneration";
import { selectLoreReferenceImages, type LoreAvatarTarget } from "../../../lib/lore/avatarSources";
import { previewLoreGallerySources } from "../../../lib/lore/galleryGeneration";
import { useImageThumbnails } from "../useImageDataUrl";
import styles from "./LoreAvatarModal.module.css";

type SourcePreview = Awaited<ReturnType<typeof previewLoreAvatarSources | typeof previewLoreGallerySources>>;
type SourceSelection = { facetFiles: string[] | null; referenceFiles?: string[] | null };

interface Props {
  target: LoreAvatarTarget;
  modelId: string | null;
  settings: LoreAvatarModelSettings;
  gallery: boolean;
  ready: boolean;
  disabled: boolean;
  entity: LoreEntity;
  facetFiles?: string[] | null;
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
  const selectedFacets = gallery ? facetFiles ?? [] : facetFiles ?? entity.facets.map(facet => facet.file);
  const sourceSelection = JSON.stringify(gallery
    ? { facetFiles: facetFiles ?? [], referenceFiles: referenceFiles ?? null }
    : { facetFiles: facetFiles ?? null });
  const images = preview?.referenceStatus === "supported" ? preview.sources.images : [];
  const thumbnails = useImageThumbnails(images.map(image => image.path), 96);
  const avatarLimit = preview && "referenceLimit" in preview ? preview.referenceLimit : 0;
  const sentFiles = (gallery || referenceFiles == null ? preview?.references ?? []
    : selectLoreReferenceImages(images, referenceFiles, avatarLimit)).map(reference => reference.file);
  const sent = new Set(sentFiles);
  const checked = gallery ? referenceFiles ?? sentFiles : sentFiles;
  const showReferences = !failed && images.length > 0 && (gallery || avatarLimit > 0);
  const references = showReferences && (
    <details className={styles.references} open={!gallery || undefined}>
      <summary>
        <ChevronRight size={13} aria-hidden="true" />
        {t("lore.imageGen.sendReferences", { count: sent.size })}
      </summary>
      {!gallery && <p>{t("lore.avatarGen.referenceCapacity", { count: avatarLimit })}</p>}
      <ul className={styles.sourceList}>
        {images.map(reference => {
          const selected = checked.includes(reference.file);
          const atCapacity = !gallery && avatarLimit > 1 && checked.length >= avatarLimit;
          return (
            <li key={reference.path}>
              <label>
                <input type="checkbox" checked={selected} disabled={disabled || (!gallery && loading) || (atCapacity && !selected)}
                  onChange={() => onReferences(!gallery && avatarLimit === 1 && !selected
                    ? [reference.file] : toggle(checked, reference.file))} />
                {thumbnails[reference.path] && <img alt="" src={thumbnails[reference.path]} />}
                <span>{reference.file}</span>
                {sent.has(reference.file) && <small>{t("lore.imageGen.referenceSent")}</small>}
              </label>
            </li>
          );
        })}
      </ul>
    </details>
  );

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    setLoading(true);
    setFailed(false);
    const parsed = JSON.parse(sourceSelection) as SourceSelection;
    const request = !gallery
      ? previewLoreAvatarSources(target, modelId, settings, parsed.facetFiles)
      : previewLoreGallerySources(target, modelId, settings, {
          facetFiles: parsed.facetFiles ?? [],
          referenceFiles: parsed.referenceFiles ?? null,
        });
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
  }, [target, modelId, settings, ready, entity, gallery, sourceSelection]);

  return (
    <details className={styles.sources} open={gallery || undefined}>
      <summary>
        <ChevronRight size={15} aria-hidden="true" />
        <span>{t("lore.avatarGen.sources")}</span>
        {preview && !failed && (
          <span className={styles.sourceCount}>
            {t("lore.avatarGen.sourceCounts", { textCount: preview.sources.texts.length, imageCount: sent.size })}
          </span>
        )}
      </summary>
      <div className={styles.sourceContent} aria-busy={loading}>
        {!gallery && references}
        {failed ? <p role="status">{t("lore.avatarGen.sourcesFailed")}</p>
          : !preview ? <p>{t("lore.avatarGen.loadingSources")}</p>
          : <ul className={styles.sourceList}>
            {preview.sources.texts.map(source => <li key={source.file}>{source.title}<small>{source.file}</small></li>)}
          </ul>}
        {entity.facets.length > 0 && (
          <fieldset className={styles.sourceFieldset} disabled={disabled}>
            <legend>{t("lore.imageGen.facetsLabel")}</legend>
            <div className={styles.chips}>
              {entity.facets.map(facet => (
                <button key={facet.file} type="button" aria-pressed={selectedFacets.includes(facet.file)}
                  onClick={() => onFacets(toggle(selectedFacets, facet.file))}>
                  {facet.title}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        {gallery && references}
        {preview && !failed && preview.sources.images.length > sent.size
          && (preview.referenceStatus !== "supported" || (gallery && checked.length > sent.size)) && (
          <p>{t(preview.referenceStatus === "supported" ? "lore.avatarGen.referenceLimit" : "lore.avatarGen.referenceSkip")}</p>
        )}
      </div>
    </details>
  );
}
