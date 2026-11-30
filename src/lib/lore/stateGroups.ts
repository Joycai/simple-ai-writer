import i18n from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { parseFrontmatter } from "../fs/markdown";
import { fileExists, readDir, readFile } from "../fs/fileio";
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

interface FileChange { file: string; expected: string | null; content: string | null }

async function manifestAt(dir: string) {
  const path = `${dir}/${STATE_GROUPS_FILE}`;
  const raw = await fileExists(path) ? await readFile(path) : null;
  const manifest: GroupManifest = raw === null ? { version: 2, groups: [] } : parseDefinitions(raw);
  return { raw, manifest };
}

function manifestChange(raw: string | null, manifest: GroupManifest, dirty: boolean): FileChange {
  const content = dirty || manifest.version === 1 ? JSON.stringify({ ...manifest, version: 2 }, null, 2) + "\n" : null;
  return { file: STATE_GROUPS_FILE, expected: raw, content };
}

function conflict(): never { throw new Error(i18n.t("lore.stateGroups.conflict")); }

async function publish(dir: string, files: FileChange[], roster: string[] | null = null) {
  if (!await invoke<boolean>("fs_publish_lore_batch", { dir, files, roster })) conflict();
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

/** The general Markdown reader accepts indented keys. State membership lives
 * at the top level only: nested vendor mappings and block scalar text belong
 * to the author, even when they contain an identically spelled field. */
export function facetIdentity(raw: string): { title: string | null; group: string | null } {
  const end = raw.indexOf("\n---", 4);
  if (!raw.startsWith("---") || end < 0) return { title: null, group: null };
  const fields = raw.slice(0, end).split(/\r?\n/).filter((line) => /^(?:facet|stateGroup|group)[ \t]*:/.test(line));
  const { data } = parseFrontmatter("---\n" + fields.join("\n") + "\n---");
  const scalar = (value: unknown) => typeof value === "string" && value.trim() && !/^[|>][-+0-9]*$/.test(value.trim())
    ? value.trim() : null;
  return { title: scalar(data.facet), group: scalar(data.stateGroup ?? data.group) };
}

/** Change only the metadata key. All other bytes of the decoded text, including CRLFs, survive. */
export function migrateGroupHeader(raw: string): string {
  const end = raw.indexOf("\n---", 4);
  if (!raw.startsWith("---") || end < 0) return raw;
  const header = raw.slice(0, end);
  if (!/^group[ \t]*:/m.test(header)) return raw;
  // A hand-edited file can have both spellings. The new one is authoritative.
  if (/^stateGroup[ \t]*:/m.test(header)) {
    return header.replace(/\r?\ngroup[ \t]*:[^\r\n]*/g, "") + raw.slice(end);
  }
  return header.replace(/^group([ \t]*:)/gm, "stateGroup$1") + raw.slice(end);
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
        const fresh = await manifestAt(dir);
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
  const normalized = migrateGroupHeader(raw);
  const end = normalized.indexOf("\n---", 4);
  if (!normalized.startsWith("---") || end < 0) throw new Error(i18n.t("lore.stateGroups.conflict"));
  const eol = normalized.startsWith("---\r\n") ? "\r\n" : "\n";
  const header = normalized.slice(0, end).replace(/\r$/, "");
  const rest = normalized.slice(end + 1);
  const without = header.replace(/\r?\nstateGroup[ \t]*:[^\r\n]*/g, "");
  return without + (group ? eol + "stateGroup: " + JSON.stringify(group) : "") + eol + rest;
}

/** One author operation including all membership edits. Re-read entry membership,
 * then verify the entire read set and directory roster under the native lock. */
export async function editStateGroup(
  initial: LoreEntity, group: LoreStateGroup, selected: ReadonlySet<string>, deleting = false,
) {
  const dir = initial.dirPath;
  const { raw, manifest } = await manifestAt(dir);
  const original = initial.stateGroups?.find((g) => g.id === group.id);
  const retired = manifest.deleted ?? [];
  // Reusing a preset creates a new state identity. Old files/checkpoints
  // mentioning the retired id must stay detached even after the preset returns.
  if (!original && retired.includes(group.id)) group = recreateGroup(group, manifest);
  const dirty = updateGroup(manifest, group, original, deleting);
  const before = new Map(initial.facets.map((facet) => [facet.file, facet.group]));
  const roster = (await readDir(dir)).filter((entry) => !entry.isDirectory && entry.name.endsWith(".md") &&
    !RESERVED_ENTITY_FILES.includes(entry.name)).map((entry) => entry.name);
  const files: FileChange[] = [];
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
  await publish(dir, deleting ? [...files, definition] : [definition, ...files], roster);
}

/** The facet editor commits its definition and its opened file version together. */
export async function saveEditedFacet(
  dir: string, file: string, expected: string | null, content: string,
  group: LoreStateGroup | null, original?: LoreStateGroup,
) {
  const files: FileChange[] = [{ file, expected, content }];
  if (group) {
    const { raw, manifest } = await manifestAt(dir);
    if (!original && manifest.deleted?.includes(group.id)) {
      group = recreateGroup(group, manifest);
      files[0].content = setGroupHeader(content, group.id);
    }
    const dirty = updateGroup(manifest, group, original);
    files.unshift(manifestChange(raw, manifest, dirty));
  }
  await publish(dir, files);
}

/** Split, AI and tool writes may introduce a new group id. A retired id
 * requires an explicit author edit before ordinary writers can use it again. */
export async function publishFacet(dir: string, file: string, group: string | null, content: string, expected?: string | null) {
  const path = `${dir}/${file}`;
  const original = expected === undefined ? (await fileExists(path) ? await readFile(path) : null) : expected;
  const files: FileChange[] = [{ file, expected: original, content }];
  if (group) {
    const { raw, manifest } = await manifestAt(dir);
    if (manifest.deleted?.includes(group)) conflict();
    const found = manifest.groups.some((g) => g.id === group);
    if (!found) manifest.groups.push(defaultStateGroup(group));
    files.unshift(manifestChange(raw, manifest, !found));
  }
  await publish(dir, files);
}
