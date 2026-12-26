import { describe, expect, it } from "vitest";
import type { StoryCastMember, StoryTurn } from "../model";
import { parseAddresseeTag, parseAuthorMentions, pickFallbackActor, StreamTailGuard } from "../router";

const CAST: StoryCastMember[] = [
  {
    id: "sc-a",
    control: "agent",
    name: "沈砚",
    primaryDirPath: null,
    knowledge: { mode: "restricted", pool: [] },
    areaId: null,
    modelId: null,
    personaInstruction: "",
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: "sc-b",
    control: "agent",
    name: "林微",
    primaryDirPath: null,
    knowledge: { mode: "restricted", pool: [] },
    areaId: null,
    modelId: null,
    personaInstruction: "",
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: "sc-p",
    control: "player",
    name: "旅行者",
    primaryDirPath: null,
    knowledge: { mode: "restricted", pool: [] },
    areaId: null,
    modelId: null,
    personaInstruction: "",
    createdAt: 0,
    updatedAt: 0,
  },
];

describe("parseAddresseeTag", () => {
  it("strips trailing [@Name] tag and resolves target actor id", () => {
    const out = parseAddresseeTag("你先看看这封信。\n[@林微]", CAST, "sc-a");
    expect(out.cleanText).toBe("你先看看这封信。");
    expect(out.targetActorIds).toEqual(["sc-b"]);
    expect(out.explicitPause).toBe(false);
  });

  it("supports multiple targets including player role and ignores self-address", () => {
    const out = parseAddresseeTag("你们怎么看？\n【@沈砚, @林微, @旅行者】", CAST, "sc-a");
    expect(out.cleanText).toBe("你们怎么看？");
    expect(out.targetActorIds).toEqual(["sc-b", "sc-p"]);
  });

  it("recognizes explicit pause tokens [@停顿]", () => {
    const out = parseAddresseeTag("她沉默了半晌。\n[@停顿]", CAST, "sc-a");
    expect(out.cleanText).toBe("她沉默了半晌。");
    expect(out.targetActorIds).toEqual([]);
    expect(out.explicitPause).toBe(true);
  });

  it("preserves non-protocol or unknown bracketed lines verbatim", () => {
    const text1 = "桌上的信写着一句话。\n[字迹已经模糊]";
    expect(parseAddresseeTag(text1, CAST, "sc-a")).toEqual({
      cleanText: text1,
      targetActorIds: [],
      explicitPause: false,
    });

    const text2 = "他抬头看向陌生人。\n[@路人甲]";
    expect(parseAddresseeTag(text2, CAST, "sc-a")).toEqual({
      cleanText: text2,
      targetActorIds: [],
      explicitPause: false,
    });
  });
});

describe("StreamTailGuard", () => {
  it("suppresses incomplete partial tag line during streaming and strips complete tag", () => {
    const guard = new StreamTailGuard();
    expect(guard.feed("第一句。\n[@林")).toBe("第一句。");
    expect(guard.feed("第一句。\n[@林微]")).toBe("第一句。");
    expect(guard.feed("第一句。\n[正常舞台动作]")).toBe("第一句。\n[正常舞台动作]");
  });
});

describe("parseAuthorMentions", () => {
  it("extracts present actors sorted by mention order", () => {
    expect(parseAuthorMentions("问一下 @林微 和 @沈砚 的看法", CAST)).toEqual(["sc-b", "sc-a"]);
  });
});

describe("pickFallbackActor", () => {
  it("returns null in pause mode", async () => {
    expect(
      await pickFallbackActor({
        fallbackMode: "pause",
        turns: [],
        presentAi: CAST.filter((c) => c.control === "agent"),
        lastSpeakerId: null,
      }),
    ).toBeNull();
  });

  it("picks least-recently spoken AI actor in heuristic mode", async () => {
    const turns: StoryTurn[] = [
      {
        index: 1,
        kind: "dialogue",
        actorId: "sc-a",
        actorName: "沈砚",
        controlledBy: "agent",
        visibility: "public",
        at: 100,
        text: "风太大了。",
      },
    ];
    expect(
      await pickFallbackActor({
        fallbackMode: "heuristic",
        turns,
        presentAi: CAST.filter((c) => c.control === "agent"),
        lastSpeakerId: "sc-a",
      }),
    ).toBe("sc-b");
  });
});
