// The same snapshot feeds the model, the backup and the compare-and-swap publish.
import { fileExists, readDir, readFile, makeDir, writeFile } from "../fs/fileio";
import i18n from "../../i18n";
import { facetFileName, parseFacetMeta, serializeFacetFrontmatter } from "./entity";
import { RESERVED_ENTITY_FILES } from "./model";
import type { SplitResult } from "./splitter";
import {
  defaultStateGroup, manifestChange, publishLoreChanges, readGroupManifest, type LoreFileChange,
} from "./stateGroups";

export async function readSplitSource(dir: string) {
  const [entries, definition] = await Promise.all([readDir(dir), readGroupManifest(dir)]);
  const index = await fileExists(dir + "/index.md") ? await readFile(dir + "/index.md") : null;
  // Keep the exact delimiter lines, even for an empty header or CRLF file.
  const header = index?.match(/^---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/)?.[0] ?? "";
  const body = index?.slice(header.length).trim() ?? "";
  const names = entries.filter((e) => !e.isDirectory && e.name.endsWith(".md") && !RESERVED_ENTITY_FILES.includes(e.name));
  const members = await Promise.all(names.map(async ({ name }) => {
    const raw = await readFile(dir + "/" + name);
    return { name, raw, facet: RESERVED_ENTITY_FILES.includes(name.toLowerCase()) ? null : parseFacetMeta(raw, name) };
  }));
  return { dir, index, header, body, definition, members, names: entries.map((e) => e.name) };
}

type SplitSource = Awaited<ReturnType<typeof readSplitSource>>;

export function splitDraftsForReview(source: SplitSource, drafts: SplitResult["facets"]) {
  const retired = new Set(source.definition.manifest.deleted);
  return drafts.map((draft) => draft.meta.group && retired.has(draft.meta.group)
    ? { ...draft, meta: { ...draft.meta, group: null } } : draft);
}

export async function applyLoreSplit(project: string, source: SplitSource, core: string, drafts: SplitResult["facets"]) {
  const { dir, members, index, header, definition } = source;
  const manifest = structuredClone(definition.manifest);
  // Slugs may collide on a case-insensitive or Unicode-normalizing volume.
  const nameKey = (name: string) => name.normalize("NFC").toLowerCase();
  const oldFacets = members.filter((member) => member.facet);
  const originals = new Set(oldFacets.map((facet) => facet.name));
  const occupied = new Set(source.names.filter((name) => !originals.has(name)).map(nameKey));
  const reuse = new Map([...originals].map((name) => [nameKey(name), name]));
  const changes = new Map<string, LoreFileChange>(members.map(({ name, raw, facet }) => [
    name, { file: name, expected: raw, content: null, remove: !!facet },
  ]));
  const groupIds = new Set(manifest.groups.map((g) => g.id));
  for (const draft of drafts) {
    const meta = {
      ...draft.meta,
      title: draft.meta.title.trim() || "未命名特征",
      keys: draft.meta.keys.map((k) => k.trim()).filter(Boolean),
    };
    if (meta.group && !groupIds.has(meta.group)) {
      // Re-check edits made on the review screen; never recreate a retired identity.
      if (manifest.deleted?.includes(meta.group)) throw new Error(i18n.t("lore.stateGroups.conflict"));
      manifest.groups.push(defaultStateGroup(meta.group));
      groupIds.add(meta.group);
    }
    const slug = await facetFileName(dir, meta.title, (name) => occupied.has(nameKey(name)));
    const key = nameKey(slug);
    const file = reuse.get(key) ?? slug;
    occupied.add(key);
    changes.set(file, {
      file,
      expected: changes.get(file)?.expected ?? null,
      content: serializeFacetFrontmatter(meta) + "\n" + draft.content.trimStart(),
    });
  }

  const backupDir = project + "/.ai-writer/backups/split-" + crypto.randomUUID();
  await makeDir(backupDir);
  if (index !== null) await writeFile(backupDir + "/index.md", index);
  for (const { name, raw } of oldFacets) await writeFile(`${backupDir}/${name}`, raw);
  const eol = index?.includes("\r\n") ? "\r\n" : "\n";
  const prefix = header && !header.endsWith("\n") ? header + eol : header;
  await publishLoreChanges(dir, [
    manifestChange(definition.raw, manifest, groupIds.size !== definition.manifest.groups.length),
    ...changes.values(),
    { file: "index.md", expected: index, content: prefix + core.trim() + eol },
  ], members.map((m) => m.name));
}
