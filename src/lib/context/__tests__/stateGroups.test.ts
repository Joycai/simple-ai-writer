import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { LoreEntity, LoreIndex } from "../../lore/model";
import type { AiConn } from "../../ai/conn";
import { runStructuredTask } from "../../agent/structured";
import { prepareStateGroups } from "../stateGroups";
import { digest } from "../embeddingCache";

let raw: DatabaseSync;
vi.mock("../../project", () => ({ getDb: async () => ({
  execute: async (sql: string, args: SQLInputValue[] = []) => raw.prepare(sql).run(...args),
  select: async (sql: string, args: SQLInputValue[] = []) => raw.prepare(sql).all(...args),
}) }));
vi.mock("../../sqlTx", () => ({ sqlTransaction: async (_p: string, stmts: { sql: string; values: SQLInputValue[] }[]) => {
  for (const stmt of stmts) raw.prepare(stmt.sql).run(...stmt.values);
} }));
vi.mock("../../ai/conn", () => ({ connOptions: (conn: AiConn) => ({ contextSize: conn.model.contextSize }) }));
vi.mock("../../agent/structured", () => ({ runStructuredTask: vi.fn() }));
vi.mock("../../../i18n", () => ({ default: { t: (k: string) => k.split(".").pop() } }));

const group = JSON.stringify(["characters", "aya", "outfit"]);
const entity: LoreEntity = {
  category: "characters", id: "aya", dirPath: "/p/aya", name: "Aya", aliases: ["小绫"], summary: "",
  avatarPath: null, collections: ["book"], mdFiles: [], images: [],
  stateGroups: [{ id: "outfit", name: "服装", description: "实际穿着" }],
  facets: ["洋装", "红裙", "校服", "风衣"].map((title) => ({
    file: title + ".md", title, slot: null, keys: [title], group: "outfit", priority: 0, mode: "auto", charCount: 2,
  })),
};
type Request = Parameters<typeof prepareStateGroups>[0];
const probe = vi.mocked(runStructuredTask);
let timeline = "";
const cache = () => raw.prepare("SELECT payload FROM narrative_state_snapshots ORDER BY rowid").all()
  .map((row) => JSON.parse(String(row.payload)));
const run = (acceptedText: string, options: Partial<Request> = {}) => prepareStateGroups({
  projectPath: "/p", timeline, acceptedText, loreIndex: { characters: [entity] },
  conn: { model: { id: "m", contextSize: 8192 }, provider: { id: "p" }, apiKey: "" } as AiConn, ...options,
});
function event(action: string, member: string, source: string, quote: string, purpose = "continuity", from = "") {
  return { group, action, member: member && member + ".md", from: from && from + ".md", source, quote, purpose };
}
const reply = (...events: ReturnType<typeof event>[]) => probe.mockResolvedValueOnce(JSON.stringify({ events }));
beforeEach(() => { timeline = crypto.randomUUID(); raw = new DatabaseSync(":memory:"); probe.mockReset(); });
afterEach(() => raw.close());

it("tracks transitions but can retrieve a nonadjacent memory and a tentative intention together", async () => {
  const opening = "小绫把校服换成洋装赴约，聊起昨天的红裙。";
  reply(event("current", "洋装", "accepted", "把校服换成洋装", "continuity", "校服"),
    event("reference", "红裙", "accepted", "昨天的红裙", "recall"),
    event("plan", "风衣", "instruction", "去试风衣"));
  const r = await run(opening, { instruction: "去试风衣" });
  expect(r.text).toContain("before=校服 · now=洋装 · will=风衣");
  expect(r.text).toContain("红裙 (recall)");
  expect(r.facetKeys.size).toBe(4);
  expect(probe.mock.calls[0][0]).toMatchObject({ accounting: { task: "narrative-state", projectPath: "/p" } });
  expect(cache()[0].value.states[group]).not.toHaveProperty("will");
  expect((await run(opening)).text).toContain("will=?");
  expect(probe).toHaveBeenCalledTimes(1);
  const next = "她穿好风衣，把洋装递过去。";
  reply(event("current", "风衣", "accepted", "穿好风衣"));
  const n = await run(opening + next);
  expect(n.text).toContain("before=洋装 · now=风衣 · will=?");
  expect(cache().pop().value.states[group].now.evidence.at).toBe(opening.length + 1);
});

