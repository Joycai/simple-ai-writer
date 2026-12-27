import { describe, expect, it } from "vitest";
import type { StoryCastMember, StoryTurn } from "../model";
import { projectDeltaForActor, selectStoryReplayTurns } from "../projection";
import { derivePresenceSpans } from "../transcript";

const castMap = new Map<string, Pick<StoryCastMember, "id" | "name">>([
  ["sc-shen", { id: "sc-shen", name: "沈砚" }],
  ["sc-lin", { id: "sc-lin", name: "林晚" }],
  ["sc-wei", { id: "sc-wei", name: "魏三" }],
]);

describe("projectDeltaForActor & selectStoryReplayTurns", () => {
  it("hides pre-entrance and private turns while collapsing consecutive non-self lines into one user message", () => {
    const turns: StoryTurn[] = [
      {
        index: 1, kind: "director", actorId: null, actorName: "导演",
        controlledBy: "author", visibility: "public", at: 1, text: "夜雨。",
      },
      {
        index: 2, kind: "director", actorId: null, actorName: "导演",
        controlledBy: "author", visibility: { only: ["sc-lin"] }, at: 2, text: "你袖中有暗器。",
      },
      {
        index: 3, kind: "system", actorId: "sc-wei", actorName: "魏三",
        controlledBy: "author", visibility: "public", systemEvent: { type: "enter", actorId: "sc-wei" },
        at: 3, text: "魏三走上栈桥。",
      },
      {
        index: 4, kind: "dialogue", actorId: "sc-lin", actorName: "林晚",
        controlledBy: "agent", visibility: "public", targetActorIds: ["sc-wei"],
        at: 4, text: "「站住。」",
      },
    ];
    const spans = derivePresenceSpans(["sc-shen", "sc-lin"], turns);

    const deltaForWei = projectDeltaForActor({
      turns,
      lastSyncedTurnIndex: 0,
      actorId: "sc-wei",
      castMap,
      presenceSpans: spans,
      previousRole: "user",
    });

    expect(deltaForWei.messages).toHaveLength(1);
    expect(deltaForWei.messages[0].role).toBe("user");
    const content = String(deltaForWei.messages[0].content);
    expect(content).not.toContain("夜雨");
    expect(content).not.toContain("暗器");
    expect(content).toContain("魏三走上栈桥");
    expect(content).toContain("【林晚 → 魏三】");
  });

  it("maintains strict user/assistant alternation across author takeover turns (even back-to-back)", () => {
    const turns: StoryTurn[] = [
      {
        index: 1, kind: "director", actorId: null, actorName: "导演",
        controlledBy: "author", visibility: "public", at: 1, text: "灯亮了。",
      },
      {
        index: 2, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
        controlledBy: "author", visibility: "public", at: 2, text: "（作者代演1）我抬起手。",
      },
      {
        index: 3, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
        controlledBy: "author", visibility: "public", at: 3, text: "（作者代演2）我吹熄了灯。",
      },
      {
        index: 4, kind: "dialogue", actorId: "sc-lin", actorName: "林晚",
        controlledBy: "agent", visibility: "public", at: 4, text: "「怎么关灯？」",
      },
    ];
    const spans = derivePresenceSpans(["sc-shen", "sc-lin"], turns);

    const delta = projectDeltaForActor({
      turns,
      lastSyncedTurnIndex: 0,
      actorId: "sc-shen",
      castMap,
      presenceSpans: spans,
      previousRole: "user",
    });

    // Must alternate user -> assistant -> user, NEVER assistant -> assistant!
    expect(delta.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(String(delta.messages[1].content)).toContain("作者代演1");
    expect(String(delta.messages[2].content)).toContain("作者代演2");
    expect(String(delta.messages[2].content)).toContain("怎么关灯");
  });

  it("replays bounded recent turns when session cache is missing", () => {
    const turns: StoryTurn[] = Array.from({ length: 6 }, (_, i) => ({
      index: i + 1,
      kind: "dialogue" as const,
      actorId: i % 2 === 0 ? "sc-lin" : "sc-shen",
      actorName: i % 2 === 0 ? "林晚" : "沈砚",
      controlledBy: "agent" as const,
      visibility: "public" as const,
      at: i + 1,
      text: `第 ${i + 1} 轮对白 ${"x".repeat(60)}`,
    }));
    const spans = derivePresenceSpans(["sc-shen", "sc-lin"], turns);
    const replay = selectStoryReplayTurns({
      turns,
      actorId: "sc-shen",
      castMap,
      presenceSpans: spans,
      charCap: 220,
    });
    expect(replay.messages.length).toBeGreaterThanOrEqual(2);
    expect(replay.messages[0].role).toBe("user");
  });

  it("skips whitespace-only self turns, keeps lone oversized turn in replay, and guards hasOpenUserTurn=false", () => {
    const spans = derivePresenceSpans(["sc-shen", "sc-lin"], [
      {
        index: 1, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
        controlledBy: "agent", visibility: "public", at: 1, text: "   \n  ",
      },
      {
        index: 2, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
        controlledBy: "author", visibility: "public", at: 2, text: "接管回复",
      },
    ]);

    const deltaNoOpenUser = projectDeltaForActor({
      turns: [
        {
          index: 1, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
          controlledBy: "agent", visibility: "public", at: 1, text: "   ",
        },
        {
          index: 2, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
          controlledBy: "author", visibility: "public", at: 2, text: "接管回复",
        },
      ],
      lastSyncedTurnIndex: 0,
      actorId: "sc-shen",
      castMap,
      presenceSpans: spans,
      previousRole: "user",
      hasOpenUserTurn: false,
    });
    expect(deltaNoOpenUser.messages).toHaveLength(1);
    expect(deltaNoOpenUser.messages[0].role).toBe("user");
    expect(String(deltaNoOpenUser.messages[0].content)).toContain("接管回复");

    const huge = "x".repeat(15000);
    const replayHuge = selectStoryReplayTurns({
      turns: [{
        index: 1, kind: "dialogue", actorId: "sc-shen", actorName: "沈砚",
        controlledBy: "agent", visibility: "public", at: 1, text: huge,
      }],
      actorId: "sc-shen",
      castMap,
      presenceSpans: derivePresenceSpans(["sc-shen"], []),
      charCap: 12000,
    });
    expect(replayHuge.messages).toHaveLength(1);
    expect(replayHuge.messages[0].role).toBe("user");
    expect(String(replayHuge.messages[0].content)).toContain("x".repeat(100));
  });
});
