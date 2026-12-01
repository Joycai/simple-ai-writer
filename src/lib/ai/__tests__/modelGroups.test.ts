import { describe, expect, it } from "vitest";
import type { Model } from "../configDb";
import {
  groupSelectionId, parseModelGroup, remapModelGroup, resolveModelSelection, selectedModelGroup,
} from "../modelGroups";

function model(id: string, enabled = true, type: Model["type"] = "text"): Model {
  return {
    id, providerId: "p1", modelId: id, name: id, type, enabled,
    priceIn: 0, priceOut: 0, priceCachedIn: 0,
  };
}

const group = { id: "writing", name: "Writing", memberIds: ["missing", "third", "disabled", "second", "third", "first"] };
const models = [model("first"), model("second", true, "image"), model("third"), model("disabled", false)];

describe("model groups", () => {
  it("resolves stored model IDs in authored order after capability and availability filtering", () => {
    const id = groupSelectionId(group.id);
    const result = resolveModelSelection(id, models, [group], (row) => row.type === "text");

    expect(result.map((row) => row.id)).toEqual(["third", "first"]);
    expect(selectedModelGroup(id, [group])).toEqual(group);
    expect(resolveModelSelection(id, models, [])).toEqual([]);
    expect(resolveModelSelection("second", models, [group])).toEqual([models[1]]);
    expect(resolveModelSelection("disabled", models, [group])).toEqual([]);
  });

  it("preserves missing-member references, rejecting nested groups and duplicate members", () => {
    const parsed = parseModelGroup({
      id: "writing", name: " Writing ", memberIds: ["missing", null, "first", "first", "group:other"],
    });
    expect(parsed).toEqual({ id: "writing", name: "Writing", memberIds: ["missing", "first"] });
  });

  it("retains the earliest priority for a model folded into another channel", () => {
    const before = { id: "writing", name: "Writing", memberIds: ["folded", "other", "kept"] };

    expect(remapModelGroup(before, { folded: "kept" }).memberIds).toEqual(["kept", "other"]);
    expect(remapModelGroup(before, {})).toBe(before);
  });
});