it("allows references to three forms without changing state from a recollection or hypothesis", async () => {
  const forms = ["少女", "成女", "老年"];
  const loreIndex: LoreIndex = { characters: [{ ...entity,
    facets: forms.map((title) => ({ ...entity.facets[0], file: title + ".md", title, keys: [] })) }] };
  reply(event("current", "少女", "accepted", "仍是少女"), event("reference", "老年", "accepted", "回忆老年", "recall"),
    event("reference", "成女", "accepted", "假如成女", "hypothesis"));
  const r = await run("小绫仍是少女，回忆老年面貌，假如成女又会怎样？", { loreIndex });
  expect(r.text).toContain("before=? · now=少女 · will=?");
  expect(r.facetKeys.size).toBe(3);
});

it("does not let a rewrite passage advance the anchor or a temporary roleplay turn enter storage", async () => {
  reply(event("current", "洋装", "accepted", "穿着洋装"), event("current", "风衣", "turn", "换上风衣"),
    event("reference", "红裙", "rewrite", "红裙", "comparison"));
  const r = await run("Aya穿着洋装", { turnText: "换上风衣", rewriteText: "红裙" });
  expect(r.text).toContain("before=洋装 · now=风衣");
  expect(JSON.stringify(cache())).not.toContain("换上风衣");
  const baseline = await run("Aya穿着洋装");
  expect(baseline.text).toContain("now=洋装");
  reply(event("current", "红裙", "rewrite", "红裙"));
  const bad = await run("Aya穿着洋装", { rewriteText: "换成红裙" });
  expect(bad.degraded).toBe(true);
  expect(bad.text).toContain("now=洋装");
});

it("checks the actual prefix after undo and isolates roleplay timelines, scope, and manual facets", async () => {
  reply(event("current", "洋装", "accepted", "洋装"));
  await run("Aya洋装");
  reply(event("current", "红裙", "accepted", "红裙"));
  expect((await run("Aya红裙")).text).toContain("now=红裙");
  expect((await run("Aya洋装")).text).toContain("now=洋装");
  expect((await run("Aya红裙", { scope: ["other"] })).text).toBe("");
  const manual = { ...entity, facets: entity.facets.map((f) => ({ ...f, mode: "manual" as const })) };
  reply(event("current", "洋装", "turn", "洋装"));
  const other = await run("", { timeline: "new-scene", turnText: "洋装", explicitDirs: [entity.dirPath],
    scope: ["other"], loreIndex: { characters: [manual] } });
  expect(other.text).toContain("now=洋装");
  expect(other.facetKeys.size).toBe(0);
  expect(probe).toHaveBeenCalledTimes(3);
});

it("rejects fabricated quotes, outdated requests, and malformed outputs", async () => {
  reply(event("current", "风衣", "accepted", "invented"));
  expect((await run("Aya wears a dress")).degraded).toBe(true);
  expect(cache()).toEqual([]);
  let current = true;
  probe.mockImplementationOnce(async () => { current = false; return '{"events":[]}'; });
  await expect(run("Aya wears a dress", { isCurrent: () => current })).rejects.toMatchObject({ name: "AbortError" });
  expect(cache()).toEqual([]);
  probe.mockResolvedValueOnce("not JSON");
  expect((await run("Aya")).degraded).toBe(true);
});

it("reads the available tail on a small window and persists its evidence coverage for the next turn", async () => {
  const small = { model: { id: "small", contextSize: 2048 }, provider: { id: "p" } } as AiConn;
  const accepted = "小绫" + "逛街。".repeat(9000) + "穿上风衣。";
  reply(event("current", "风衣", "accepted", "穿上风衣"));
  const first = await run(accepted, { conn: small });
  expect(first.degraded).toBe(true);
  expect(first.text).toContain("now=风衣");
  expect(cache()[0].readFrom).toBeGreaterThan(0);
  expect(cache()[0].value.states[group].now.evidence.at).toBe(accepted.indexOf("穿上风衣"));
  reply(event("plan", "洋装", "accepted", "准备换洋装"));
  const continued = await run(accepted + "准备换洋装", { conn: small });
  expect(continued.text).toContain("now=风衣 · will=洋装");
  expect(JSON.parse(String(probe.mock.calls[1][0].userContent)).sources.accepted).toBe("准备换洋装");
  expect(probe).toHaveBeenCalledTimes(2);
});

