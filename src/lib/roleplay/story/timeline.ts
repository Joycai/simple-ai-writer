/**
 * Nonlinear timeline manipulation & causal filtering pure functions.
 *
 * Causal rules (HLD invariant 9 & LLD §3.1):
 * - Scene `order` is its TimelineNode's 0-based index in `timeline.nodes`.
 * - Records or area entries from strictly earlier (`order < currentOrder`) or current scene
 *   are visible; parallel scenes on the same node, future nodes (`order >= currentOrder`),
 *   and discarded scenes are structurally hidden.
 * - Unattributed (`storySceneId == null`) records remain visible.
 */

import type { LoreEntity } from "../../lore/model";
import type { MemoryRecord } from "../model";
import type { StoryMeta, StoryScene, TimelineFile, TimelineNode } from "./model";

export function nodeOrderMap(nodes: readonly TimelineNode[]): Map<string, number> {
  const map = new Map<string, number>();
  nodes.forEach((n, idx) => map.set(n.id, idx));
  return map;
}

export function sceneOrderMap(timeline: TimelineFile): {
  nodeOrder: Map<string, number>;
  sceneOrder: Map<string, number>;
  discarded: Set<string>;
} {
  const nodeOrder = nodeOrderMap(timeline.nodes);
  const sceneOrder = new Map<string, number>();
  const discarded = new Set<string>();
  for (const s of timeline.scenes) {
    const order = nodeOrder.get(s.timelineNodeId);
    if (order !== undefined) sceneOrder.set(s.id, order);
    if (s.status === "discarded") discarded.add(s.id);
  }
  return { nodeOrder, sceneOrder, discarded };
}

/** Sorted non-discarded scene IDs strictly upstream of `sceneId` on the timeline. */
export function causalUpstreamSceneIds(sceneId: string, timeline: TimelineFile): string[] {
  const { sceneOrder, discarded } = sceneOrderMap(timeline);
  const currentOrder = sceneOrder.get(sceneId);
  if (currentOrder === undefined) return [];
  const ids: string[] = [];
  for (const s of timeline.scenes) {
    if (s.id === sceneId || discarded.has(s.id)) continue;
    const order = sceneOrder.get(s.id);
    if (order !== undefined && order < currentOrder) ids.push(s.id);
  }
  return ids.sort();
}

export function insertNodeAt(
  timeline: TimelineFile,
  index: number,
  node: TimelineNode,
): TimelineFile {
  const pos = Math.max(0, Math.min(timeline.nodes.length, index));
  const nodes = [
    ...timeline.nodes.slice(0, pos),
    node,
    ...timeline.nodes.slice(pos),
  ];
  return { ...timeline, nodes };
}

export function scenesForNode(timeline: TimelineFile, nodeId: string): StoryScene[] {
  return timeline.scenes.filter((s) => s.timelineNodeId === nodeId);
}

export function removeNode(timeline: TimelineFile, nodeId: string): TimelineFile {
  return {
    nodes: timeline.nodes.filter((n) => n.id !== nodeId),
    scenes: timeline.scenes.filter((s) => s.timelineNodeId !== nodeId),
  };
}

export function advanceCursor(
  meta: StoryMeta,
  timeline: TimelineFile,
  now: number,
): { meta: StoryMeta; timeline: TimelineFile } {
  if (!timeline.nodes.length) return { meta, timeline };
  const idx = meta.cursorNodeId
    ? timeline.nodes.findIndex((n) => n.id === meta.cursorNodeId)
    : -1;
  const currentIdx = idx >= 0 ? idx : 0;
  const nextIdx = Math.min(timeline.nodes.length - 1, currentIdx + 1);
  const nextNodeId = timeline.nodes[nextIdx].id;

  const nodes = timeline.nodes.map((node, i) => {
    if (i === currentIdx && nextIdx > currentIdx) {
      return { ...node, status: "settled" as const };
    }
    if (i === nextIdx && node.status === "planned") {
      return { ...node, status: "active" as const };
    }
    return node;
  });

  const nextScene =
    timeline.scenes.find((s) => s.timelineNodeId === nextNodeId && s.status !== "discarded")?.id ??
    meta.activeSceneId;

  return {
    meta: {
      ...meta,
      cursorNodeId: nextNodeId,
      activeSceneId: nextScene,
      updatedAt: now,
    },
    timeline: { ...timeline, nodes },
  };
}

