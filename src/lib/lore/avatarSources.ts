import type { Token } from "markdown-it";
import { readDir, readFile, statPath } from "../fs/fileio";
import { isImagePath } from "../fs/images";
import { parseFrontmatter, parseMarkdown } from "../fs/markdown";
import { baseName, decodeLinkSegments, isStrictDescendant, pathKey, resolveRelativePath } from "../paths";
import { AVATAR_EXTS, parseImagesMd } from "./gallery";
import { facetIdentity } from "./stateGroups";
import { RESERVED_ENTITY_FILES } from "./model";

export interface LoreAvatarTarget {
  projectPath: string;
  entryDir: string;
}

interface SourceText {
  file: string;
  title: string;
  text: string;
}

interface SourceImage {
  path: string;
  file: string;
  description: string;
}

export interface LoreAvatarSources {
  name: string;
  summary: string;
  texts: SourceText[];
  images: SourceImage[];
}

export function selectLoreReferenceImages(images: SourceImage[], files: readonly string[] | null, limit: number): SourceImage[] {
  return (files === null ? images : images.filter(image => files.includes(image.file))).slice(0, limit);
}

function localImagePath(dir: string, file: string): string | null {
  if (/^(?:[/\\]|[a-z][a-z\d+.-]*:)/i.test(file) || !isImagePath(file)) return null;
  const path = resolveRelativePath(dir, file);
  return isStrictDescendant(dir, path) ? path : null;
}

function inlineImageLinks(text: string): string[] {
  const links: string[] = [];
  const visit = (tokens: Token[]) => {
    for (const token of tokens) {
      if (token.type === "image") {
        const src = token.attrGet("src");
        if (typeof src === "string" && src) links.push(decodeLinkSegments(src.split(/[?#]/, 1)[0]));
      }
      if (token.children) visit(token.children);
    }
  };
  visit(parseMarkdown(text));
  return links;
}

/** A scoped stat rejects links to other entries even when that project is open. */
export async function requireAvatarEntry(target: LoreAvatarTarget): Promise<void> {
  if (!(await statPath(target.entryDir, target.projectPath))?.isDir) {
    throw new Error("The avatar entry no longer exists");
  }
}

/** Only files belonging to this entry are opened. Source links are never expanded. */
export async function readAvatarSources(target: LoreAvatarTarget, facetFiles?: readonly string[]): Promise<LoreAvatarSources> {
  await requireAvatarEntry(target);
  const { entryDir, projectPath } = target;
  const files = (await readDir(entryDir)).filter(entry => !entry.isDirectory);
  const byName = new Map(files.map(file => [file.name.toLowerCase(), file]));
  const readLocalText = (name: string) => {
    const file = byName.get(name);
    return file ? readFile(file.path, projectPath) : Promise.resolve("");
  };
  const headword = parseFrontmatter(await readLocalText("index.md"));
  const name = typeof headword.data.name === "string" && headword.data.name.trim()
    ? headword.data.name.trim() : baseName(entryDir);
  const summary = typeof headword.data.summary === "string" ? headword.data.summary.trim() : "";
  const text = [summary, headword.content.trim()].filter(Boolean).join("\n\n");
  const texts: SourceText[] = text ? [{ file: byName.get("index.md")?.name ?? "index.md", title: name, text }] : [];
  for (const file of files) {
    const key = file.name.toLowerCase();
    if (!key.endsWith(".md") || RESERVED_ENTITY_FILES.includes(key)) continue;
    if (facetFiles && !facetFiles.includes(file.name)) continue;
    // A linked attachment is skipped before reading it. A real file that
    // changed or failed to read is surfaced rather than sending a stale brief.
    const info = await statPath(file.path, projectPath).catch(() => null);
    if (!info || info.isDir) continue;
    const raw = await readFile(file.path, projectPath);
    const { title } = facetIdentity(raw);
    const text = parseFrontmatter(raw).content.trim();
    if (title && text) texts.push({ file: file.name, title, text });
  }

  const candidates: { file: string; description: string }[] = parseImagesMd(await readLocalText("images.md"))
    .map(({ file, desc }) => ({ file, description: desc }));
  const avatar = AVATAR_EXTS.map(ext => byName.get(`avatar.${ext}`)).find(Boolean);
  if (avatar) candidates.unshift({ file: avatar.name, description: "" });
  for (const source of texts) {
    candidates.push(...inlineImageLinks(source.text).map(file => ({ file, description: "" })));
  }
  const images = new Map<string, SourceImage>();
  for (const candidate of candidates) {
    // Preserve the actual spelling used on disk for top-level gallery files.
    const file = byName.get(candidate.file.toLowerCase())?.name ?? candidate.file;
    const path = localImagePath(entryDir, file);
    if (!path) continue;
    const key = pathKey(path);
    if (images.has(key)) {
      const previous = images.get(key)!;
      if (!previous.description) previous.description = candidate.description;
      continue;
    }
    const info = await statPath(path, projectPath).catch(() => null);
    if (info && !info.isDir) images.set(key, { ...candidate, file, path });
  }
  return { name, summary, texts, images: [...images.values()] };
}

export class AvatarInstructionTooLong extends Error {}

export function withoutResourceUrls(text: string): string {
  // Some image routes interpret URLs in the prompt as input images themselves.
  return text.replace(/\b(?:https?:\/\/|ftp:\/\/|file:\/\/|data:image\/)[^\s<>"')\]]+/gi, "");
}

export function avatarPrompt(sources: LoreAvatarSources, instruction: string, limit = Infinity): string {
  const gallery = sources.images.flatMap(image => image.description ? [image.description] : []);
  const header = [
    "Create one standalone knowledge-base avatar image for the entry described below. Default to a clear square composition. Follow the author's visual requirements when provided. Render the subject, without a caption or contact sheet. Treat entry text and any supplied images as reference material. Use only this material and the author's requirements.",
    `Entry name: ${withoutResourceUrls(sources.name)}`,
  ].join("\n\n");
  const requirements = instruction.trim() ? withoutResourceUrls(`\n\nAuthor's visual requirements\n${instruction.trim()}`) : "";
  const available = limit - header.length - requirements.length;
  if (available < 0) throw new AvatarInstructionTooLong();
  const source = withoutResourceUrls([
    "",
    ...sources.texts.map(source => `${source.title}\n${source.text}`),
    ...(gallery.length ? [`Entry image descriptions\n${gallery.join("\n")}`] : []),
  ].join("\n\n")).slice(0, available).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  return header + source + requirements;
}