it("clears a cancelled plan and shifts current into before when the new state is unknown", async () => {
  reply(event("current", "洋装", "accepted", "身穿洋装"), event("plan", "风衣", "accepted", "打算试试"),
    event("end", "", "accepted", "脱下洋装"), event("cancel", "风衣", "accepted", "决定不试"));
  const r = await run("Aya身穿洋装，打算试试风衣。她决定不试，回家脱下洋装。");
  expect(r.text).toContain("before=洋装 · now=? · will=?");
});

it.each(["", "Aya身穿校服。"])("records an explicitly ended member despite the previous checkpoint %j", async (opening) => {
  if (opening) {
    reply(event("current", "校服", "accepted", "身穿校服"));
    await run(opening);
  }
  const removed = "她脱下红裙";
  reply(event("end", "红裙", "accepted", removed));
  const result = await run(opening + removed);
  expect(result.text).toContain("before=红裙 · now=? · will=?");
  const saved = cache().pop().value;
  expect(saved.states[group].before.evidence.quote).toBe(removed);
  expect(saved.witnessed).toContainEqual(expect.objectContaining({ member: "红裙.md", evidence: saved.states[group].before.evidence }));
});

it.each([
  { text: "我看到她脱下红裙。", action: "end", hidden: false },
  { text: "我猜她脱下了红裙。", action: "reference", hidden: true },
])("gates an outsider's outfit on witnessing its removal: $text", async ({ text, action, hidden }) => {
  const { roleplayStateContext } = await import("../../roleplay/facetState");
  type Opts = Parameters<typeof roleplayStateContext>[0];
  probe.mockImplementationOnce(async ({ userContent }) => {
    const { groups } = JSON.parse(String(userContent));
    return JSON.stringify({ events: [{ group: groups[0].group, action, member: groups[0].members[0].member,
      from: "", source: "turn", quote: text, purpose: hidden ? "hypothesis" : "continuity" }] });
  });
  const result = await roleplayStateContext({
    projectPath: "/p", sceneNo: 1, agent: { id: timeline, kind: "character", primaryDirPath: null, boundPaths: [] } as unknown as Opts["agent"],
    prior: [], turnText: text, matchText: text, refDirs: [], loreIndex: { characters: [entity] }, scope: null,
    conn: { model: { id: "reader", contextSize: 8192 }, provider: { id: "p" } } as AiConn,
    signal: new AbortController().signal, isCurrent: () => true, maxChars: 2000,
  });
  expect(result.stateGroups?.text).toContain(hidden ? "红裙 (hypothesis)" : "before=红裙 · now=?");
  expect(result.hiddenFacets?.has("/p/aya#红裙.md")).toBe(hidden);
  expect(result.stateGroups?.facetKeys.has("/p/aya#红裙.md")).toBe(!hidden);
});

it("refreshes when group membership changes, even if the manuscript and position are identical", async () => {
  const accepted = "Aya穿好洋装。她拿起风衣。";
  reply(event("current", "洋装", "accepted", "穿好洋装"));
  expect((await run(accepted)).text).toContain("now=洋装");
  const newEntity = { ...entity, facets: entity.facets.filter((f) => f.title !== "洋装") };
  reply(event("reference", "风衣", "accepted", "拿起风衣", "perception"));
  const r = await run(accepted, { loreIndex: { characters: [newEntity] } });
  expect(r.text).not.toContain("now=洋装");
  expect(r.text).toContain("风衣 (perception)");
  expect(probe).toHaveBeenCalledTimes(2);
});

