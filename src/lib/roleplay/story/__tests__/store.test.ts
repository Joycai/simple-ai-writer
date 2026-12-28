import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const dirs = new Set<string>();

vi.mock("../../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => {
    const v = files.get(p);
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }),
  writeFile: vi.fn(async (p: string, c: string) => {
    files.set(p, c);
  }),
  appendFile: vi.fn(),
  makeDir: vi.fn(async (p: string) => {
    const parts = p.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.add(`/${parts.slice(0, i).join("/")}`);
  }),
  fileExists: vi.fn(async (p: string) => files.has(p) || dirs.has(p)),
  removeFile: vi.fn(async (p: string) => {
    files.delete(p);
  }),
  replaceFile: vi.fn(async (from: string, to: string) => {
    if (files.has(from)) {
      files.set(to, files.get(from)!);
      files.delete(from);
    }
  }),
  renamePath: vi.fn(async (from: string, to: string) => {
    if (files.has(from)) {
      files.set(to, files.get(from)!);
      files.delete(from);
      return;
    }
    const prefix = `${from}/`;
    for (const [k, v] of [...files.entries()]) {
      if (k.startsWith(prefix)) {
        files.set(`${to}/${k.slice(prefix.length)}`, v);
        files.delete(k);
      }
    }
    dirs.delete(from);
    dirs.add(to);
  }),
  readDir: vi.fn(async (p: string) => {
    const kids = new Map<string, boolean>();
    const prefix = `${p}/`;
    for (const d of dirs) {
      if (d.startsWith(prefix)) {
        const name = d.slice(prefix.length).split("/")[0];
        if (name) kids.set(name, true);
      }
    }
    for (const f of files.keys()) {
      if (f.startsWith(prefix)) {
        const rest = f.slice(prefix.length);
        const seg = rest.split("/")[0];
        if (!seg) continue;
        kids.set(seg, kids.get(seg) || rest.includes("/"));
      }
    }
    return [...kids.entries()].map(([name, isDirectory]) => ({
      name,
      path: `${p}/${name}`,
      isDirectory,
    }));
  }),
}));

import {
  DEFAULT_AUTO_TURNS,
  MAX_AUTO_TURNS,
  generateCastId,
  generateNodeId,
  generateSceneId,
  generateStoryId,
  isValidCastId,
  isValidNodeId,
  isValidSceneId,
  isValidStoryId,
  clampAutoTurnLimit,
  defaultSceneInteraction,
  emptySharedKnowledge,
  type StoryFile,
  type TimelineFile,
} from "../model";
import {
  clearDirectorPlan,
  deleteStoryDir,
  loadCastPersonaCard,
  loadDirectorPlan,
  loadStoriesIndex,
  loadStoryFile,
  loadTimelineFile,
  rebuildStoriesIndex,
  saveCastPersonaCard,
  saveDirectorPlan,
  saveSceneMeta,
  saveStoriesIndex,
  saveStoryFile,
  saveTimelineFile,
  storyAreasRoot,
  storyDir,
} from "../store";

const PROJECT = "/proj";

beforeEach(() => {
  files.clear();
  dirs.clear();
});

describe("story IDs and limits", () => {
  it("validates generated IDs and rejects path-traversal inputs", () => {
    expect(isValidStoryId(generateStoryId(1700000000, 0.25))).toBe(true);
    expect(isValidNodeId(generateNodeId(1700000000, 0.25))).toBe(true);
    expect(isValidCastId(generateCastId(1700000000, 0.25))).toBe(true);
    expect(isValidSceneId(generateSceneId(1700000000, 0.25))).toBe(true);
    expect(isValidStoryId("../etc")).toBe(false);
    expect(() => storyDir(PROJECT, "../evil")).toThrow("invalid story id");
  });

  it("clamps autoTurnLimit into 1..10", () => {
    expect(clampAutoTurnLimit(0)).toBe(1);
    expect(clampAutoTurnLimit(-5)).toBe(1);
    expect(clampAutoTurnLimit(99)).toBe(MAX_AUTO_TURNS);
    expect(clampAutoTurnLimit(NaN)).toBe(DEFAULT_AUTO_TURNS);
  });
});

