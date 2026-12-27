import { describe, expect, it } from "vitest";
import type { LoreEntity } from "../../../lore/model";
import type { MemoryRecord } from "../../model";
import {
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryMeta,
  type StoryScene,
  type TimelineFile,
  type TimelineNode,
} from "../model";
import {
  advanceCursor,
  filterCausalAreaEntities,
  filterCausalRecords,
  insertNodeAt,
  markDownstreamStale,
  nodeOrderMap,
  removeNode,
  sceneOrderMap,
  scenesForNode,
} from "../timeline";

function makeNode(id: string, label: string, status: TimelineNode["status"] = "planned"): TimelineNode {
  return { id, label, summary: "", status };
}

function makeScene(
  id: string,
  timelineNodeId: string,
  castIds: string[] = ["sc-a"],
  status: StoryScene["status"] = "settled",
): StoryScene {
  return {
    id,
    title: id,
    timelineNodeId,
    premise: "",
    goal: "",
    status,
    castIds,
    interaction: defaultSceneInteraction(),
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeRecord(over: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "m1",
    kind: "pact",
    title: "t",
    body: "b",
    status: "open",
    turn: 1,
    scene: 1,
    subject: null,
    updatedAt: 0,
    keys: [],
    ...over,
  };
}

describe("nonlinear timeline & causal filtering", () => {
  it("inserts nodes at beginning, middle, and end without touching scene ids", () => {
    const base: TimelineFile = {
      nodes: [makeNode("tn-1", "T1"), makeNode("tn-2", "T2")],
      scenes: [makeScene("sn-1", "tn-1"), makeScene("sn-2", "tn-2")],
    };
    const atStart = insertNodeAt(base, 0, makeNode("tn-0", "T0"));
    expect(atStart.nodes.map((n) => n.id)).toEqual(["tn-0", "tn-1", "tn-2"]);

    const atMid = insertNodeAt(atStart, 2, makeNode("tn-mid", "T1.5"));
    expect(nodeOrderMap(atMid.nodes).get("tn-mid")).toBe(2);
    expect(sceneOrderMap(atMid).sceneOrder.get("sn-2")).toBe(3);

    expect(scenesForNode(atMid, "tn-1").map((s) => s.id)).toEqual(["sn-1"]);
    const trimmed = removeNode(atMid, "tn-1");
    expect(trimmed.scenes.some((s) => s.id === "sn-1")).toBe(false);
  });

  it("advances story cursor and marks settled/active nodes", () => {
    const timeline: TimelineFile = {
      nodes: [makeNode("tn-1", "T1", "active"), makeNode("tn-2", "T2", "planned")],
      scenes: [makeScene("sn-1", "tn-1"), makeScene("sn-2", "tn-2", ["sc-a"], "draft")],
    };
    const meta: StoryMeta = {
      id: "st-1",
      title: "test",
      sharedKnowledge: emptySharedKnowledge(),
      cursorNodeId: "tn-1",
      activeSceneId: "sn-1",
      createdAt: 1,
      updatedAt: 1,
    };
    const next = advanceCursor(meta, timeline, 99);
    expect(next.meta.cursorNodeId).toBe("tn-2");
    expect(next.meta.activeSceneId).toBe("sn-2");
    expect(next.timeline.nodes[0].status).toBe("settled");
    expect(next.timeline.nodes[1].status).toBe("active");
  });

  it("filters future, parallel, and discarded records while restoring future-resolved pacts to open", () => {
    const timeline: TimelineFile = {
      nodes: [
        makeNode("tn-1", "T1", "settled"),
        makeNode("tn-1b", "T1.5", "active"),
        makeNode("tn-2", "T2", "settled"),
      ],
      scenes: [
        makeScene("sn-t1", "tn-1", ["sc-a"], "settled"),
        makeScene("sn-t1-void", "tn-1", ["sc-a"], "discarded"),
        makeScene("sn-t15", "tn-1b", ["sc-a"], "active"),
        makeScene("sn-t15-parallel", "tn-1b", ["sc-a"], "settled"),
        makeScene("sn-t2", "tn-2", ["sc-a"], "settled"),
      ],
    };

    const records: MemoryRecord[] = [
      makeRecord({ id: "m1", storySceneId: null, title: "初始设置" }),
      makeRecord({ id: "m2", storySceneId: "sn-t1", title: "T1 约定", status: "done", resolvedInSceneId: "sn-t2" }),
      makeRecord({ id: "m3", storySceneId: "sn-t1-void", title: "作废场记录" }),
      makeRecord({ id: "m4", storySceneId: "sn-t15", title: "本场新记" }),
      makeRecord({ id: "m5", storySceneId: "sn-t15-parallel", title: "同节点平行场记录", status: "done", resolvedInSceneId: "sn-t15-parallel" }),
      makeRecord({ id: "m6", storySceneId: "sn-t2", title: "未来节点剧透" }),
      makeRecord({ id: "m7", storySceneId: "sn-t1", title: "平行场了结的约定", status: "done", resolvedInSceneId: "sn-t15-parallel" }),
    ];

    const visibleAtMid = filterCausalRecords(records, "sn-t15", timeline);
    expect(visibleAtMid.map((r) => r.id)).toEqual(["m1", "m2", "m4", "m7"]);
    // Resolved in sn-t2 (future relative to sn-t15) -> appears open at sn-t15
    expect(visibleAtMid.find((r) => r.id === "m2")?.status).toBe("open");
    // Resolved in parallel scene at same node -> appears open at sn-t15
    expect(visibleAtMid.find((r) => r.id === "m7")?.status).toBe("open");

    // When inspecting sn-t2, m2 stays done!
    const visibleAtT2 = filterCausalRecords(records, "sn-t2", timeline);
    expect(visibleAtT2.find((r) => r.id === "m2")?.status).toBe("done");
    expect(visibleAtT2.find((r) => r.id === "m7")?.status).toBe("done");
  });

  it("filters story memory area entities strictly earlier than current node", () => {
    const timeline: TimelineFile = {
      nodes: [makeNode("tn-1", "T1"), makeNode("tn-2", "T2")],
      scenes: [
        makeScene("sn-1", "tn-1", ["sc-a"], "settled"),
        makeScene("sn-2", "tn-2", ["sc-a"], "settled"),
      ],
    };
    const e1 = { dirPath: "/areas/e001", name: "过去" } as LoreEntity;
    const e2 = { dirPath: "/areas/e002", name: "未来" } as LoreEntity;
    const eManual = { dirPath: "/areas/e003", name: "手写" } as LoreEntity;
    const map = new Map<string, string | null>([
      ["/areas/e001", "sn-1"],
      ["/areas/e002", "sn-2"],
      ["/areas/e003", null],
    ]);

    expect(filterCausalAreaEntities([e1, e2, eManual], map, "sn-1", timeline).map((e) => e.dirPath)).toEqual([
      "/areas/e003",
    ]);
    expect(filterCausalAreaEntities([e1, e2, eManual], map, "sn-2", timeline).map((e) => e.dirPath)).toEqual([
      "/areas/e001",
      "/areas/e003",
    ]);
  });

  it("marks downstream settled scenes sharing participating cast as staleUpstream", () => {
    const nodes = [makeNode("tn-1", "T1"), makeNode("tn-15", "T1.5"), makeNode("tn-2", "T2")];
    const scenes = [
      makeScene("sn-1", "tn-1", ["sc-a"], "settled"),
      makeScene("sn-15", "tn-15", ["sc-a"], "settled"),
      makeScene("sn-2a", "tn-2", ["sc-a", "sc-b"], "settled"),
      makeScene("sn-2b", "tn-2", ["sc-c"], "settled"),
      makeScene("sn-2c", "tn-2", ["sc-a"], "active"),
    ];
    const updated = markDownstreamStale(scenes, nodes, "sn-15", ["sc-a"]);
    expect(updated.find((s) => s.id === "sn-1")?.staleUpstream).toBeUndefined();
    expect(updated.find((s) => s.id === "sn-2a")?.staleUpstream).toBe(true);
    expect(updated.find((s) => s.id === "sn-2b")?.staleUpstream).toBeUndefined();
    expect(updated.find((s) => s.id === "sn-2c")?.staleUpstream).toBeUndefined();
  });

  it("restores future- or discarded-resolved records for !origin and current-scene records in filterCausalRecords", () => {
    const nodes = [makeNode("tn-1", "T1", "settled"), makeNode("tn-2", "T2", "active")];
    const timeline: TimelineFile = {
      nodes,
      scenes: [
        makeScene("sn-1", "tn-1", ["sc-a"], "settled"),
        makeScene("sn-2", "tn-2", ["sc-a"], "active"),
        makeScene("sn-void", "tn-1", ["sc-a"], "discarded"),
      ],
    };
    const seedRec: MemoryRecord = {
      id: "m1", kind: "pact", title: "初始契约", body: "", status: "done",
      turn: 0, scene: 0, subject: null, updatedAt: 1, keys: [],
      storySceneId: undefined, resolvedInSceneId: "sn-2",
    };
    const sameSceneRec: MemoryRecord = {
      id: "m2", kind: "todo", title: "同场悬案", body: "", status: "done",
      turn: 1, scene: 1, subject: null, updatedAt: 2, keys: [],
      storySceneId: "sn-1", resolvedInSceneId: "sn-void",
    };
    const out = filterCausalRecords([seedRec, sameSceneRec], "sn-1", timeline);
    expect(out).toHaveLength(2);
    expect(out.every((r) => r.status === "open" && r.resolvedInSceneId === null)).toBe(true);
  });

  it("marks downstream scenes via mid-scene entrant participants map even if absent from castIds", () => {
    const nodes = [makeNode("tn-1", "T1"), makeNode("tn-2", "T2")];
    const scenes = [
      makeScene("sn-1", "tn-1", ["sc-a"], "settled"),
      makeScene("sn-2", "tn-2", ["sc-c"], "settled"),
    ];
    const entrants = new Map<string, ReadonlySet<string>>([["sn-2", new Set(["sc-c", "sc-a"])]]);
    const updated = markDownstreamStale(scenes, nodes, "sn-1", ["sc-a"], entrants);
    expect(updated.find((s) => s.id === "sn-2")?.staleUpstream).toBe(true);
  });
});
