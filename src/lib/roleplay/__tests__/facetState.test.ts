import { describe, expect, it, vi } from "vitest";
import type { StreamMessage } from "../../ai/types";
import type { LoreFacet, LoreIndex } from "../../lore/model";
import { beginFacetStateTurn, facetGroups, parseFacetStateUpdate, renderFacetStates, restoreFacetStates } from "../facetState";
import type { FacetStateChange, RoleplayAgent, SceneTurn } from "../model";
import { parseTranscript, renderTranscript, renderTurn, truncateTurns } from "../transcript";

vi.mock("../../lore/entity", () => ({
  readEntityFile: vi.fn(async (_dir: string, file: string) => `---\nmode: auto\n---\n\nBody for ${file}`),
}));

const dir = "/lore/hero";
const agent = { kind: "character", primaryDirPath: dir, boundPaths: [] } as unknown as RoleplayAgent;
const facet = (file: string, group: string): LoreFacet => ({
  file, group, title: file, slot: null, keys: [file], priority: 0, mode: "auto", charCount: 100,
});
const index: LoreIndex = {
  characters: [{
    dirPath: dir, name: "Hero", id: "hero", category: "characters",
    summary: "", aliases: [], collections: [], images: [], avatarPath: null,
    mdFiles: ["index.md"], facets: [facet("armor.md", "outfit"), facet("casual.md", "outfit"), facet("wolf.md", "form")],
  }],
};
const config = facetGroups(agent, index);
const change = (current: string | null, target: string | null): FacetStateChange => ({
  entity: dir, group: "outfit", current, target,
});
const turn = (index: number, state?: FacetStateChange): SceneTurn => ({
  index, at: 0, speakerName: "", speaker: state ? "agent" : "author", text: `Turn ${index}`,
  ...(state ? { facetStates: [state] } : {}),
});

describe("roleplay facet state", () => {
  it("shows both facets during transition and only the new body after completion", async () => {
    const transitioning = restoreFacetStates(agent, config, [turn(1, change("armor.md", "casual.md"))]);
    const first = await renderFacetStates(config, transitioning, 1000);
    expect(first).toContain("### Current · outfit · armor.md\nBody for armor.md");
    expect(first).toContain("### Transition target · outfit · casual.md\nBody for casual.md");

    const completed = restoreFacetStates(agent, config, [turn(1, change("casual.md", null))]);
    const next = await renderFacetStates(config, completed, 1000);
    expect(next).toContain("### Current · outfit · casual.md\nBody for casual.md");
    expect(next).not.toContain("Body for armor.md");
    expect(next).not.toContain("mode: auto");
  });

  it("reserves body space for the transition target when the current facet is long", async () => {
    const states = restoreFacetStates(agent, config, [turn(1, change("armor.md", "casual.md"))]);
    const message = await renderFacetStates(config, states, 95);
    expect(message).toContain("### Current · outfit · armor.md\nBody");
    expect(message).toContain("### Transition target · outfit · casual.md\nBody");
  });

  it("replaces the live block and drops failed tool acknowledgements before retry", async () => {
    const question: StreamMessage = { role: "user", content: "换上便装吧。" };
    const history: StreamMessage[] = [question];
    const opts = {
      agent, config, history, question, turns: [turn(1, change("armor.md", null))],
      budget: 1000, matchText: "casual", signal: new AbortController().signal,
    };
    const draft = (await beginFacetStateTurn(opts))!;
    expect(history[0].content).toContain("Body for armor.md");
    expect(await draft.update({ group: "outfit", current: "casual.md", target: "" })).toBe(true);
    expect(history[0].content).toContain("Body for casual.md");
    expect(history[0].content).not.toContain("Body for armor.md");
    history.push({ role: "tool", tool_call_id: "call", content: "Updated" });
    draft.dispose(false);
    expect(history).toEqual([question]);
    const retry = (await beginFacetStateTurn(opts))!;
    expect(history[0].content).toContain("Body for armor.md");
    expect(retry.changes()).toEqual([]);
    await retry.update({ group: "outfit", current: "casual.md", target: "" });
    expect(retry.changes()).toEqual([change("casual.md", null)]);
    const reply: StreamMessage = { role: "assistant", content: "我穿好了。" };
    history.push(reply);
    retry.dispose(true);
    expect(history).toEqual([question, reply]);
  });

  it("keeps changes with the reply across reload and restores the kept state after rewind", () => {
    const before = change("armor.md", null);
    const after = change("casual.md", null);
    const turns = [turn(1), turn(2, before), turn(3), turn(4, after)];
    const reloaded = parseTranscript(renderTranscript("hero", turns)).turns;
    expect(reloaded).toEqual(turns);
    expect(restoreFacetStates(agent, config, reloaded).get("outfit")).toEqual(after);
    expect(renderTurn(reloaded[3])).not.toContain("roleplay-facets");
    const rewound = parseTranscript(renderTranscript("hero", truncateTurns(reloaded, 3))).turns;
    expect(restoreFacetStates(agent, config, rewound).get("outfit")).toEqual(before);
  });

  it("restores both inherited positions when rewinding the first turn of a continued scene", () => {
    const inherited = change("armor.md", "casual.md");
    const continued = parseTranscript(renderTranscript("hero", [
      turn(1), turn(2, change("casual.md", null)),
    ], [inherited]));
    expect(restoreFacetStates(agent, config, continued.turns, continued.initialFacetStates).get("outfit"))
      .toEqual(change("casual.md", null));
    const rewound = parseTranscript(renderTranscript(
      "hero", truncateTurns(continued.turns, 1), continued.initialFacetStates,
    ));
    expect(rewound.turns).toEqual([]);
    expect(restoreFacetStates(agent, config, rewound.turns, rewound.initialFacetStates).get("outfit"))
      .toEqual(inherited);
  });

  it("rejects unknown groups, other groups' facets and duplicate positions", () => {
    expect(parseFacetStateUpdate(config, { group: "outfit", current: "wolf.md", target: "" })).toBeNull();
    expect(parseFacetStateUpdate(config, { group: "outfit", current: "armor.md", target: "armor.md" })).toBeNull();
    expect(parseFacetStateUpdate(config, { group: "unknown", current: "", target: "" })).toBeNull();
    expect(parseFacetStateUpdate(config, { group: "outfit", current: "", target: "casual.md" }))
      .toEqual(change(null, "casual.md"));
  });

  it("uses a single bound facet as the starting state and preserves an explicit clear", () => {
    const bound = { ...agent, boundPaths: [`${dir}#armor.md`] };
    expect(restoreFacetStates(bound, config, []).get("outfit")).toEqual(change("armor.md", null));
    const cleared = change(null, null);
    expect(restoreFacetStates(bound, config, [turn(1, cleared)]).get("outfit")).toEqual(cleared);
    expect(restoreFacetStates({ ...bound, boundPaths: [...bound.boundPaths, `${dir}#casual.md`] }, config, []).size)
      .toBe(0);
  });
});