export function filterCausalRecords(
  records: readonly MemoryRecord[],
  currentSceneId: string,
  timeline: TimelineFile,
): MemoryRecord[] {
  const { sceneOrder, discarded } = sceneOrderMap(timeline);
  const currentOrder = sceneOrder.get(currentSceneId);
  if (currentOrder === undefined) {
    return records
      .filter((r) => !r.storySceneId)
      .map((r) => (r.resolvedInSceneId && r.status !== "open" ? { ...r, status: "open" as const, resolvedInSceneId: null } : r));
  }

  const out: MemoryRecord[] = [];
  for (const r of records) {
    const origin = r.storySceneId;
    if (origin) {
      if (discarded.has(origin)) continue;
      if (origin !== currentSceneId) {
        const originOrder = sceneOrder.get(origin);
        if (originOrder === undefined || originOrder >= currentOrder) continue;
      }
    }

    // If this record was marked done/void in a downstream scene, parallel branch,
    // or discarded scene relative to currentSceneId, project it as `open`.
    if (r.resolvedInSceneId && r.status !== "open") {
      const resolvedOrder = sceneOrder.get(r.resolvedInSceneId);
      if (
        resolvedOrder === undefined
        || resolvedOrder > currentOrder
        || (resolvedOrder === currentOrder && r.resolvedInSceneId !== currentSceneId)
        || discarded.has(r.resolvedInSceneId)
      ) {
        out.push({ ...r, status: "open", resolvedInSceneId: null });
        continue;
      }
    }
    out.push(r);
  }
  return out;
}

export function filterCausalAreaEntities(
  entities: readonly LoreEntity[],
  sceneIdByEntryDir: ReadonlyMap<string, string | null>,
  currentSceneId: string,
  timeline: TimelineFile,
): LoreEntity[] {
  const { sceneOrder, discarded } = sceneOrderMap(timeline);
  const currentOrder = sceneOrder.get(currentSceneId);
  if (currentOrder === undefined) {
    return entities.filter((e) => !sceneIdByEntryDir.get(e.dirPath));
  }
  return entities.filter((e) => {
    const origin = sceneIdByEntryDir.get(e.dirPath);
    if (!origin) return true;
    if (discarded.has(origin)) return false;
    const originOrder = sceneOrder.get(origin);
    return originOrder !== undefined && originOrder < currentOrder;
  });
}

export function markDownstreamStale(
  scenes: readonly StoryScene[],
  nodes: readonly TimelineNode[],
  settledSceneId: string,
  affectedCastIds: readonly string[],
  downstreamParticipants?: ReadonlyMap<string, ReadonlySet<string>>,
): StoryScene[] {
  const nodeOrder = nodeOrderMap(nodes);
  const settled = scenes.find((s) => s.id === settledSceneId);
  const settledOrder = settled ? nodeOrder.get(settled.timelineNodeId) : undefined;
  if (settledOrder === undefined || !affectedCastIds.length) return [...scenes];
  const affected = new Set(affectedCastIds);

  return scenes.map((scene) => {
    if (scene.id === settledSceneId || scene.status !== "settled") return scene;
    const order = nodeOrder.get(scene.timelineNodeId);
    if (order === undefined || order <= settledOrder) return scene;
    const extra = downstreamParticipants?.get(scene.id);
    const sharesCast = scene.castIds.some((id) => affected.has(id))
      || (extra ? [...extra].some((id) => affected.has(id)) : false);
    if (!sharesCast) return scene;
    return scene.staleUpstream ? scene : { ...scene, staleUpstream: true };
  });
}