it("returns no inference for a group outside scope and retains a verified checkpoint on transport failure", async () => {
  const accepted = "Aya穿上洋装。";
  expect((await run(accepted, { scope: ["secret"] })).facetKeys.size).toBe(0);
  expect(probe).not.toHaveBeenCalled();
  reply(event("current", "洋装", "accepted", "穿上洋装"));
  await run(accepted);
  probe.mockRejectedValueOnce(new Error("unavailable"));
  const r = await run(accepted + "她回头看了看。", { maxChars: 60 });
  expect(r.degraded).toBe(true);
  expect(r.text).toContain("now=洋装");
  expect(cache()).toHaveLength(1);
});

it("discovers a verified prior group when an explicit reference gives way to pronouns", async () => {
  const opening = "She was wearing the dress.";
  reply(event("current", "洋装", "accepted", "wearing the dress"));
  await run(opening, { explicitDirs: [entity.dirPath] });
  reply();
  const next = await run(opening + " She opened the door.");
  expect(next.text).toContain("now=洋装");
  expect(JSON.parse(String(probe.mock.calls[1][0].userContent)).priorStates[0].now).toBe("洋装.md");
  expect((await run("A different version, only a pronoun.")).text).toBe("");
});

it("fulfills an intention on the intended occasion while keeping the immediately previous state", async () => {
  const opening = "Aya把校服换成洋装，说今晚仍穿洋装赴宴。午饭时她仍穿着洋装。";
  reply(event("current", "洋装", "accepted", "把校服换成洋装", "continuity", "校服"),
    event("plan", "洋装", "accepted", "今晚仍穿洋装赴宴"),
    event("current", "洋装", "accepted", "午饭时她仍穿着洋装"));
  expect((await run(opening)).text).toContain("before=校服 · now=洋装 · will=洋装");
  reply(event("reference", "洋装", "turn", "想象她穿着洋装赴宴", "hypothesis"));
  expect((await run(opening, { turnText: "我想象她穿着洋装赴宴。" })).text).toContain("will=洋装");
  reply(event("fulfill", "洋装", "accepted", "晚间她如约穿着洋装赴宴"));
  const result = await run(opening + "晚间她如约穿着洋装赴宴。");
  expect(result.text).toContain("before=校服 · now=洋装 · will=?");
  expect(cache().pop().value.states[group].now.evidence.quote).toBe("晚间她如约穿着洋装赴宴");
});

it.each([["current", "洋装"], ["fulfill", "?"]])("uses the explicit previous member when %s returns to the last known outfit", async (action, expectedPlan) => {
  const opening = "Aya把校服换成洋装，说舞会那天也要穿洋装。";
  reply(event("current", "洋装", "accepted", "把校服换成洋装", "continuity", "校服"),
    event("plan", "洋装", "accepted", "舞会那天也要穿洋装"));
  await run(opening);
  const transition = "从风衣换回洋装";
  const next = action === "fulfill" ? "舞会那天，她果然从风衣换回洋装。" : "次日，她从风衣换回洋装。";
  reply(event(action, "洋装", "accepted", transition, "continuity", "风衣"));
  const updated = await run(opening + next);
  expect(updated.text).toContain(`before=风衣 · now=洋装 · will=${expectedPlan}`);
  const slots = cache().pop().value.states[group];
  expect(slots.before.evidence.quote).toBe(transition);
  expect(slots.now.evidence.quote).toBe(transition);

  reply(event("current", "洋装", "accepted", "她仍穿着洋装"));
  await run(opening + next + "她仍穿着洋装。");
  expect(cache().pop().value.states[group]).toEqual(slots);
});

it.each([3, 4])("rereads text covered by snapshots using the older v%i transition rules", async (version) => {
  const opening = "Aya把校服换成洋装。次日，她从风衣换回洋装。";
  const first = event("current", "洋装", "accepted", "把校服换成洋装", "continuity", "校服");
  reply(first);
  await run(opening);
  const groups = JSON.parse(String(probe.mock.calls[0][0].userContent)).groups;
  const oldRoster = await digest(JSON.stringify([version, groups]));
  raw.prepare("UPDATE narrative_state_snapshots SET roster = ?").run(oldRoster);

  reply(first, event("current", "洋装", "accepted", "从风衣换回洋装", "continuity", "风衣"));
  const next = opening + "她推门离开。";
  expect((await run(next)).text).toContain("before=风衣 · now=洋装");
  expect(JSON.parse(String(probe.mock.calls[1][0].userContent)).sources.accepted).toBe(next);
});

