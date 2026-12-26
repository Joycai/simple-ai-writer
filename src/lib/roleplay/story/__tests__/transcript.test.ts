import { describe, expect, it } from "vitest";
import type { StoryTurn } from "../model";
import {
  currentPresentCastIds,
  derivePresenceSpans,
  isActorPresentAt,
  isTurnVisibleToActor,
  parseStoryTranscript,
  renderStoryTranscript,
  renderStoryTurn,
  truncateStoryTurns,
} from "../transcript";

describe("story transcript & presence spans", () => {
  it("round-trips director, dialogue with targets, private cues, and system enter/leave events", () => {
    const turns: StoryTurn[] = [
      {
        index: 1,
        kind: "director",
        actorId: null,
        actorName: "导演",
        controlledBy: "author",
        visibility: "public",
        at: 1700000000,
        text: "码头雨夜。",
      },
      {
        index: 2,
        kind: "dialogue",
        actorId: "sc-shen",
        actorName: "沈砚",
        controlledBy: "agent",
        visibility: "public",
        targetActorIds: ["sc-lin"],
        at: 1700000060,
        text: "「密信呢？」",
      },
      {
        index: 3,
        kind: "director",
        actorId: null,
        actorName: "导演",
        controlledBy: "author",
        visibility: { only: ["sc-lin"] },
        at: 1700000120,
        text: "信封已经湿透。",
      },
      {
        index: 4,
        kind: "system",
        actorId: "sc-wei",
        actorName: "魏三",
        controlledBy: "author",
        visibility: "public",
        systemEvent: { type: "enter", actorId: "sc-wei" },
        at: 1700000180,
        text: "魏三推门走了进来。",
      },
      {
        index: 5,
        kind: "dialogue",
        actorId: "sc-wei",
        actorName: "魏三",
        controlledBy: "author",
        visibility: "public",
        targetActorIds: ["sc-shen", "sc-lin"],
        at: 1700000240,
        text: "「外面有人盯着。」",
      },
    ];

    const md = renderStoryTranscript("st-1", "sn-1", turns);
    const parsed = parseStoryTranscript(md);
    expect(parsed.renumbered).toBe(false);
    expect(parsed.turns).toHaveLength(5);
    expect(parsed.turns[1].targetActorIds).toEqual(["sc-lin"]);
    expect(parsed.turns[2].visibility).toEqual({ only: ["sc-lin"] });
    expect(parsed.turns[3].systemEvent).toEqual({ type: "enter", actorId: "sc-wei" });
    expect(parsed.turns[4].controlledBy).toBe("author");

    const spans = derivePresenceSpans(["sc-shen", "sc-lin"], parsed.turns);
    expect(isActorPresentAt(spans, "sc-wei", 3)).toBe(false);
    expect(isActorPresentAt(spans, "sc-wei", 4)).toBe(true);
    expect(renderStoryTurn(parsed.turns[0])).toContain("导演");
    // Wei only sees turns 4 and 5 (never 1..3 before his entrance!).
    expect(parsed.turns.filter((t) => isTurnVisibleToActor(t, "sc-wei", spans)).map((t) => t.index)).toEqual([4, 5]);
    // Shen sees 1, 2, 4, 5 (NOT turn 3 private cue to Lin).
    expect(parsed.turns.filter((t) => isTurnVisibleToActor(t, "sc-shen", spans)).map((t) => t.index)).toEqual([1, 2, 4, 5]);
    // Lin sees all 5 turns.
    expect(parsed.turns.filter((t) => isTurnVisibleToActor(t, "sc-lin", spans)).map((t) => t.index)).toEqual([1, 2, 3, 4, 5]);

    expect(currentPresentCastIds(["sc-shen", "sc-lin"], parsed.turns)).toEqual(["sc-shen", "sc-lin", "sc-wei"]);
    const rewound = truncateStoryTurns(parsed.turns, 4);
    expect(currentPresentCastIds(["sc-shen", "sc-lin"], rewound)).toEqual(["sc-shen", "sc-lin"]);
  });
});
