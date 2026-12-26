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

  it("handles multi-word actor names in [@...], checks email boundaries in @mentions, trims newlines in StreamTailGuard, and ignores private whispers in heuristic fallback", async () => {
    const multiCast: StoryCastMember[] = [
      ...CAST,
      {
        id: "sc-li",
        control: "agent",
        name: "Li Wei",
        primaryDirPath: null,
        knowledge: { mode: "restricted", pool: [] },
        areaId: null,
        modelId: null,
        personaInstruction: "",
        createdAt: 0,
        updatedAt: 0,
      },
    ];
    const parsedTag = parseAddresseeTag("请收下。\n[@Li Wei @林微]", multiCast, "sc-a");
    expect(parsedTag.targetActorIds).toEqual(["sc-li", "sc-b"]);

    expect(parseAuthorMentions("请发邮件到 test@Li Wei.com 再叫 @Li Wei 过来", multiCast)).toEqual(["sc-li"]);

    const guard = new StreamTailGuard();
    expect(guard.feed("正文开始。\n[这是一个尚未闭合的尾标可能会超过四十个字符的长度限制测试文本仍在继续")).toBe("正文开始。");

    const turnsWithPrivate: StoryTurn[] = [
      {
        index: 1, kind: "dialogue", actorId: "sc-b", actorName: "林微",
        controlledBy: "agent", visibility: "public", at: 1, text: "先由林微公开说话",
      },
      {
        index: 2, kind: "dialogue", actorId: "sc-a", actorName: "沈砚",
        controlledBy: "agent", visibility: { only: ["sc-b"] }, at: 2, text: "这条私密话只提及 沈砚 和 旅行者，但私密对白不应影响选角。",
      },
    ];
    expect(await pickFallbackActor({
      fallbackMode: "heuristic",
      turns: turnsWithPrivate,
      presentAi: CAST.filter((c) => c.control === "agent"),
      lastSpeakerId: "sc-b",
    })).toBe("sc-a");
  });
});
