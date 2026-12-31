import { fileExists } from "../fs/fileio";
import { IMAGE_EXT_LIST, MAX_IMAGE_BYTES, isImagePath } from "../fs/images";
import { downscaleNote, imageForModel, type Downscaled } from "../image/normalize";
import { isHiddenFacetImageIsolated, type HiddenFacetAccess, type LoreIndex } from "../lore";
import { baseName, decodeLinkSegments, isPathWithin, isSamePath, resolveRelativePath } from "../paths";
import type { ToolResult } from "./tools";
import { findEntityByName, allEntityNames } from "./readLore";

/** Fetch one specific image from an entity's gallery (or its avatar) as
 *  visual input — the on-demand counterpart to read_lore_entity's
 *  text-only gallery listing. */
export async function readLoreImage(
  toolCallId: string,
  name: string,
  file: string,
  loreIndex: LoreIndex,
  multimodal: boolean,
  hiddenAccess?: HiddenFacetAccess,
): Promise<ToolResult> {
  if (!multimodal) {
    return { toolCallId, content: "Error: the active model is text-only and cannot accept images." };
  }

  const found = findEntityByName(loreIndex, name);
  if (!found) {
    return {
      toolCallId,
      content: `Entity "${name}" not found. Available: ${allEntityNames(loreIndex) || "none"}`,
    };
  }

  const avatarName = found.avatarPath ? baseName(found.avatarPath) : undefined;
  const wantLower = file.trim().toLowerCase();
  const matchedImg = found.images.find((i) => i.file.toLowerCase() === wantLower);
  const isolatedImg = matchedImg && isHiddenFacetImageIsolated(found, matchedImg, hiddenAccess);
  const path = avatarName && avatarName.toLowerCase() === wantLower
    ? found.avatarPath
    : (!isolatedImg ? matchedImg?.absPath : undefined);

  if (!path) {
    const available = [
      ...(avatarName ? [avatarName] : []),
      ...found.images.filter((i) => !isHiddenFacetImageIsolated(found, i, hiddenAccess)).map((i) => i.file),
    ].join(", ") || "none";
    return { toolCallId, content: `Image "${file}" not found on "${name}". Available: ${available}` };
  }

  try {
    const { dataUrl, bytes, downscaled } = await imageForModel(path);
    if (bytes.length > MAX_IMAGE_BYTES) return { toolCallId, content: tooLargeError(file, bytes.length) };
    return {
      toolCallId,
      content: `Image "${file}" from ${name}.${shrunkNote(downscaled)}`,
      imageDataUrls: [dataUrl],
    };
  } catch (e) {
    return { toolCallId, content: `Error reading "${file}": ${String(e)}` };
  }
}

function tooLargeError(label: string, bytes: number): string {
  return `Error: "${label}" is too large to attach (${(bytes / 1024 / 1024).toFixed(1)}MB, limit ${MAX_IMAGE_BYTES / 1024 / 1024}MB).`;
}

/**
 * Told to the model, not just to the author: a picture that arrived downscaled
 * is one whose fine print may no longer be legible, and a model that reads a
 * blurred label confidently is worse than one that says it cannot.
 */
export function shrunkNote(downscaled: Downscaled | undefined): string {
  return downscaled ? ` Downscaled to fit the size limit (${downscaleNote(downscaled)}).` : "";
}

/**
 * A markdown link's path, percent-decoding each segment.
 *
 * `imageMarkdown` (lib/image/assets) writes illustration links encoded, so the
 * link the model reads out of a chapter is `assets/%E7%AC%AC%E4%B8%89%E7%AB%A0/img-1.png`
 * — which names no file on disk. Tried *after* the path as given, since a
 * filename may legitimately contain a `%`.
 */
const decodeLinkPath = decodeLinkSegments;

/** What `loadProjectImage` hands back for a picture that resolved and loaded. */
interface LoadedProjectImage {
  /** `data:<mime>;base64,…`, already re-encoded smaller if the picture was over the ceilings. */
  dataUrl: string;
  /** Filename, for the caption the model reads. */
  name: string;
  /** The absolute path the picture was read from — the spelling that won. */
  path: string;
  downscaled: Downscaled | undefined;
}

/**
 * Resolve a model-supplied image path against the project and read it for a
 * model: the whole of `read_image` except the tool-result envelope, so that a
 * caller which attaches a picture to a request *before* any tool round — the
 * vision delegation — resolves paths by exactly the rules the tool would.
 * Errors come back as the text the tool would answer with, `Error:` prefix
 * included, since the delegation relays them to the same reader.
 */
