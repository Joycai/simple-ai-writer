import type { MemoryRecord, StoryMemoryEdit } from "./model";

/** Rebuild a view from the original fields, never from a later scene's materialized copy.
 * Patches are field-wise: an actor changing status must not copy a parallel branch's body. */
export function projectMemoryRecord(
  record: MemoryRecord,
  visible: (sceneId: string) => boolean,
): MemoryRecord {
  const { storyHistory, ...rest } = record;
  const view = storyHistory ? { ...rest, ...storyHistory.base } : rest;
  if (view.resolvedInSceneId && !visible(view.resolvedInSceneId)) {
    view.status = "open";
    view.resolvedInSceneId = null;
  }
  for (const edit of storyHistory?.edits ?? []) {
    if (!visible(edit.sceneId)) continue;
    if (edit.body !== undefined) view.body = edit.body;
    if (edit.status !== undefined) {
      view.status = edit.status;
      view.resolvedInSceneId = edit.status === "open" ? null : edit.sceneId;
    }
  }
  return view;
}

/** The author sees the latest values in a notebook. Keep the base and ordered patches
 * only on that raw record so every model-facing projection can drop them. */
export function withMemoryEdits(base: MemoryRecord, edits: StoryMemoryEdit[]): MemoryRecord {
  if (!edits.length) return base;
  const { body, status, resolvedInSceneId } = base;
  const storyHistory = { base: { body, status, resolvedInSceneId }, edits };
  return {
    ...projectMemoryRecord({ ...base, storyHistory }, () => true),
    storyHistory,
  };
}

export function memoryBase(record: MemoryRecord): MemoryRecord {
  const { storyHistory, ...rest } = record;
  return storyHistory ? { ...rest, ...storyHistory.base } : rest;
}
