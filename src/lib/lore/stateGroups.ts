import i18n from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { parseFrontmatter } from "../fs/markdown";
import { fileExists, readDir, readFile } from "../fs/fileio";
import { withGalleryWrite } from "./gallery";
import { RESERVED_ENTITY_FILES, STATE_GROUP_PRESETS, type StateGroupPreset, type LoreEntity, type LoreStateGroup } from "./model";

export const STATE_GROUPS_FILE = "state-groups.json";

/** An old group name is already unique inside its entry and remains a stable id after renaming. */
export function defaultStateGroup(id: string): LoreStateGroup {
  const preset = STATE_GROUP_PRESETS.find((key) => key === id);
  return {
    id,
    name: preset ? i18n.t(`lore.stateGroups.${preset}Name`) : id,
    description: i18n.t(`lore.stateGroups.${preset ?? "custom"}Description`),
  };
}

/** Prefer the stable ID. An imported manifest may have several groups with the same label. */
export function resolveGroupId(group: string | null, definitions: readonly LoreStateGroup[]) {
  if (!group || definitions.some((definition) => definition.id === group)) return group;
  const matches = definitions.filter((definition) => definition.name === group);
  if (matches.length > 1) throw new Error(i18n.t("lore.split.ambiguousGroup", { group }));
  return matches[0]?.id ?? group;
}

interface GroupManifest { version: 1 | 2; groups: LoreStateGroup[]; deleted?: string[] }

function parseDefinitions(raw: string): GroupManifest {
  const data = JSON.parse(raw);
  if ((data?.version !== 1 && data?.version !== 2) || !Array.isArray(data.groups) || !data.groups.every(
    (g: LoreStateGroup | null) => g && typeof g.id === "string" && g.id.trim() &&
      typeof g.name === "string" && g.name.trim() && typeof g.description === "string",
  ) || new Set(data.groups.map((g: LoreStateGroup) => g.id)).size !== data.groups.length) {
    throw new Error(i18n.t("lore.stateGroups.invalidFile"));
  }
  if (data.deleted !== undefined && (!Array.isArray(data.deleted) || data.deleted.some((id: unknown) => typeof id !== "string"))) {
    throw new Error(i18n.t("lore.stateGroups.invalidFile"));
  }
  const manifest: GroupManifest = data;
  const claimed = new Set<StateGroupPreset>();
  for (const group of manifest.groups) {
    const preset = group.preset ?? STATE_GROUP_PRESETS.find((id) => id === group.id);
    if (preset === undefined) continue;
    if (!STATE_GROUP_PRESETS.includes(preset) || claimed.has(preset)) throw new Error(i18n.t("lore.stateGroups.invalidFile"));
    claimed.add(preset);
  }
  if (manifest.version === 2) return manifest;
  // Early v1 manifests only kept the new UUID after recreation. Recover an
  // unambiguous template in either supported language, even after a rename.
  const missing = STATE_GROUP_PRESETS.filter((id) => !claimed.has(id) && manifest.deleted?.includes(id));
  const matches = manifest.groups.flatMap((group) => {
    if (group.preset || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(group.id)) return [];
    return missing.filter((preset) => ["en", "zh-CN"].some((lng) =>
      group.name === i18n.t(`lore.stateGroups.${preset}Name`, { lng }) ||
      group.description === i18n.t(`lore.stateGroups.${preset}Description`, { lng }),
    )).map((preset) => ({ group, preset }));
  });
  for (const match of matches) {
    if (matches.some((other) => other !== match && (other.preset === match.preset || other.group === match.group))) continue;
    match.group.preset = match.preset;
  }
  return manifest;
}

export interface LoreFileChange { file: string; expected: string | null; content: string | null; remove?: boolean }

export async function readGroupManifest(dir: string) {
  const path = `${dir}/${STATE_GROUPS_FILE}`;
  const raw = await fileExists(path) ? await readFile(path) : null;
  const manifest: GroupManifest = raw === null ? { version: 2, groups: [] } : parseDefinitions(raw);
  return { raw, manifest };
}

