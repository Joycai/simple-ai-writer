/**
 * Vertex AI channel address helpers.
 *
 * The drawer exposes two author-friendly fields — Project ID and Region — as
 * a view over the channel's `host` and its Gemini route `path`, with no extra
 * database columns:
 *   - both empty → global host `https://aiplatform.googleapis.com`, default route `/v1/publishers/google`
 *   - project set → `/v1/projects/<project>/locations/<region || "global">/publishers/google`
 *   - region set (non-global) → `https://<region>-aiplatform.googleapis.com`
 *
 * Note: Vertex's `publishers.models.list` rejects API keys (401; OAuth access
 * tokens only), so model listing is unsupported with API keys and models are
 * added manually.
 */

export const VERTEX_GLOBAL_HOST = "https://aiplatform.googleapis.com";

const clean = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9-]/g, "");

/** Host and gemini route path for a project / region pair. `path: undefined` = the platform default (`/v1/publishers/google`). */
export function vertexAddress(project: string, region: string): { host: string; path: string | undefined } {
  const p = clean(project);
  const r = clean(region) || "global";
  const host = r === "global" ? VERTEX_GLOBAL_HOST : `https://${r}-aiplatform.googleapis.com`;
  return { host, path: p ? `/v1/projects/${p}/locations/${r}/publishers/google` : undefined };
}

/** The inverse, for opening an existing channel. Region `"global"` reads back as `""`. */
export function parseVertexAddress(host: string, path: string | undefined): { project: string; region: string } {
  let effectiveHost = host;
  let effectivePath = path ?? "";
  if (/^https?:\/\//i.test(effectivePath.trim())) {
    try {
      const u = new URL(effectivePath.trim());
      effectiveHost = u.origin;
      effectivePath = u.pathname;
    } catch {
      // Keep the channel host when the absolute override is not yet a valid URL.
    }
  }
  const m = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google\/?$/.exec(effectivePath);
  if (m) return { project: m[1], region: m[2] === "global" ? "" : m[2] };
  const h = /^https?:\/\/([a-z0-9-]+)-aiplatform\.googleapis\.com\/?$/i.exec(effectiveHost.trim());
  return { project: "", region: h ? h[1].toLowerCase() : "" };
}