it("fulfilling a different current state shifts the previous member, and plans cannot fulfill themselves", async () => {
  const opening = "Aya身穿洋装，打算试穿风衣。";
  reply(event("current", "洋装", "accepted", "身穿洋装"), event("plan", "风衣", "accepted", "打算试穿风衣"));
  await run(opening);
  for (const [source, field] of [["instruction", "instruction"], ["rewrite", "rewriteText"], ["following", "followingText"]]) {
    reply(event("fulfill", "风衣", source, "穿好风衣"));
    const result = await run(opening, { [field]: "穿好风衣" });
    expect(result.degraded).toBe(true);
    expect(result.text).toContain("now=洋装 · will=风衣");
  }
  reply(event("fulfill", "风衣", "turn", "穿好风衣"));
  const enacted = await run(opening, { turnText: "她穿好风衣。" });
  expect(enacted.text).toContain("before=洋装 · now=风衣 · will=?");
  expect(cache().pop().value.states[group].will.member).toBe("风衣.md");
});

it("remembers an outsider's witnessed outfits after history folding and reload, revealing only a selected one", async () => {
  const { roleplayStateContext } = await import("../../roleplay/facetState");
  type Opts = Parameters<typeof roleplayStateContext>[0];
  const source = "我看见小绫从校服换成洋装。后来我看见她换上风衣。我猜她也有红裙。";
  const turns = [{ index: 1, speaker: "author" as const, speakerName: "我", at: 0, text: source }];
  const opts: Opts = {
    projectPath: "/p", sceneNo: 1, agent: { id: "rp-abc-0001", kind: "character", primaryDirPath: null, boundPaths: [] } as unknown as Opts["agent"],
    prior: turns, turnText: "", matchText: "", refDirs: [], loreIndex: { characters: [entity] },
    scope: null, conn: { model: { id: "reader", contextSize: 8192 }, provider: { id: "p" } } as AiConn,
    signal: new AbortController().signal, isCurrent: () => true, maxChars: 2000,
  };
  probe.mockImplementationOnce(async ({ userContent }) => {
    const candidate = JSON.parse(String(userContent)).groups[0];
    const members = candidate.members as { name: string; member: string }[];
    const file = (name: string) => members.find((m) => m.name === name)!.member;
    const evt = (action: string, name: string, source: string, quote: string, from = "", purpose = "continuity") =>
      ({ group: candidate.group, action, member: file(name), from: from ? file(from) : "", source, quote, purpose });
    return JSON.stringify({ events: [
      evt("current", "洋装", "accepted", "我看见小绫从校服换成洋装", "校服"),
      evt("current", "风衣", "accepted", "我看见她换上风衣"),
      evt("reference", "红裙", "accepted", "我猜她也有红裙", "", "hypothesis"),
      evt("current", "红裙", "turn", "我现在看到她穿上红裙"),
    ] });
  });
  await roleplayStateContext({ ...opts, turnText: "我现在看到她穿上红裙", matchText: "我现在看到她穿上红裙" });
  const saved = cache()[0].value;
  expect(saved.witnessed).toHaveLength(3);
  expect(saved.witnessed.every((w: { evidence: { source: string } }) => w.evidence.source === "accepted")).toBe(true);
  expect(saved.references).toEqual([]);

  // Cold modules drop both the request cache and the wire history. The role
  // reconstructs from retained transcript turns and its verified SQLite row.
  vi.resetModules();
  const { roleplayStateContext: resumed } = await import("../../roleplay/facetState");
  const { runStructuredTask: resumedTask } = await import("../../agent/structured");
  const reader = vi.mocked(resumedTask);
  reader.mockImplementation(async ({ userContent }) => {
    const req = JSON.parse(String(userContent));
    expect(req.sources.accepted).toBe("");
    const events = (req.groups[0].members as { name: string; member: string }[])
      .filter((m) => req.sources.turn.includes(m.name)).map((m) => ({
        group: req.groups[0].group, action: "reference", member: m.member, from: "", source: "turn",
        quote: m.name, purpose: "recall",
      }));
    return JSON.stringify({ events });
  });
  const read = (text: string, prior = turns) => resumed({ ...opts, prior, turnText: text, matchText: text });
  const routine = await read("去约会吧。");
  expect(routine.stateGroups?.facetKeys.has("/p/aya#校服.md")).toBe(false);
  expect(routine.hiddenFacets?.has("/p/aya#校服.md")).toBe(true);
  const recall = await read("你还记得校服吗？我还猜过她穿红裙。");
  expect(recall.stateGroups?.text).toContain("before=洋装 · now=风衣");
  expect(recall.stateGroups?.facetKeys.has("/p/aya#校服.md")).toBe(true);
  expect(recall.hiddenFacets?.has("/p/aya#校服.md")).toBe(false);
  expect(recall.hiddenFacets?.has("/p/aya#红裙.md")).toBe(true);
  // The first wire turn used to contain the uniform body. Force that turn
  // through actual compaction and verify that retrieval can read it again.
  const { compactSceneNow, prepareContinuedHistory } = await import("../../roleplay/run");
  const { createRoleplayMeta } = await import("../../roleplay/context");
  const io = await import("../../fs/fileio");
  const meta = createRoleplayMeta();
  const history: import("../../ai/types").StreamMessage[] = [{ role: "system", content: "You are a witness." }];
  for (let i = 0; i < 12; i++) {
    const message = { role: "user" as const, content: i === 0 ? "retired original body" : "Go on " + i };
    history.push(message, { role: "assistant", content: "OK" });
    meta.turnStarts.push(message);
  }
  const disk = vi.spyOn(io, "readFile").mockImplementation(async (p) => String(p).endsWith("/校服.md")
    ? "The uniform has a brass button." : String(p).endsWith("/红裙.md") ? "An unrevealed secret." : "");
  const exists = vi.spyOn(io, "fileExists").mockResolvedValue(false);
  try {
    const folded = await compactSceneNow({ projectPath: "/p", agent: opts.agent, history, meta,
      ceilingTokens: 10000, summarize: async () => "Earlier conversation." });
    expect(folded.status).toBe("ok");
    if (folded.status !== "ok") throw new Error("Expected this history to have folded.");
    expect(JSON.stringify(folded.history)).not.toContain("retired original body");
    const next = await prepareContinuedHistory({ projectPath: "/p", agent: opts.agent, loreIndex: opts.loreIndex,
      history: folded.history, meta, wire: "还记得校服和红裙吗？", matchText: "还记得校服和红裙吗？",
      ...recall, loreBudgetChars: 2000, areaBudgetChars: 0, ceilingTokens: 10000, autoCompact: false,
      summarize: async () => "" });
    expect(JSON.stringify(next.history)).toContain("The uniform has a brass button.");
    expect(JSON.stringify(next.history)).not.toContain("An unrevealed secret.");
  } finally { disk.mockRestore(); exists.mockRestore(); }

  const rewound = await read("校服？", []);
  expect(rewound.hiddenFacets?.has("/p/aya#校服.md")).toBe(true);
});

