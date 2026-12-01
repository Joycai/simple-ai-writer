import type { Model } from "./configDb";

export interface ModelGroup {
  id: string;
  name: string;
  /** Model row IDs, in the author's attempt order. */
  memberIds: string[];
}

// Configured model rows use nanoid. A tagged reference can share the existing
// store and project bindings without being mistaken for a model row or routed.
const GROUP_PREFIX = "group:";

export function groupSelectionId(id: string): string {
  return GROUP_PREFIX + id;
}

export function isGroupSelection(id: string | null | undefined): boolean {
  return Boolean(id?.startsWith(GROUP_PREFIX));
}

export function selectedModelGroup(
  selectionId: string | null | undefined, groups: readonly ModelGroup[],
): ModelGroup | undefined {
  if (!selectionId || !isGroupSelection(selectionId)) return undefined;
  const id = selectionId.slice(GROUP_PREFIX.length);
  return groups.find((group) => group.id === id);
}

/** Unknown and disabled rows stay in the saved group but do not run. */
export function resolveModelSelection(
  selectionId: string | null | undefined,
  models: readonly Model[],
  groups: readonly ModelGroup[],
  eligible?: (model: Model) => boolean,
): Model[] {
  if (!selectionId) return [];
  const ids = isGroupSelection(selectionId)
    ? selectedModelGroup(selectionId, groups)?.memberIds ?? []
    : [selectionId];
  const byId = new Map(models.map((model) => [model.id, model]));
  return Array.from(new Set(ids)).flatMap((id) => {
    const model = byId.get(id);
    return model?.enabled && (!eligible || eligible(model)) ? [model] : [];
  });
}

export function parseModelGroup(raw: unknown): ModelGroup | null {
  if (!raw || typeof raw !== "object") return null;
  const group = raw as Record<string, unknown>;
  if (typeof group.id !== "string" || !group.id.trim() || isGroupSelection(group.id) ||
      typeof group.name !== "string" || !group.name.trim() || !Array.isArray(group.memberIds)) return null;

  const memberIds = group.memberIds.filter((id): id is string =>
    typeof id === "string" && Boolean(id.trim()) && !isGroupSelection(id));
  return { id: group.id, name: group.name.trim(), memberIds: Array.from(new Set(memberIds)) };
}

/** When folding channels, a duplicate keeps its earliest position. */
export function remapModelGroup(group: ModelGroup, remap: Readonly<Record<string, string>>): ModelGroup {
  const memberIds = Array.from(new Set(group.memberIds.map((id) => Object.prototype.hasOwnProperty.call(remap, id) ? remap[id] : id)));
  if (memberIds.length === group.memberIds.length && memberIds.every((id, index) => id === group.memberIds[index])) return group;
  return { ...group, memberIds };
}