export function manifestChange(raw: string | null, manifest: GroupManifest, dirty: boolean): LoreFileChange {
  const content = dirty || manifest.version === 1 ? JSON.stringify({ ...manifest, version: 2 }, null, 2) + "\n" : null;
  return { file: STATE_GROUPS_FILE, expected: raw, content };
}

function conflict(): never { throw new Error(i18n.t("lore.stateGroups.conflict")); }

export async function publishLoreChanges(dir: string, files: LoreFileChange[], roster: string[] | null = null) {
  return withGalleryWrite(dir, () => publishLoreChangesLocked(dir, files, roster));
}

async function publishLoreChangesLocked(dir: string, files: LoreFileChange[], roster: string[] | null) {
  if (!await invoke<boolean>("fs_publish_lore_batch", { dir, files, roster })) {
    if (files.some(file => file.file === "images.md")) throw new Error(i18n.t("lore.facetImages.editConflict"));
    conflict();
  }
}

function recreateGroup(group: LoreStateGroup, manifest: GroupManifest): LoreStateGroup {
  const preset = STATE_GROUP_PRESETS.find((id) => id === group.id);
  if (preset && manifest.groups.some((g) => g.preset === preset)) conflict();
  return { ...group, id: crypto.randomUUID(), ...(preset && { preset }) };
}

function updateGroup(manifest: GroupManifest, group: LoreStateGroup, original?: LoreStateGroup, deleting = false) {
  const index = manifest.groups.findIndex((g) => g.id === group.id);
  const current = manifest.groups[index];
  if (current?.name !== original?.name || current?.description !== original?.description) conflict();
  if (deleting) {
    if (!current) conflict();
    manifest.groups.splice(index, 1);
    manifest.deleted = [...new Set([...(manifest.deleted ?? []), group.id])];
    return true;
  }
  if (manifest.groups.some((g) => g.id !== group.id && g.name === group.name)) {
    throw new Error(i18n.t("lore.stateGroups.duplicateName"));
  }
  if (current?.name === group.name && current.description === group.description) return false;
  if (index < 0) manifest.groups.push(group); else manifest.groups[index] = group;
  return true;
}

export interface LegacyGroupMember {
  file: string;
  raw: string;
}

/** The first non-comment YAML node establishes the root mapping's indentation.
 * Keep each line's own ending so editing a root field preserves all unrelated bytes. */
function facetHeader(raw: string) {
  const end = raw.indexOf("\n---", 4);
  if (!raw.startsWith("---") || end < 0) return null;
  const [opening, ...lines] = raw.slice(0, end + 1).match(/[^\n]*\n/g)!;
  const firstNode = lines.find((line) => line.trim() && !line.trimStart().startsWith("#"));
  const indent = firstNode?.match(/^[ \t]*/)?.[0] ?? "";
  const fields = lines.map((line) => {
    const key = line.startsWith(indent)
      ? /^(facet|stateGroup|group)[ \t]*:/.exec(line.slice(indent.length))?.[1]
      : undefined;
    return { line, key };
  });
  return { opening, fields, indent, rest: raw.slice(end + 1) };
}