it("revalidates individual witnesses when a new member grows the roster beyond the readable source window", async () => {
  const small = { model: { id: "small", contextSize: 2048 }, provider: { id: "p" } } as AiConn;
  const first = "Aya wore the uniform.";
  const subset = { ...entity, facets: [entity.facets[2]] };
  reply(event("current", "校服", "accepted", "wore the uniform"));
  await run(first, { conn: small, loreIndex: { characters: [subset] } });

  const tail = "She put on a coat. Earlier she wore a uniform.";
  const after = (prefix: string) => prefix + "Walking and talking. ".repeat(3000) + tail;
  const continueAfter = async (prefix: string, entry = entity) => {
    reply(event("current", "风衣", "accepted", "put on a coat"),
      event("reference", "校服", "accepted", "Earlier she wore a uniform", "recall"));
    const r = await run(after(prefix), { conn: small, loreIndex: { characters: [entry] } });
    const input = JSON.parse(String(probe.mock.lastCall![0].userContent));
    expect(input.sources.accepted).not.toContain(first);
    expect(r.degraded).toBe(true); // The old uniform event had to come from verified storage.
    expect(r.facetKeys.has("/p/aya#校服.md")).toBe(true);
    return r.enactedFacetKeys.has("/p/aya#校服.md");
  };
  expect(await continueAfter(first)).toBe(true);
  expect(await continueAfter("Aya asked about a uniform.")).toBe(false);
  // The old quote still occurs later, but its original prefix no longer does.
  expect(await continueAfter("Earlier: " + first)).toBe(false);
  const changed = { ...entity, stateGroups: [{ ...entity.stateGroups![0], description: "Imagined disguise" }] };
  expect(await continueAfter(first, changed)).toBe(false);
  const renamed = { ...entity, facets: entity.facets.map((f) => f.file === "校服.md"
    ? { ...f, title: "replacement", keys: [] } : f) };
  expect(await continueAfter(first, renamed)).toBe(false);
});