export async function loadProjectImage(
  projectPath: string,
  rawPath: string,
  loreIndex?: LoreIndex,
  hiddenAccess?: HiddenFacetAccess,
): Promise<LoadedProjectImage | { error: string }> {
  // Containment is a prefix test, and every absolute path is inside the empty
  // prefix — so a surface that runs the loop without a project (the lore
  // generator passes "") would turn this into "read any image on the disk".
  // The registry's door now refuses every non-`projectFree` tool for this same
  // reason; this stays because the hazard it names is this function's own, and
  // because it answers with what *this* tool should say.
  if (!projectPath) {
    return { error: "Error: no project is open — do not call this tool here." };
  }
  const wanted = rawPath.trim();
  if (!wanted) return { error: "Error: 'path' argument is required." };

  // Relative paths resolve against the project root — `resolveRelativePath`
  // returns an absolute one unchanged, so both spellings go through one call.
  const candidates = [...new Set([wanted, decodeLinkPath(wanted)])]
    .map((p) => resolveRelativePath(projectPath, p));

  if (!candidates.some(isImagePath)) {
    return {
      error: `Error: "${wanted}" is not an image (expected one of: ${IMAGE_EXT_LIST}). Text files are read with read_file.`,
    };
  }
  const inside = candidates.filter((p) => isPathWithin(projectPath, p));
  if (!inside.length) {
    return { error: "Error: Path is outside the project folder." };
  }

  let path: string | null = null;
  for (const p of inside) {
    if (await fileExists(p)) { path = p; break; }
  }
  if (!path) {
    return {
      // Says how to build a correct path rather than just refusing: the two
      // ways to reach an image differ, and a bare "not found" leaves the model
      // retrying the same wrong spelling.
      error: `Error: no image at "${inside[0]}". Absolute paths come from list_files (its folder line + "/" + the filename); a link written inside a document — ![](assets/…) — is relative to that document's own folder, so join the two.`,
    };
  }
  if (loreIndex && hiddenAccess) {
    for (const entity of Object.values(loreIndex).flat()) {
      const matchedImg = entity.images.find((img) => isSamePath(img.absPath, path));
      if (matchedImg && isHiddenFacetImageIsolated(entity, matchedImg, hiddenAccess)) {
        return {
          error: `Error: no image at "${inside[0]}". Absolute paths come from list_files (its folder line + "/" + the filename); a link written inside a document — ![](assets/…) — is relative to that document's own folder, so join the two.`,
        };
      }
    }
  }

  try {
    const { dataUrl, bytes, downscaled } = await imageForModel(path);
    const name = baseName(path) || path;
    if (bytes.length > MAX_IMAGE_BYTES) return { error: tooLargeError(name, bytes.length) };
    return { dataUrl, name, path, downscaled };
  } catch (e) {
    return { error: `Error reading "${path}": ${String(e)}` };
  }
}

/**
 * View any image in the project as visual input — the counterpart to
 * `read_lore_image`, for pictures that don't belong to a lore entity: a
 * chapter's illustrations under its sibling `assets/`, and whatever reference
 * art the author keeps in the project folder.
 *
 * Containment is against the whole **project**, `.ai-writer` included — wider
 * than `read_file`. That tool excludes `.ai-writer` because a model tricked
 * into calling it could read `profile.json` or the lore's text back to
 * whoever planted the instruction; an image tool can't — it decodes one file,
 * by extension, into pixels the model looks at, and lore gallery images live
 * under `.ai-writer/lore/` where this tool must still reach them. Traversal
 * outside the project is still refused.
 */
export async function readProjectImage(
  toolCallId: string,
  rawPath: string,
  projectPath: string,
  multimodal: boolean,
  loreIndex?: LoreIndex,
  hiddenAccess?: HiddenFacetAccess,
): Promise<ToolResult> {
  if (!multimodal) {
    return { toolCallId, content: "Error: the active model is text-only and cannot accept images." };
  }
  const loaded = await loadProjectImage(projectPath, rawPath, loreIndex, hiddenAccess);
  if ("error" in loaded) return { toolCallId, content: loaded.error };
  return {
    toolCallId,
    content: `Image "${loaded.name}" from ${loaded.path}.${shrunkNote(loaded.downscaled)}`,
    imageDataUrls: [loaded.dataUrl],
  };
}
