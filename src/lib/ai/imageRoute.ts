/**
 * Which endpoint an image model's calls take — the one place that answers it.
 *
 * An image model carries a *declared* route (`ImageCaps.route`, empty = 自动)
 * and has an *effective* one: the declaration when there is one, else the
 * default of the protocol family its current route speaks. Every reader that
 * asks "where will this picture be drawn" — the client, the generate modal,
 * the drawer's async toggle, what a save keeps, the edit / size seeds — asks
 * here. Two readers deriving it separately is how DashScope's native route
 * broke twice: once in the client, once in the drawer that only read the
 * declaration (docs/feature/image-route.md).
 */

import type { ImageDialect } from "./imageDialects";
import { currentModelRegistry } from "./modelCatalog";
import { familyOf, type ApiStandard, type ImageRoute, type ProtocolFamily } from "./types";

export function inferImageFamily(modelId: string): ImageDialect | undefined {
  const fromCatalog = currentModelRegistry().findImageSpec(modelId)?.dialect;
  if (fromCatalog) return fromCatalog;
  const id = modelId.toLowerCase();
  if (/gpt[-_. ]image[-_. ]2[.-][56](?:\b|_)/.test(id)) return "gpt-image-2.5";
  if (/gpt[-_. ]image[-_. ]2(?:\b|_)/.test(id)) return "gpt-image-2";
  if (/nano[-_ ]?banana[-_ ]?3(?:\b|_)/.test(id)) return "nanobanana-3";
  if (/nano[-_ ]?banana[-_ ]?2(?:\b|_)|gemini[-_.]3[.-]1[-_.]flash[-_.]image(?:\b|_)/.test(id)) return "nanobanana-2";
  if (/nano[-_ ]?banana|gemini[-_.](?:2[.-]5[-_.]flash|3[-_.]pro)[-_.]image/.test(id)) return "nanobanana";
  if (/grok[-_.]imagine[-_.]image/.test(id)) return "grok-imagine";
  if (/seedream[-_.]5[.-](?:5(?:\b|_)|0[-_.](?:pro|flash))/.test(id)) return "seedream-5-pro";
  if (/seedream[-_.]5[.-]0[-_.]lite/.test(id)) return "seedream-5-lite";
  if (/seedream[-_.]4[.-][05]/.test(id)) return "seedream-4";
  if (/wan2[.-]7[-_.]image/.test(id)) return "wan2.7";
  if (/qwen[-_.]image[-_.][23][.-]0/.test(id)) return "qwen-image";
  return undefined;
}

/** Protocol-only fallback when neither a declaration nor a model family decides. */
type DerivedImageRoute = "images-api" | "gemini" | "dashscope";

/**
 * Where an undeclared model goes, per family of its current route. A `Record`
 * so the next family does not compile until it picks one — the fifth fell
 * through a `=== "gemini" ? … : "images-api"` into a 404.
 *
 * Model-family defaults below may also select chat or ark. ComfyUI is always explicit.
 */
const DERIVED: Record<ProtocolFamily, DerivedImageRoute> = {
  openai: "images-api",
  responses: "images-api",
  // Claude draws nothing; an image model here is already a mistake, and this
  // is the answer it always had.
  anthropic: "images-api",
  gemini: "gemini",
  gemini_interactions: "gemini",
  // Under `/api/v1` the only image endpoint is the native one —
  // `/images/generations` there is a 404.
  dashscope: "dashscope",
};

/** The declarations the answer depends on — structural, so `ImageCaps` and `ImageConn` both fit. */
interface ImageRouteDecl {
  route?: ImageRoute;
  dialect?: ImageDialect;
  modelId?: string;
  asyncTask?: boolean;
}

/**
 * The route this model's image calls take. `standard` is the model's current
 * route's standard (`providerFor(model).apiStandard`), not the channel's primary.
 */
export function effectiveImageRoute(standard: ApiStandard, decl?: ImageRouteDecl): ImageRoute {
  if (decl?.route) return decl.route;
  if (!decl?.dialect && decl?.modelId) {
    const catalogRoute = currentModelRegistry().findImageSpec(decl.modelId)?.route;
    if (catalogRoute) return catalogRoute;
  }
  const dialect = decl?.dialect ?? inferImageFamily(decl?.modelId ?? "");
  if (dialect?.startsWith("seedream-")) return "ark";
  if (dialect === "wan2.7" || dialect === "qwen-image") return "dashscope";
  if (dialect === "nanobanana" || dialect === "nanobanana-2" || dialect === "nanobanana-3") {
    return DERIVED[familyOf(standard)] === "gemini" ? "gemini" : "chat";
  }
  if (dialect === "gpt-image-2" || dialect === "gpt-image-2.5" || dialect === "grok-imagine") return "images-api";
  return DERIVED[familyOf(standard)];
}

/**
 * Whether the call is submitted as a DashScope async task. The flag means
 * nothing on any other route, so it is only ever read through here — a stale
 * one left on a row that moved away cannot steer another client.
 */
export function effectiveAsyncTask(standard: ApiStandard, decl?: ImageRouteDecl): boolean {
  return effectiveImageRoute(standard, decl) === "dashscope" && decl?.asyncTask === true;
}

/**
 * What every model on a route is known to do — seeded when the route becomes a
 * model's effective one. DashScope's image models all edit and write sizes
 * 宽*高; every Seedream version takes reference images (10–14).
 */
export function routeConventions(route: ImageRoute): { edit?: true; sizes?: string } {
  switch (route) {
    case "dashscope":
      return { edit: true, sizes: "1024*1024, 1328*1328" };
    case "ark":
      return { edit: true };
    default:
      return {};
  }
}
