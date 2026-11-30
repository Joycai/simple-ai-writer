// The same snapshot feeds the model, the backup and the compare-and-swap publish.
import { fileExists, readDir, readFile, makeDir, writeFile } from "../fs/fileio";
import { parseFrontmatter } from "../fs/markdown";
import i18n from "../../i18n";
import { facetFileName, parseFacetMeta, serializeFacetFrontmatter } from "./entity";
import { RESERVED_ENTITY_FILES, type LoreStateGroup } from "./model";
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
  const existingFacets = members.flatMap(({ facet, raw }) => facet ? [{
    file: facet.file, title: facet.title, keys: facet.keys, group: facet.group, body: parseFrontmatter(raw).content,
  }] : []);
  return { dir, index, header, body, definition, members, existingFacets, names: entries.map((e) => e.name) };
}

type SplitSource = Awaited<ReturnType<typeof readSplitSource>>;

/** IDs win over labels. Older or imported manifests can contain duplicate labels. */
function resolveSplitGroup(group: string | null, definitions: readonly LoreStateGroup[]) {
  if (!group || definitions.some((definition) => definition.id === group)) return group;
  const matches = definitions.filter((definition) => definition.name === group);
  if (matches.length > 1) throw new Error(i18n.t("lore.split.ambiguousGroup", { group }));
  return matches[0]?.id ?? group;
}

function sourceCandidates(source: SplitSource, draft: SplitResult["facets"][number], unclaimed: SplitSource["existingFacets"]) {
  if (draft.sourceFile !== undefined) {
    const member = source.existingFacets.find((facet) => facet.file === draft.sourceFile);
    if (!member) throw new Error(i18n.t("lore.split.unclearSource", { title: draft.meta.title }));
    return [member];
  }
  // Older model responses omit sourceFile. A title or the original verbatim
  // paragraphs can identify a member; never guess among different groups.
  const named = unclaimed.filter((facet) => facet.title === draft.meta.title);
  const byBody = unclaimed.filter((facet) => facet.body.trim() === draft.content.trim());
  const both = named.filter((facet) => byBody.includes(facet));
  return both.length ? both : [...named, ...byBody];
}

export function splitDraftsForReview(source: SplitSource, drafts: SplitResult["facets"]) {
  const { groups, deleted } = source.definition.manifest;
  // An omitted source can only be inferred from members still unclaimed by
  // explicit drafts. Proposing a new same-title facet is valid in either order.
  const claimed = new Set(drafts.map((draft) => draft.sourceFile));
  const unclaimed = source.existingFacets.filter((facet) => !claimed.has(facet.file));
  return drafts.map((draft) => {
    const candidates = sourceCandidates(source, draft, unclaimed);
    let group = draft.meta.group;
    if (draft.inheritGroup && candidates.length) {
      if (candidates.some((facet) => facet.group !== candidates[0].group)) {
        throw new Error(i18n.t("lore.split.unclearSource", { title: draft.meta.title }));
      }
      group = candidates[0].group;
    }
    group = group && deleted?.includes(group) ? null : resolveSplitGroup(group, groups);
    const sourceFile = candidates.length === 1 ? candidates[0].file : undefined;
    return { sourceFile, meta: { ...draft.meta, group }, content: draft.content };
  });
}

export async function applyLoreSplit(project: string, source: SplitSource, core: string, drafts: SplitResult["facets"]) {
  const { dir, members, index, header, definition } = source;
  const manifest = structuredClone(definition.manifest);
  // Slugs may collide on a case-insensitive or Unicode-normalizing volume.
  const nameKey = (name: string) => name.normalize("NFC").toLowerCase();
  const oldFacets = members.filter((member) => member.facet);
  const originals = new Set(oldFacets.map((facet) => facet.name));
  const occupied = new Set(source.names.filter((name) => !originals.has(name)).map(nameKey));
  // Reserve unchanged source filenames before allocating new slugs. This also
  // protects their pins when a new draft precedes them in the reviewed list.
  const sourceTitles = new Map(source.existingFacets.map((facet) => [facet.file, facet.title]));
  const retained = new Map<string, SplitResult["facets"][number]>();
  for (const draft of drafts) {
    const file = draft.sourceFile;
    if (!file) continue;
    if (!sourceTitles.has(file)) throw new Error(i18n.t("lore.split.unclearSource", { title: draft.meta.title }));
    if (sourceTitles.get(file) === draft.meta.title.trim() && !retained.has(file)) {
      retained.set(file, draft);
      occupied.add(nameKey(file));
    }
  }
  // A generated slug can reuse an old spelling only if it has one possible
  // owner. Case/Unicode-equivalent siblings are distinct on some volumes.
  const reuse = new Map<string, string>();
  for (const name of originals) {
    const key = nameKey(name);
    if (reuse.has(key)) occupied.add(key);
    else reuse.set(key, name);
  }
  const changes = new Map<string, LoreFileChange>(members.map(({ name, raw, facet }) => [
    name, { file: name, expected: raw, content: null, remove: !!facet },
  ]));
  const groupIds = new Set(manifest.groups.map((g) => g.id));
  for (const draft of drafts) {
    // A retired ID must not be silently rebound through a later display name.
    if (draft.meta.group && manifest.deleted?.includes(draft.meta.group)) throw new Error(i18n.t("lore.stateGroups.conflict"));
    const meta = {
      ...draft.meta,
      group: resolveSplitGroup(draft.meta.group, manifest.groups),
      title: draft.meta.title.trim() || "未命名特征",
      keys: draft.meta.keys.map((k) => k.trim()).filter(Boolean),
    };
    if (meta.group && !groupIds.has(meta.group)) {
      const definition = defaultStateGroup(meta.group);
      if (manifest.groups.some((g) => g.name === definition.name)) throw new Error(i18n.t("lore.stateGroups.duplicateName"));
      manifest.groups.push(definition);
      groupIds.add(meta.group);
    }
    let file = draft.sourceFile;
    if (!file || retained.get(file) !== draft) {
      const slug = await facetFileName(dir, meta.title, (name) => occupied.has(nameKey(name)));
      file = reuse.get(nameKey(slug)) ?? slug;
      occupied.add(nameKey(file));
    }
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
