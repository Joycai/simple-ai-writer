/** Model identity is a fallback, never an override of an author's declaration. */
import type { ImageCaps, Model } from "./configDb";
import { effectiveImageRoute, inferImageFamily } from "./imageRoute";
import { currentModelRegistry } from "./modelCatalog";

export { inferImageFamily } from "./imageRoute";

/** Derived values stay out of persistence; generic explicitly disables ID inference. */
export function resolvedImageCaps(modelId: string, caps?: ImageCaps): ImageCaps | undefined {
  if (caps?.route === "comfyui") return caps;
  const spec = caps?.dialect ? undefined : currentModelRegistry().findImageSpec(modelId);
  const dialect = caps?.dialect ?? spec?.dialect ?? inferImageFamily(modelId);
  if (!dialect) return caps;
  // GPT Image's family default is Images API regardless of the channel's protocol.
  const gptImageEdits = (dialect === "gpt-image-2" || dialect === "gpt-image-2.5")
    && effectiveImageRoute("openai", { ...caps, dialect }) === "images-api";
  const maxRefs = spec?.maxRefs ?? (
    gptImageEdits ? 16
      : dialect === "grok-imagine" ? 3
        : dialect === "nanobanana-2" ? 14
          : dialect === "seedream-5-pro" ? 10
            : dialect === "seedream-5-lite" || dialect === "seedream-4" ? 14 : undefined
  );
  const edit = spec?.edit ?? (dialect !== "generic");
  return { ...(edit ? { edit: true } : {}), ...(maxRefs ? { maxRefs } : {}), ...caps, dialect };
}

export function withImageFamily<T extends Pick<Model, "modelId" | "caps">>(model: T): T {
  return { ...model, caps: resolvedImageCaps(model.modelId, model.caps) };
}
