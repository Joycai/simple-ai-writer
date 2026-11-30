import { beforeEach, expect, it, vi } from "vitest";
import type { AiConn } from "../../ai/conn";
import { prepareStateGroups } from "../../context/stateGroups";
import type { LoreEntity, LoreIndex } from "../../lore/model";
import { readFile } from "../../fs/fileio";
import type { RoleplayAgent, SceneTurn } from "../model";
import { roleplayStateContext, roleplayTurnWindow, visibleStateIndex } from "../facetState";
import { listArchives } from "../store";
import { renderTranscript } from "../transcript";

vi.mock("../store", () => ({ listArchives: vi.fn() }));
vi.mock("../../fs/fileio", () => ({ readFile: vi.fn() }));
vi.mock("../../context/stateGroups", () => ({
  prepareStateGroups: vi.fn(async () => ({ text: "", facetKeys: new Set(), enactedFacetKeys: new Set(), degraded: false, omitted: false })),
}));
const character = { id: "rp-hero", kind: "character", primaryDirPath: "/hero", boundPaths: [] } as unknown as RoleplayAgent;
const entity = (name: string): LoreEntity => ({
  dirPath: "/" + name, id: name, name, aliases: [], category: "people",
  summary: "", collections: [], mdFiles: [], images: [], avatarPath: null,
  stateGroups: [{ id: "form", name: "Form", description: "Current appearance" }],
  facets: ["girl", "elder"].map((title) => ({ title, group: "form", file: title + ".md",
    slot: null, keys: [], priority: 0, mode: "auto", charCount: 1 })),
});
const index: LoreIndex = { people: [entity("hero"), entity("guest")] };
const turn = (index: number, speaker: SceneTurn["speaker"], text: string): SceneTurn => ({
  index, speaker, speakerName: speaker, text, at: 0,
});
const options = () => ({ projectPath: "/p", agent: character, sceneNo: 3, loreIndex: index, scope: null,
  prior: [turn(1, "agent", "I came home.")], turnText: "welcome", matchText: "welcome", refDirs: [],
  conn: {} as AiConn, signal: new AbortController().signal, isCurrent: () => true, maxChars: 2000 });

beforeEach(() => { vi.clearAllMocks(); });

it("includes retained earlier replies and keeps later queued questions out of the job", () => {
  const turns = [turn(1, "author", "Q1"), turn(2, "author", "Q2"), turn(3, "author", "Q3"), turn(4, "agent", "A1")];
  expect(roleplayTurnWindow(turns, 2)).toEqual({ prior: [turns[0], turns[3]], question: turns[1] });
});

it("filters other people's unseen forms from the reader and from automatic facet retrieval", async () => {
  const { visible, hidden } = await visibleStateIndex(character, index, "guest looks like a girl");
  expect(visible.people![0].facets).toHaveLength(2);
  expect(visible.people![1].facets.map((f) => f.title)).toEqual(["girl"]);
  expect(visible.people![1].facets[0]).toMatchObject({ summary: undefined, keys: [] });
  expect(hidden).toEqual(new Set(["/guest#elder.md", "/guest#girl.md"]));
});

it("keeps the character's own Windows entry visible and restores its legacy state", async () => {
  const self = { ...entity("hero"), dirPath: "D:/Draft#1/People/Hero" };
  const result = await roleplayStateContext({
    ...options(), agent: { ...character, primaryDirPath: String.raw`d:\DRAFT#1\people\HERO` },
    sceneNo: 1, loreIndex: { people: [self] }, scope: ["Elsewhere"],
    initial: [{ entity: "D:/Draft#1/People/HERO", group: "form", current: "GIRL.md", target: null }],
  });
  const [call] = vi.mocked(prepareStateGroups).mock.calls[0];
  expect(call.loreIndex.people?.[0]).toBe(self);
  expect(call.explicitDirs).toContain(self.dirPath);
  expect(call.acceptedText).toContain("current: girl");
  expect(result.hiddenFacets?.size).toBe(0);
});

it("reads this character's continued scenes back to the latest fresh boundary", async () => {
  vi.mocked(listArchives).mockResolvedValue([
    { no: 2, path: "/p/mine", discarded: false }, { no: 1, path: "/p/discarded", discarded: true },
  ]);
  const change = { entity: "/hero", group: "form", current: "girl.md", target: "elder.md" };
  vi.mocked(readFile).mockResolvedValue(renderTranscript(character.id, [turn(1, "agent", "homeward")], [change]));
  await roleplayStateContext(options());
  expect(readFile).toHaveBeenCalledExactlyOnceWith("/p/mine");
  const call = vi.mocked(prepareStateGroups).mock.calls[0][0];
  expect(call.timeline).toBe("roleplay:rp-hero:3");
  expect(call.acceptedText).toContain("current: girl · planned: elder");
  expect(call.acceptedText).toContain("homeward");
  expect(call.acceptedText).toContain("I came home.");
  expect(call.acceptedText).not.toContain("welcome");
  expect(call.turnText).toBe("welcome");
});

it("replays archived replies with their recorded questions, preserving unanswered and legacy turns", async () => {
  vi.mocked(listArchives).mockResolvedValue([{ no: 2, path: "/p/mine", discarded: false }]);
  const turns = [turn(1, "agent", "Legacy"), turn(2, "author", "Q1"), turn(3, "author", "Q2"),
    turn(4, "author", "Q3"), { ...turn(5, "agent", "A1"), replyTo: 2 },
    { ...turn(6, "agent", "A3"), replyTo: 4 }];
  vi.mocked(readFile).mockResolvedValue(renderTranscript(character.id, turns));
  await roleplayStateContext(options());
  const { acceptedText } = vi.mocked(prepareStateGroups).mock.calls[0][0];
  expect(acceptedText.split("\n").slice(0, 6)).toEqual([
    "agent: Legacy", "author: Q1", "agent: A1", "author: Q2", "author: Q3", "agent: A3",
  ]);
});

it("leaves narrator and other characters' sessions outside the character state source", async () => {
  vi.mocked(listArchives).mockResolvedValue([{ no: 2, path: "/old", discarded: true }]);
  const opts = options();
  await roleplayStateContext(opts);
  expect(readFile).not.toHaveBeenCalled();
  expect(listArchives).toHaveBeenCalledExactlyOnceWith("/p", character.id);
  expect(await roleplayStateContext({ ...opts, agent: { ...character, kind: "narrator" } })).toEqual({});
  expect(prepareStateGroups).toHaveBeenCalledTimes(1);
});
