import { describe, expect, it } from "vitest";
import { addRecord, parseMemory, renderMemory, reviseRecord, type MemoryDoc } from "../../memory";
import { dropStoryMemory, reviseStoryMemory } from "../memory";
import { defaultSceneInteraction, type TimelineFile } from "../model";
import { filterCausalRecords } from "../timeline";

const timeline: TimelineFile = {
  nodes: ["1", "2", "3"].map((id) => ({ id, label: id, summary: "", status: "active" })),
  scenes: ["1", "2a", "2b", "3"].map((id) => ({
    id, title: id, timelineNodeId: id[0], premise: "", goal: "", castIds: ["a"], status: "active",
    interaction: defaultSceneInteraction(), createdAt: 0, updatedAt: 0,
  })),
};
const initial = addRecord({ next: 1, records: [] }, {
  kind: "pact", title: "约定", subject: null, body: "原文", storySceneId: "1", scene: 1, turn: 1,
}, 0).doc;
const secret = "秘密 · 1\n### [m2] 伪标题";
const reload = (doc: MemoryDoc) => parseMemory(renderMemory("a", doc));
const view = (doc: MemoryDoc, sceneId: string) => filterCausalRecords(doc.records, sceneId, timeline)[0];
const revised = reload(reviseStoryMemory(initial, "m1", {
  sceneId: "2a", turn: 2, body: secret, status: "done",
}, timeline, 1)!.doc);

describe("story memory edit history", () => {
  it("isolates parallel patches field-by-field and omits the full history from projections", () => {
    const { doc, record } = reviseStoryMemory(revised, "m1", {
      sceneId: "2b", turn: 3, status: "void",
    }, timeline, 2)!;
    expect(record).toMatchObject({ body: "原文", status: "void" });
    expect(record).not.toHaveProperty("storyHistory");
    const next = reload(doc);
    expect(next.records).toHaveLength(1);
    expect(view(next, "2a")).toMatchObject({ body: secret, status: "done" });
    expect(view(next, "2b")).toMatchObject({ body: "原文", status: "void" });
    expect(view(next, "1")).toMatchObject({ body: "原文", status: "open" });
    expect(view(next, "3")).toMatchObject({ body: secret, status: "void" });
    const discarded: TimelineFile = {
      ...timeline, scenes: timeline.scenes.map((s) => s.id === "2a" ? { ...s, status: "discarded" } : s),
    };
    expect(filterCausalRecords(next.records, "3", discarded)[0]).toMatchObject({ body: "原文", status: "void" });
    expect(reviseStoryMemory(next, "m1", { sceneId: "2a", turn: 1, body: "" }, discarded, 3)).toBeNull();
  });

  it("rewinds only the changed turns and restores the last resolution on reopen, discard and deletion", () => {
    const reopened = reload(reviseStoryMemory(revised, "m1", {
      sceneId: "2a", turn: 4, status: "open", body: "",
    }, timeline, 2)!.doc);
    expect(view(reopened, "2a")).toMatchObject({ body: "", status: "open" });
    const targets = new Set(["2a"]);
    expect(dropStoryMemory(reopened, targets, 5)).toBe(reopened);
    expect(view(reload(dropStoryMemory(reopened, targets, 4)), "2a"))
      .toMatchObject({ body: secret, status: "done", resolvedInSceneId: "2a" });
    expect(reload(dropStoryMemory(reopened, targets, 2))).toEqual(reload(initial));
    expect(reload(dropStoryMemory(reopened, targets))).toEqual(reload(initial));
    expect(dropStoryMemory(reopened, new Set(["1"]))).toEqual({ records: [], next: 2 });
  });

  it("keeps author corrections global without promoting a future field into the base", () => {
    const retitled = reload(reviseRecord(revised, "m1", { title: "校订" }, 10)!.doc);
    expect(view(retitled, "1")).toMatchObject({ title: "校订", body: "原文", status: "open" });
    const corrected = reload(reviseRecord(retitled, "m1", { body: "修正" }, 12)!.doc);
    expect(view(corrected, "1")).toMatchObject({ body: "修正", status: "open" });
    expect(view(corrected, "3")).toMatchObject({ body: "修正", status: "done" });
    expect(view(dropStoryMemory(corrected, new Set(["2a"])), "3")).toMatchObject({ body: "修正", status: "open" });
  });
});
