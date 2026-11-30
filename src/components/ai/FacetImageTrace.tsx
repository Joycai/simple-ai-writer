import { useTranslation } from "react-i18next";
import type { FacetImageReport } from "../../lib/context/facetImages";

const statuses = ["sent", "description-only", "budget", "description-budget", "unavailable", "duplicate"] as const;

export function FacetImageTrace({ images, className }: {
  images: readonly FacetImageReport[] | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!images?.length) return null;
  const groups = new Map<string, FacetImageReport[]>();
  for (const image of images) {
    const key = JSON.stringify([image.entityDir, image.facetFile]);
    const group = groups.get(key);
    if (group) group.push(image);
    else groups.set(key, [image]);
  }
  return (
    <div className={className}>
      {[...groups].map(([key, group]) => (
        <div key={key}>
          {group[0].facetTitle}{" · "}
          {statuses.flatMap((status) => {
            const count = group.filter((image) => image.status === status || (status === "description-only"
              && image.descriptionIncluded && (image.status === "budget" || image.status === "unavailable"))).length;
            return count ? [t(`ai.panel.facetImageTrace.${status}`, { count })] : [];
          }).join(" · ")}
        </div>
      ))}
    </div>
  );
}