it("replays a role's verified early sighting after prepending a facet and reordering its roster outside the window", async () => {
  const { roleplayStateContext } = await import("../../roleplay/facetState");
  type Opts = Parameters<typeof roleplayStateContext>[0];
  const uniform = entity.facets[2];
  const dress = entity.facets[0];
  const coat = entity.facets[3];
  const opts: Opts = {
    projectPath: "/p", sceneNo: 1,
    agent: { id: "rp-abc-0009", kind: "character", primaryDirPath: null, boundPaths: [] } as unknown as Opts["agent"],
    prior: [], turnText: "", matchText: "", refDirs: [], loreIndex: {}, scope: null,
    conn: { model: { id: "small", contextSize: 2048 }, provider: { id: "p" } } as AiConn,
    signal: new AbortController().signal, isCurrent: () => true, maxChars: 1500,
  };
  const first = "我看到小绫身穿校服。她还提到洋装。";
  let originalId = "";
  const reader = vi.mocked((await import("../../agent/structured")).runStructuredTask);
  reader.mockImplementation(async ({ userContent }) => {
    const { groups, sources } = JSON.parse(String(userContent));
    const members = groups[0].members as { name: string; member: string }[];
    const id = members.find((m) => m.name === "校服")!.member;
    expect(id).toMatch(/^candidate\/[0-9a-f]{64}$/);
    expect(userContent).not.toContain(uniform.file);
    const sighting = sources.accepted.includes(first);
    if (sighting) originalId = id;
    else expect(id).toBe(originalId);
    return JSON.stringify({ events: [{ group: groups[0].group, action: sighting ? "current" : "reference", member: id,
      from: "", source: sighting ? "accepted" : "turn", quote: sighting ? first : "想起校服", purpose: sighting ? "continuity" : "recall" }] });
  });
  const read = (facets: typeof entity.facets, accepted: string, turnText: string) => roleplayStateContext({ ...opts,
    loreIndex: { characters: [{ ...entity, facets }] }, prior: [{ index: 1, speaker: "author", speakerName: "我", at: 0, text: accepted }],
    turnText, matchText: turnText,
  });
  const prior = await read([uniform, dress], first, "");
  expect(prior.hiddenFacets?.has("/p/aya#校服.md")).toBe(false);
  const long = first + "过了一阵。".repeat(6000) + "小绫问有没有风衣。";
  const after = await read([coat, dress, uniform], long, "我想起校服。");
  expect(after.stateGroups?.degraded).toBe(true);
  expect(JSON.parse(String(reader.mock.lastCall![0].userContent)).sources.accepted).not.toContain(first);
  expect(after.stateGroups?.facetKeys.has("/p/aya#校服.md")).toBe(true);
  expect(after.hiddenFacets?.has("/p/aya#风衣.md")).toBe(true);
});
