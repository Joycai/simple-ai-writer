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

  it("preserves fenced fake headings, names with middle dots, vis=none, system actor=, and deduped spans", () => {
    const tricky: StoryTurn[] = [
      {
        index: 1,
        kind: "dialogue",
        actorId: "sc-alex",
        actorName: "亚历克斯 · 莫斯",
        controlledBy: "agent",
        visibility: { only: [] },
        at: 1700000000,
        text: "正文第一段\n```\n## [T99] 假标题 · 2025-01-01 00:00\n```\n## 假一级小节\n~~~ts\n## [T100] 另一个假标题 · 2025-01-01 00:00\n~~~",
      },
      {
        index: 2,
        kind: "system",
        actorId: "sc-wei",
        actorName: "魏三",
        controlledBy: "author",
        visibility: "public",
        systemEvent: { type: "enter", actorId: "sc-wei" },
        at: 1700000060,
        text: "魏三入场。",
      },
    ];
    const md = renderStoryTranscript("st-1", "sn-2", tricky);
    expect(md).toContain("vis=none");
    expect(md).toContain("actor=sc-wei");
    const parsed = parseStoryTranscript(md);
    expect(parsed.turns).toHaveLength(2);
    expect(parsed.turns[0].actorName).toBe("亚历克斯 · 莫斯");
    expect(parsed.turns[0].visibility).toEqual({ only: [] });
    expect(parsed.turns[0].text).toContain("## [T99] 假标题");
    expect(parsed.turns[1].systemEvent).toEqual({ type: "enter", actorId: "sc-wei" });
    expect(parsed.turns[1].actorId).toBe("sc-wei");

    const deduped = derivePresenceSpans(["sc-alex", "sc-alex"], [
      {
        index: 1,
        kind: "dialogue",
        actorId: "sc-alex",
        actorName: "亚历克斯 · 莫斯",
        controlledBy: "author",
        visibility: { only: ["sc-wei"] },
        at: 1,
        text: "（接管低语）",
      },
    ]);
    expect(deduped.get("sc-alex")).toHaveLength(1);
    expect(isTurnVisibleToActor({
      index: 1,
      kind: "dialogue",
      actorId: "sc-alex",
      actorName: "亚历克斯 · 莫斯",
      controlledBy: "author",
      visibility: { only: ["sc-wei"] },
      at: 1,
      text: "（接管低语）",
    }, "sc-alex", deduped)).toBe(true);
  });

  it("resets unclosed ~~~ and ``` fences at serialized turn headings and rejects CommonMark backtick info strings", () => {
    const raw = [
      "## [1] 沈砚 · 2025-01-01 00:00 <!-- kind=dialogue by=agent actor=sc-shen -->",
      "",
      "未闭合波浪围栏开始：",
      "~~~md",
      "这里忘了写结束围栏",
      "",
      "## [2] 导演 · 私密提示 · 2025-01-01 00:01 <!-- kind=director by=author vis=sc-lin -->",
      "",
      "仅林微可见的密语：```密信``` 马上收好。",
      "",
      "## [3] 系统 · 入场 · 魏三 · 2025-01-01 00:02 <!-- kind=system by=author actor=sc-wei event=enter -->",
      "",
      "魏三推门进来。",
      "",
      "## [4] 沈砚 · 2025-01-01 00:03 <!-- kind=dialogue by=agent actor=sc-shen -->",
      "",
      "未闭合反引号围栏：",
      "```",
      "仍未闭合",
      "",
      "## [5] 魏三 · 2025-01-01 00:04 <!-- kind=dialogue by=agent actor=sc-wei -->",
      "",
      "「屋里怎么这么暗？」",
    ].join("\n");

    const parsed = parseStoryTranscript(raw);
    expect(parsed.renumbered).toBe(false);
    expect(parsed.turns.map((t) => t.index)).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.turns[0].text).not.toContain("仅林微可见的密语");
    expect(parsed.turns[1].visibility).toEqual({ only: ["sc-lin"] });
    expect(parsed.turns[1].text).toContain("```密信```");
    expect(parsed.turns[2].systemEvent).toEqual({ type: "enter", actorId: "sc-wei" });
    expect(parsed.turns[3].text).not.toContain("屋里怎么这么暗");
    expect(parsed.turns[4].actorId).toBe("sc-wei");
    expect(parsed.turns[4].text).toBe("「屋里怎么这么暗？」");
  });
});