describe("story store persistence & rebuild", () => {
  it("round-trips story, cast persona card, timeline, scene, and area root isolation", async () => {
    const storyId = "st-alpha";
    const member = {
      id: "sc-shen",
      control: "agent" as const,
      name: "沈砚",
      primaryDirPath: "/proj/.ai-writer/lore/characters/shen",
      knowledge: { mode: "restricted" as const, pool: [] },
      modelId: null,
      areaId: "rp-area-1",
      personaInstruction: "old-in-json",
      createdAt: 100,
      updatedAt: 100,
    };
    const file: StoryFile = {
      meta: {
        id: storyId,
        title: "雾港暗潮",
        sharedKnowledge: {
          ...emptySharedKnowledge(),
          premise: "雾港封港三日。",
        },
        cursorNodeId: "tn-1",
        activeSceneId: "sn-1",
        createdAt: 100,
        updatedAt: 200,
      },
      cast: [member],
    };
    const scene = {
      id: "sn-1",
      title: "码头密会",
      timelineNodeId: "tn-1",
      premise: "细雨",
      goal: "",
      status: "active" as const,
      castIds: ["sc-shen"],
      interaction: defaultSceneInteraction(),
      createdAt: 100,
      updatedAt: 200,
    };
    const timeline: TimelineFile = {
      nodes: [{ id: "tn-1", label: "第一夜", summary: "", status: "active" }],
      scenes: [scene],
    };

    await saveStoryFile(PROJECT, file);
    await saveCastPersonaCard(PROJECT, storyId, member, "说话简短。");
    await saveTimelineFile(PROJECT, storyId, timeline);
    await saveSceneMeta(PROJECT, storyId, scene);
    await saveStoriesIndex(PROJECT, { activeStoryId: storyId, order: [storyId] });

    expect(storyAreasRoot(PROJECT, storyId)).toBe("/proj/.ai-writer/roleplay/stories/st-alpha/areas");
    const loadedIndex = await loadStoriesIndex(PROJECT);
    expect(loadedIndex.rebuilt).toBe(false);
    expect(loadedIndex.index).toEqual({ activeStoryId: storyId, order: [storyId] });

    const loadedStory = await loadStoryFile(PROJECT, storyId);
    expect(loadedStory?.meta.sharedKnowledge.premise).toBe("雾港封港三日。");
    expect(loadedStory?.cast[0].personaInstruction).toBe("说话简短。");
    expect(await loadCastPersonaCard(PROJECT, storyId, member.id)).toBe("说话简短。");

    const loadedTimeline = await loadTimelineFile(PROJECT, storyId);
    expect(loadedTimeline.nodes).toHaveLength(1);
    expect(loadedTimeline.scenes[0].castIds).toEqual(["sc-shen"]);
  });

  it("recovers stories index from disk when stories.json is corrupted", async () => {
    const older: StoryFile = {
      meta: {
        id: "st-older",
        title: "旧故事",
        sharedKnowledge: emptySharedKnowledge(),
        cursorNodeId: null,
        activeSceneId: null,
        createdAt: 10,
        updatedAt: 50,
      },
      cast: [],
    };
    const newer: StoryFile = {
      meta: {
        id: "st-newer",
        title: "新故事",
        sharedKnowledge: emptySharedKnowledge(),
        cursorNodeId: null,
        activeSceneId: null,
        createdAt: 20,
        updatedAt: 90,
      },
      cast: [],
    };
    await saveStoryFile(PROJECT, older);
    await saveStoryFile(PROJECT, newer);
    files.set(`${PROJECT}/.ai-writer/roleplay/stories/stories.json`, "{ broken json");

    const res = await loadStoriesIndex(PROJECT);
    expect(res.rebuilt).toBe(true);
    expect(res.index.order).toEqual(["st-newer", "st-older"]);
    expect(res.index.activeStoryId).toBe("st-newer");

    const manual = await rebuildStoriesIndex(PROJECT);
    expect(manual.summaries.map((s) => s.title)).toEqual(["新故事", "旧故事"]);
  });

  it("moves deleted story folder into .ai-writer/backups instead of hard-deleting", async () => {
    await saveStoryFile(PROJECT, {
      meta: {
        id: "st-del",
        title: "待删",
        sharedKnowledge: emptySharedKnowledge(),
        cursorNodeId: null,
        activeSceneId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      cast: [],
    });
    const backup = await deleteStoryDir(PROJECT, "st-del", 123456);
    expect(backup).toBe("/proj/.ai-writer/backups/roleplay-story-123456-st-del");
    expect(files.has("/proj/.ai-writer/backups/roleplay-story-123456-st-del/story.json")).toBe(true);
    expect(files.has("/proj/.ai-writer/roleplay/stories/st-del/story.json")).toBe(false);
  });

  it("recovers cast persona files and timeline scenes from disk when story.json or timeline.json is corrupt", async () => {
    const storyId = "st-recover";
    files.set(`/proj/.ai-writer/roleplay/stories/${storyId}/story.json`, "{ broken json");
    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/cast/sc-shen/agent.md`,
      "---\nname: 沈砚\ncontrol: agent\n---\n冷静守灯。",
    );
    dirs.add(`/proj/.ai-writer/roleplay/stories/${storyId}/cast/sc-shen`);
    dirs.add(`/proj/.ai-writer/roleplay/stories/${storyId}/areas`);
    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/areas/rp-area-shen/meta.json`,
      JSON.stringify({ id: "rp-area-shen", name: "沈砚的旧事", boundTo: "sc-shen", lastScene: 1 }),
    );
    dirs.add(`/proj/.ai-writer/roleplay/stories/${storyId}/areas/rp-area-shen`);
    files.set(`/proj/.ai-writer/roleplay/stories/${storyId}/timeline.json`, "{ broken timeline");
    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/scenes/sn-1/scene.json`,
      JSON.stringify({ id: "sn-1", title: "断电夜", timelineNodeId: "tn-1", premise: "", goal: "", status: "active", castIds: ["sc-shen"], interaction: defaultSceneInteraction(), createdAt: 1, updatedAt: 1 }),
    );
    dirs.add(`/proj/.ai-writer/roleplay/stories/${storyId}/scenes/sn-1`);

    const recoveredStory = await loadStoryFile(PROJECT, storyId);
    expect(recoveredStory?.cast).toHaveLength(1);
    expect(recoveredStory?.cast[0].name).toBe("沈砚");
    expect(recoveredStory?.cast[0].personaInstruction).toBe("冷静守灯。");
    expect(recoveredStory?.cast[0].areaId).toBe("rp-area-shen");

    const recoveredTimeline = await loadTimelineFile(PROJECT, storyId);
    expect(recoveredTimeline.scenes.map((s) => s.id)).toEqual(["sn-1"]);
    expect(recoveredTimeline.nodes.map((n) => n.id)).toEqual(["tn-1"]);

    // Also recover when story.json is a JSON array or deleted, and when timeline.json is {} or [].
    files.set(`/proj/.ai-writer/roleplay/stories/${storyId}/story.json`, "[]");
    expect((await loadStoryFile(PROJECT, storyId))?.cast[0].name).toBe("沈砚");

    files.delete(`/proj/.ai-writer/roleplay/stories/${storyId}/story.json`);
    expect((await loadStoryFile(PROJECT, storyId))?.cast[0].name).toBe("沈砚");

    // Recover castless story when timeline/scenes exist on disk.
    const castlessId = "st-castless";
    files.set(
      `/proj/.ai-writer/roleplay/stories/${castlessId}/timeline.json`,
      JSON.stringify({ nodes: [{ id: "tn-1", label: "序幕", summary: "", status: "active" }], scenes: [] }),
    );
    const recoveredCastless = await loadStoryFile(PROJECT, castlessId);
    expect(recoveredCastless?.meta.id).toBe(castlessId);
    expect(recoveredCastless?.cast).toEqual([]);

    files.set(`/proj/.ai-writer/roleplay/stories/${storyId}/timeline.json`, "{}");
    expect((await loadTimelineFile(PROJECT, storyId)).scenes.map((s) => s.id)).toEqual(["sn-1"]);

    files.set(`/proj/.ai-writer/roleplay/stories/${storyId}/timeline.json`, "[]");
    expect((await loadTimelineFile(PROJECT, storyId)).scenes.map((s) => s.id)).toEqual(["sn-1"]);

    // Preserve highest lastScene area when recoverCastFromDisk finds multiple areas bound to same castId, and preserve valid nodes on invalid raw.scenes.
    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/areas/rp-area-older/meta.json`,
      JSON.stringify({ id: "rp-area-older", name: "较早的旧事", boundTo: "sc-shen", lastScene: 0 }),
    );
    dirs.add(`/proj/.ai-writer/roleplay/stories/${storyId}/areas/rp-area-older`);
    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/areas/rp-area-newest/meta.json`,
      JSON.stringify({ id: "rp-area-newest", name: "最新的旧事", boundTo: "sc-shen", lastScene: 5 }),
    );
    dirs.add(`/proj/.ai-writer/roleplay/stories/${storyId}/areas/rp-area-newest`);
    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/story.json`,
      JSON.stringify({ meta: { id: storyId, title: "坏角色数组" }, cast: [{ invalid: true }] }),
    );
    const recoveredFirstArea = await loadStoryFile(PROJECT, storyId);
    expect(recoveredFirstArea?.cast[0].areaId).toBe("rp-area-newest");

    files.set(
      `/proj/.ai-writer/roleplay/stories/${storyId}/timeline.json`,
      JSON.stringify({
        nodes: [
          { id: "tn-1", label: "自定义一", summary: "保留摘要", status: "active" },
          { id: "tn-2", label: "空节点二", summary: "", status: "planned" },
        ],
        scenes: [{ invalid: true }],
      }),
    );
    const recoveredWithNodes = await loadTimelineFile(PROJECT, storyId);
    expect(recoveredWithNodes.scenes.map((s) => s.id)).toEqual(["sn-1"]);
    expect(recoveredWithNodes.nodes).toEqual([
      { id: "tn-1", label: "自定义一", summary: "保留摘要", status: "active" },
      { id: "tn-2", label: "空节点二", summary: "", status: "planned" },
    ]);

    const deadId = "st-empty-dead";
    files.set(`/proj/.ai-writer/roleplay/stories/${deadId}/story.json`, "{}");
    expect(await loadStoryFile(PROJECT, deadId)).toBeNull();
  });

  it("hydrates default director config for legacy stories and round-trips/clears director-plan.json", async () => {
    const storyId = "st-legacy";
    await saveStoryFile(PROJECT, {
      meta: {
        id: storyId,
        title: "旧版故事",
        sharedKnowledge: emptySharedKnowledge(),
        cursorNodeId: null,
        activeSceneId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      cast: [],
    });
    const loaded = await loadStoryFile(PROJECT, storyId);
    expect(loaded?.meta.director).toEqual({ modelId: null, instruction: "" });

    await saveDirectorPlan(PROJECT, storyId, "sn-1", {
      id: "dp-abc",
      sceneId: "sn-1",
      authorIdea: "先对峙后转场",
      approach: "一步步推",
      status: "draft",
      beats: [
        {
          id: "b1",
          kind: "interact",
          title: "对峙",
          detail: "围绕账簿",
          status: "pending",
          targetCastIds: ["sc-shen", "../bad"],
          maxTurns: 99,
          directorCue: "试探账簿来源",
        },
        {
          id: "b1",
          kind: "narration",
          title: "重复ID应去重",
          detail: "不应保留重复beat id",
          status: "pending",
        },
        {
          id: "b2",
          kind: "narration",
          title: "旁白",
          detail: "雨势渐大",
          status: "pending",
          directorCue: "NON_INTERACT_CUE_SHOULD_STRIP",
        },
      ],
      createdAt: 10,
      updatedAt: 10,
    });
    const loadedPlan = await loadDirectorPlan(PROJECT, storyId, "sn-1");
    expect(loadedPlan?.beats).toHaveLength(2);
    expect(loadedPlan?.beats[0].targetCastIds).toEqual(["sc-shen"]);
    expect(loadedPlan?.beats[0].maxTurns).toBe(MAX_AUTO_TURNS);
    expect(loadedPlan?.beats[0].directorCue).toBe("试探账簿来源");
    expect(loadedPlan?.beats[1].directorCue).toBeUndefined();

    await clearDirectorPlan(PROJECT, storyId, "sn-1");
    expect(await loadDirectorPlan(PROJECT, storyId, "sn-1")).toBeNull();
  });
});