export function facetIdentity(raw: string): { title: string | null; group: string | null } {
  const header = facetHeader(raw);
  if (!header) return { title: null, group: null };
  // Inspect the YAML spelling before unquoting. A quoted ">" or "|2" is an
  // ordinary title/id, even though its decoded value resembles a block indicator.
  const fields = header.fields.filter(({ key }) => key).map(({ line }) =>
    line.replace(/^([^:]+:[ \t]*)[|>][-+0-9]*[ \t]*(?:#[^\r\n]*)?(\r?\n)$/, "$1$2"),
  ).join("");
  const { data } = parseFrontmatter(header.opening + fields + "---");
  const scalar = (value: unknown) => typeof value === "string" && value.trim()
    ? value.trim() : null;
  return { title: scalar(data.facet), group: scalar(data.stateGroup ?? data.group) };
}

/** New-format membership takes precedence when a hand-edited header has both spellings. */
export function migrateGroupHeader(raw: string): string {
  const header = facetHeader(raw);
  if (!header || !header.fields.some(({ key }) => key === "group")) return raw;
  const hasStateGroup = header.fields.some(({ key }) => key === "stateGroup");
  const lines = header.fields.map(({ key, line }) => {
    if (key !== "group") return line;
    return hasStateGroup ? "" : line.replace(/^([ \t]*)group/, "$1stateGroup");
  });
  return header.opening + lines.join("") + header.rest;
}

/** Definitions are published before member files so interruption always leaves a readable entry. */
export async function loadStateGroups(
  dir: string, hasManifest: boolean, ids: Set<string>, legacy: LegacyGroupMember[],
): Promise<{ stateGroups: LoreStateGroup[]; stateGroupMigrationPending?: boolean }> {
  let groups: LoreStateGroup[] = [];
  let retired: string[] = [];
  const merge = () => {
    const known = new Set([...groups.map((g) => g.id), ...retired]);
    const missing = [...ids].filter((id) => !known.has(id)).map(defaultStateGroup);
    groups.push(...missing);
    return missing.length > 0;
  };
  try {
    const raw = hasManifest ? await readFile(`${dir}/${STATE_GROUPS_FILE}`) : null;
    const manifest: GroupManifest = raw === null ? { version: 2, groups: [] } : parseDefinitions(raw);
    groups = manifest.groups;
    retired = manifest.deleted ?? [];
    if (merge() || manifest.version === 1) {
      if (!await invoke<boolean>("fs_publish_lore_text", { path: `${dir}/${STATE_GROUPS_FILE}`,
        expected: raw, content: manifestChange(raw, manifest, true).content })) {
        // A newer manifest can have renamed or retired one of these groups.
        const fresh = await readGroupManifest(dir);
        groups = fresh.manifest.groups;
        retired = fresh.manifest.deleted ?? [];
        merge();
        return { stateGroups: groups, stateGroupMigrationPending: true };
      }
    }
    for (const member of legacy) {
      const content = migrateGroupHeader(member.raw);
      if (!await invoke<boolean>("fs_publish_lore_text", {
        path: `${dir}/${member.file}`, expected: member.raw, content,
      })) return { stateGroups: groups, stateGroupMigrationPending: true };
    }
    return { stateGroups: groups };
  } catch {
    merge();
    return { stateGroups: groups, stateGroupMigrationPending: true };
  }
}

/** Apply a membership edit without rewriting other frontmatter or the author's prose. */
function setGroupHeader(raw: string, group: string | null): string {
  const header = facetHeader(raw);
  if (!header) throw new Error(i18n.t("lore.stateGroups.conflict"));
  const other = header.fields.filter(({ key }) => key !== "group" && key !== "stateGroup").map(({ line }) => line);
  if (group) {
    const eol = header.opening.endsWith("\r\n") ? "\r\n" : "\n";
    other.push(header.indent + "stateGroup: " + JSON.stringify(group) + eol);
  }
  return header.opening + other.join("") + header.rest;
}

/** One author operation including all membership edits. Re-read entry membership,
 * then verify the entire read set and directory roster under the native lock. */
export async function editStateGroup(
  initial: LoreEntity, group: LoreStateGroup, selected: ReadonlySet<string>, deleting = false,
) {
  const dir = initial.dirPath;
  const { raw, manifest } = await readGroupManifest(dir);
  const original = initial.stateGroups?.find((g) => g.id === group.id);
  const retired = manifest.deleted ?? [];
  // Reusing a preset creates a new state identity. Old files/checkpoints
  // mentioning the retired id must stay detached even after the preset returns.
  if (!original && retired.includes(group.id)) group = recreateGroup(group, manifest);
  const dirty = updateGroup(manifest, group, original, deleting);
  const before = new Map(initial.facets.map((facet) => [facet.file, facet.group]));
  const roster = (await readDir(dir)).filter((entry) => !entry.isDirectory && entry.name.endsWith(".md") &&
    !RESERVED_ENTITY_FILES.includes(entry.name)).map((entry) => entry.name);
  const files: LoreFileChange[] = [];
  for (const file of roster) {
    const expected = await readFile(`${dir}/${file}`);
    const identity = facetIdentity(expected);
    let content: string | null = null;
    if (identity.title) {
      const current = identity.group && retired.includes(identity.group) ? null : identity.group;
      if (!before.has(file) || before.get(file) !== current) conflict();
      before.delete(file);
      const wanted = !deleting && selected.has(file);
      if ((current === group.id) !== wanted) content = setGroupHeader(expected, wanted ? group.id : null);
    }
    files.push({ file, expected, content });
  }
  if (before.size) conflict();
  const definition = manifestChange(raw, manifest, dirty);
  await publishLoreChanges(dir, deleting ? [...files, definition] : [definition, ...files], roster);
}

/** The facet editor commits its definition and its opened file version together
 * while the caller holds the gallery and entry relocation lock. */
export async function saveEditedFacet(
  dir: string, file: string, expected: string | null, content: string,
  group: LoreStateGroup | null, original?: LoreStateGroup, gallery?: LoreFileChange,
) {
  const files: LoreFileChange[] = [{ file, expected, content }];
  if (group) {
    const { raw, manifest } = await readGroupManifest(dir);
    if (!original && manifest.deleted?.includes(group.id)) {
      group = recreateGroup(group, manifest);
      files[0].content = setGroupHeader(content, group.id);
    }
    const dirty = updateGroup(manifest, group, original);
    files.unshift(manifestChange(raw, manifest, dirty));
  }
  if (gallery) files.unshift(gallery);
  await publishLoreChangesLocked(dir, files, null);
}

/** Copy a facet verbatim. The target owns existing definitions. A new member
 * and any definition it needs become visible in one compare-and-swap batch. */
export async function publishCopiedLoreFile(
  sourceDir: string, targetDir: string, file: string, content: string, groupId: string | null,
) {
  const files: LoreFileChange[] = [{ file, expected: null, content }];
  let definitions: LoreStateGroup[] | undefined;
  if (groupId) {
    const [source, target] = await Promise.all([readGroupManifest(sourceDir), readGroupManifest(targetDir)]);
    if (source.manifest.deleted?.includes(groupId) || target.manifest.deleted?.includes(groupId)) conflict();
    const definition = source.manifest.groups.find((group) => group.id === groupId) ?? defaultStateGroup(groupId);
    definitions = target.manifest.groups;
    const existing = definitions.some((group) => group.id === groupId);
    if (!existing) {
      const preset = definition.preset ?? STATE_GROUP_PRESETS.find((id) => id === groupId);
      if (definitions.some((group) => group.name === definition.name)) {
        throw new Error(i18n.t("lore.stateGroups.duplicateName"));
      }
      if (preset && (target.manifest.deleted?.includes(preset) ||
        definitions.some((group) => group.id === preset || group.preset === preset))) conflict();
      definitions.push(definition);
      // The template identity was retired when this preset was recreated.
      // A later import of the old ID must stay detached in this entry too.
      if (preset && preset !== groupId) target.manifest.deleted = [...(target.manifest.deleted ?? []), preset];
    }
    files.unshift(manifestChange(target.raw, target.manifest, !existing));
  }
  await publishLoreChanges(targetDir, files);
  return definitions;
}

/** Split, AI and tool writes may introduce a new group id. A retired id
 * requires an explicit author edit before ordinary writers can use it again. */
export async function publishFacet(dir: string, file: string, group: string | null, content: string, expected?: string | null) {
  const path = `${dir}/${file}`;
  const original = expected === undefined ? (await fileExists(path) ? await readFile(path) : null) : expected;
  const files: LoreFileChange[] = [{ file, expected: original, content }];
  let definitions: LoreStateGroup[] | undefined;
  if (group) {
    const { raw, manifest } = await readGroupManifest(dir);
    if (manifest.deleted?.includes(group)) conflict();
    definitions = manifest.groups;
    const id = resolveGroupId(group, definitions)!;
    const found = definitions.some((g) => g.id === id);
    if (!found) {
      const definition = defaultStateGroup(id);
      if (definitions.some((g) => g.name === definition.name)) throw new Error(i18n.t("lore.stateGroups.duplicateName"));
      definitions.push(definition);
    }
    if (id !== group) files[0].content = setGroupHeader(content, id);
    group = id;
    files.unshift(manifestChange(raw, manifest, !found));
  }
  await publishLoreChanges(dir, files);
  return { group, definitions };
}
