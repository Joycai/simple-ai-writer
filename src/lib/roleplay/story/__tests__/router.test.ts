import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnOptions } from "../../../ai/conn";

vi.mock("../../../agent/structured", () => ({
  runStructuredTask: vi.fn(),
}));

import { runStructuredTask } from "../../../agent/structured";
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

  it("supports aliases and strips self-only [@Self] tags cleanly", () => {
    const aliased = [
      { id: "sc-a", name: "沈砚", aliases: ["小沈", "阿砚"] },
      { id: "sc-b", name: "林微", aliases: ["阿微"] },
    ];
    expect(parseAddresseeTag("喝茶吧。\n[@阿微]", aliased, "sc-a")).toEqual({
      cleanText: "喝茶吧。",
      targetActorIds: ["sc-b"],
      explicitPause: false,
    });
    expect(parseAddresseeTag("我自言自语。\n[@小沈]", aliased, "sc-a")).toEqual({
      cleanText: "我自言自语。",
      targetActorIds: [],
      explicitPause: false,
    });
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
    expect(guard.feed("正文。\n[@林微]\n\n")).toBe("正文。");
    expect(guard.feed("正文。\n[@林微]\n ")).toBe("正文。");
    expect(guard.flush("正文。\n")).toBe("正文。");
  });
});

describe("parseAuthorMentions", () => {
  it("extracts present actors sorted by mention order", () => {
    expect(parseAuthorMentions("问一下 @林微 和 @沈砚 的看法", CAST)).toEqual(["sc-b", "sc-a"]);
  });
});

describe("pickFallbackActor", () => {
  beforeEach(() => {
    vi.mocked(runStructuredTask).mockReset();
  });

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

    expect(parseAuthorMentions("请发邮件到 test@Li Wei.com", multiCast)).toEqual([]);
    expect(parseAuthorMentions("叫 @Li WeiX 过来", multiCast)).toEqual([]);
    expect(parseAuthorMentions("请发邮件到 test@Li Wei.com 再叫 @Li Wei 过来", multiCast)).toEqual(["sc-li"]);

    const guard = new StreamTailGuard();
    // 41..80 char band stays suppressed; >80 char unclosed bracket line passes through.
    const band56 = `正文开始。\n[${"长".repeat(55)}`;
    const over85 = `正文开始。\n[${"长".repeat(85)}`;
    expect(band56.split("\n")[1].length).toBe(56);
    expect(over85.split("\n")[1].length).toBe(86);
    expect(guard.feed(band56)).toBe("正文开始。");
    expect(guard.feed(over85)).toBe(over85);

    const threeAi: StoryCastMember[] = [
      ...CAST.filter((c) => c.control === "agent"),
      { ...CAST[1], id: "sc-c", name: "周宁" },
    ];
    const turnsWithPrivate: StoryTurn[] = [
      {
        index: 1, kind: "dialogue", actorId: "sc-b", actorName: "林微",
        controlledBy: "agent", visibility: "public", at: 1, text: "先由林微公开说话",
      },
      {
        index: 2, kind: "dialogue", actorId: "sc-a", actorName: "沈砚",
        controlledBy: "agent", visibility: "public", at: 2, text: "沈砚接着公开表态",
      },
      {
        index: 3, kind: "dialogue", actorId: "sc-a", actorName: "沈砚",
        controlledBy: "agent", visibility: { only: ["sc-b"] }, at: 3, text: "这条私密话提及 林微，但绝不能触发 林微 回复或算入公开发言排序。",
      },
    ];
    expect(await pickFallbackActor({
      fallbackMode: "heuristic",
      turns: turnsWithPrivate,
      presentAi: threeAi,
      lastSpeakerId: "sc-a",
    })).toBe("sc-c");
  });

  it("routes director fallback mode cleanly: valid pick, null pause, invalid fallback, error fallback, and AbortError rethrow", async () => {
    const routerConn = { provider: { id: "p1", baseUrl: "https://x.invalid", apiStandard: "openai" }, model: { id: "m1", providerId: "p1", modelId: "m1", type: "text", contextSize: 8000 }, apiKey: "" } as unknown as ConnOptions;
    const presentAi = CAST.filter((c) => c.control === "agent");
    const turns: StoryTurn[] = [
      { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 1, text: "开始。" },
    ];

    vi.mocked(runStructuredTask).mockResolvedValueOnce(JSON.stringify({ nextActorId: "sc-a" }));
    await expect(
      pickFallbackActor({
        fallbackMode: "director",
        turns,
        presentAi,
        lastSpeakerId: "sc-b",
        beatContext: { approach: "推高紧张", beatTitle: "追问钥匙", beatDetail: "让知情人先表态" },
        routerConn,
      }),
    ).resolves.toBe("sc-a");
    expect(vi.mocked(runStructuredTask).mock.calls[0][0].userContent).toContain("追问钥匙");

    vi.mocked(runStructuredTask).mockResolvedValueOnce(JSON.stringify({ nextActorId: null }));
    await expect(pickFallbackActor({ fallbackMode: "director", turns, presentAi, lastSpeakerId: "sc-b", routerConn })).resolves.toBeNull();

    vi.mocked(runStructuredTask).mockResolvedValueOnce(JSON.stringify({ nextActorId: "sc-unknown" }));
    await expect(pickFallbackActor({ fallbackMode: "director", turns, presentAi, lastSpeakerId: "sc-a", routerConn })).resolves.toBe("sc-b");

    vi.mocked(runStructuredTask).mockRejectedValueOnce(new Error("router error"));
    await expect(pickFallbackActor({ fallbackMode: "director", turns, presentAi, lastSpeakerId: "sc-a", routerConn })).resolves.toBe("sc-b");

    vi.mocked(runStructuredTask).mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(pickFallbackActor({ fallbackMode: "director", turns, presentAi, lastSpeakerId: "sc-a", routerConn })).rejects.toMatchObject({ name: "AbortError" });
  });
});
