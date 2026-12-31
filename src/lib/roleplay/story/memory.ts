import { hasDoneState, type MemoryDoc } from "../memory";
import { memoryBase, withMemoryEdits } from "../memoryHistory";
import type { MemoryRecord, StoryMemoryEdit } from "../model";
import type { TimelineFile } from "./model";
import { filterCausalRecords, sceneOrderMap } from "./timeline";

/** Actor changes are addressed to a scene and raw transcript turn. Only the
 * projected record may be returned to the actor, including after a backfill. */
export function reviseStoryMemory(
  doc: MemoryDoc,
  id: string,
  edit: StoryMemoryEdit,
  timeline: TimelineFile,
  now: number,
): { doc: MemoryDoc; record: MemoryRecord } | null {
  const index = doc.records.findIndex((r) => r.id === id);
  const previous = doc.records[index];
  if (!previous || (edit.status === "done" && !hasDoneState(previous.kind))) return null;
  const { sceneOrder, discarded } = sceneOrderMap(timeline);
  if (!sceneOrder.has(edit.sceneId) || discarded.has(edit.sceneId)) return null;

  // Stable sort keeps write order for parallel scenes and repeated edits in one turn.
  const edits = [...(previous.storyHistory?.edits ?? []), edit].sort((a, b) =>
    (sceneOrder.get(a.sceneId) ?? -1) - (sceneOrder.get(b.sceneId) ?? -1));
  const updated = withMemoryEdits({ ...memoryBase(previous), updatedAt: now }, edits);
  const [record] = filterCausalRecords([updated], edit.sceneId, timeline);
  if (!record) return null;
  const records = [...doc.records];
  records[index] = updated;
  return { doc: { ...doc, records }, record };
}

/** Discard/delete removes the whole scene. Rewind keeps handwritten records and
 * earlier changes, including a previous resolution of a subsequently reopened pact. */
export function dropStoryMemory(
  doc: MemoryDoc,
  sceneIds: ReadonlySet<string>,
  beforeTurnIndex?: number,
): MemoryDoc {
  const removed = (sceneId: string | null | undefined, turn: number) =>
    sceneId && sceneIds.has(sceneId)
      && (beforeTurnIndex === undefined || (turn > 0 && turn >= beforeTurnIndex));
  const records: MemoryRecord[] = [];
  for (const r of doc.records) {
    if (removed(r.storySceneId, r.pendingTurn ?? r.turn)) continue;
    const base = memoryBase(r);
    // Old resolutions have no turn number. Retain the legacy whole-scene fallback.
    const reopen = base.resolvedInSceneId && sceneIds.has(base.resolvedInSceneId);
    const edits = r.storyHistory?.edits ?? [];
    const kept = edits.filter((e) => !removed(e.sceneId, e.turn));
    if (!reopen && kept.length === edits.length) {
      records.push(r);
      continue;
    }
    records.push(withMemoryEdits(
      reopen ? { ...base, status: "open", resolvedInSceneId: null } : base, kept,
    ));
  }
  return records.length === doc.records.length && records.every((r, i) => r === doc.records[i])
    ? doc
    : { ...doc, records };
}
