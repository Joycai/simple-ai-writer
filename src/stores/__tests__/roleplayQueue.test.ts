import { beforeEach, expect, it, vi } from "vitest";
import type { RoleplayAgent } from "../../lib/roleplay/model";
import type { LoreEntity, LoreImage, LoreIndex } from "../../lib/lore/model";
import * as fileio from "../../lib/fs/fileio";
import * as chatRefs from "../../lib/agent/chatRefs";
import { runAgent } from "../../lib/agent/runtime";
import { runStructuredTask } from "../../lib/agent/structured";
import { appendTurn, loadTranscript } from "../../lib/roleplay/transcript";
import { listArchives, rosterPath, transcriptPath } from "../../lib/roleplay/store";
import { useRoleplayStore } from "../roleplayStore";

const files = new Map<string, string>();
const dirs = new Set<string>();
vi.mock("../../lib/fs/fileio", () => ({
  makeDir: async (path: string) => { dirs.add(path); },
  readDir: async (dir: string) => [...files.keys()].filter((path) =>
    path.startsWith(dir + "/") && !path.slice(dir.length + 1).includes("/"),
  ).map((path) => ({ path, name: path.slice(dir.length + 1), isDirectory: false })),
  fileExists: async (path: string) => files.has(path) || dirs.has(path),
  renamePath: async (from: string, to: string) => {
    if (!files.has(from)) throw new Error("missing " + from);
    files.set(to, files.get(from)!);
    files.delete(from);
  },
  removeFile: async (path: string) => { files.delete(path); },
  readFile: async (path: string) => files.get(path) ?? "",
  writeFile: async (path: string, text: string) => { files.set(path, text); },
  appendFile: async (path: string, text: string) => { files.set(path, (files.get(path) ?? "") + text); },
}));
vi.mock("../../i18n", () => ({ default: { t: (key: string) => key, language: "zh-CN" } }));
vi.mock("../../lib/keyStore", () => ({ loadApiKey: async () => "" }));
vi.mock("../../lib/agent/runtime", () => ({ runAgent: vi.fn(), repairToolCallPairing: vi.fn() }));
vi.mock("../../lib/image/normalize", () => ({
  imageForModel: async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    return { dataUrl: `data:image/png;base64,${png}`, bytes: Uint8Array.from(atob(png), c => c.charCodeAt(0)) };
  },
}));
vi.mock("../../lib/lore/gallery", async (original) => ({
  ...await original<typeof import("../../lib/lore/gallery")>(),
  withCurrentGalleryImage: async (dir: string, id: string, use: (image: LoreImage) => Promise<unknown>) => {
    const image = loreIndex.people?.find((entity) => entity.dirPath === dir)?.images.find((item) => item.id === id);
    return image ? use(image) : undefined;
  },
}));
vi.mock("../../lib/agent/structured", () => ({ runStructuredTask: vi.fn() }));
vi.mock("../../lib/ai/modelHealth", () => ({ recordRunOutcome: vi.fn() }));
vi.mock("../../lib/notify", () => ({ notify: vi.fn() }));
// Cold/reopened readers see the full accepted source instead of a cached delta.
vi.mock("../../lib/project", () => ({ getDb: async () => { throw new Error("offline"); } }));
vi.mock("../appStore", () => ({ useAppStore: { getState: () => ({
  loreBudgetTokens: 2000, contextUtilization: 0.8, autoCompact: false,
}) } }));
vi.mock("../agentStore", () => ({ useAgentStore: { getState: () => ({ rejectAll: vi.fn() }) } }));
vi.mock("../toolAppState", () => ({ toolAppState: {} }));
vi.mock("../aiStore", () => ({ useAiStore: { getState: () => ({
  activeModelId: "test", models: [{ id: "test", providerId: "p", modelId: "test", type: "multimodal", contextSize: 16000 }],
  providers: [{ id: "p", baseUrl: "https://test.invalid", apiStandard: "openai" }], subAgents: {},
}) } }));
vi.mock("../loreStore", () => ({ useLoreStore: { getState: () => ({ index: loreIndex, scope: null }) } }));

const hero: LoreEntity = {
  dirPath: "/p/lore/hero", id: "hero", name: "阿青", category: "people", aliases: [],
  summary: "", collections: [], mdFiles: [], images: [], avatarPath: null,
  stateGroups: [{ id: "outfit", name: "服装", description: "实际穿在身上的衣服" }],
  facets: ["红裙", "蓝裙"].map((title) => ({ title, group: "outfit", file: title + ".md",
    slot: null, keys: [], priority: 0, mode: "auto", charCount: 0 })),
};
const agent: RoleplayAgent = { id: "rp-queue", kind: "character", name: hero.name,
  primaryDirPath: hero.dirPath, boundPaths: [], modelId: null, areaId: null, authorPersona: null,
  createdAt: 0, updatedAt: 0, turnCount: 0, contextHash: null };
let loreIndex: LoreIndex;

beforeEach(() => {
  useRoleplayStore.getState().reset();
  files.clear();
  dirs.clear();
  loreIndex = { people: [hero] };
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("files bound gallery reports on their actual reply when another author turn queues mid-run", async () => {
  const { id } = agent;
  const boundFile = hero.facets[0].file;
  loreIndex = { people: [{
    ...hero,
    facets: [{ ...hero.facets[0], mode: "manual", imageIds: ["dress"] }],
    images: [{ id: "dress", file: "dress.png", absPath: `${hero.dirPath}/dress.png`, desc: "Red fabric", slot: null }],
  }] };
  files.set(`${hero.dirPath}/${boundFile}`, "A red dress.");
  useRoleplayStore.setState({
    projectPath: "/p", activeAgentId: id, order: [id],
    agents: { [id]: { ...agent, boundPaths: [`${hero.dirPath}#${boundFile}`] } },
  });
  vi.mocked(runStructuredTask).mockResolvedValue(JSON.stringify({ events: [] }));
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText, turnContextParts, onFirstTurnContextProjection }) => {
    const first = vi.mocked(runAgent).mock.calls.length === 1;
    onFirstTurnContextProjection?.(first ? [] : turnContextParts ?? [], messages);
    if (first) await blocked;
    onOutputText?.("Reply.");
    messages.push({ role: "assistant", content: "Reply." });
    return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
  });
  const { send } = useRoleplayStore.getState();
  try {
    await send(id, "Hello.");
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(1));
    await send(id, "Another question.");
    expect(useRoleplayStore.getState().sessions[id].turns.map((turn) => turn.speaker)).toEqual(["author", "author"]);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
  const session = useRoleplayStore.getState().sessions[id];
  expect(session.turns.map((turn) => turn.speaker)).toEqual(["author", "author", "agent", "agent"]);
  expect(Object.keys(session.contextTrace)).toEqual(["3", "4"]);
  expect(session.contextTrace[3].lore?.facetImages).toMatchObject([{ imageId: "dress", status: "budget" }]);
  expect(session.contextTrace[4].lore?.facetImages).toMatchObject([{ imageId: "dress", status: "sent" }]);
});

it("sends three questions while the first reply is pending and judges the third in conversation order", async () => {
  const questions = ["你换上了红裙。", "你接着换上了蓝裙。", "继续。"];
  const answers = ["我低头看了看身上的红裙。", "走吧。", "好。"];
  const sources: { accepted: string; turn: string }[] = [];
  vi.mocked(runStructuredTask).mockImplementation(async ({ userContent }) => {
    const { sources: source, groups } = JSON.parse(String(userContent));
    sources.push(source);
    const events = [];
    for (const field of ["accepted", "turn"] as const) {
      for (const line of source[field].split("\n")) {
        const outfit = line.match(/红裙|蓝裙/)?.[0];
        if (outfit) events.push({ action: "current", group: groups[0].group, member: outfit + ".md",
          from: "", purpose: "continuity", source: field, quote: line });
      }
    }
    return JSON.stringify({ events });
  });
  let release!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; });
  const formal: string[][] = [];
  vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText }) => {
    const index = formal.length;
    formal.push(messages.map((m) => String(m.content)));
    if (index === 0) await delay;
    onOutputText?.(answers[index]);
    messages.push({ role: "assistant", content: answers[index] });
    return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
  });
  const id = agent.id;
  useRoleplayStore.setState({ projectPath: "/p", activeAgentId: id, agents: { [id]: agent }, order: [id] });
  const { send } = useRoleplayStore.getState();
  const compose = chatRefs.buildChatMessage;
  let finishAttachment!: () => void;
  const slowAttachment = new Promise<void>((resolve) => { finishAttachment = resolve; });
  vi.spyOn(chatRefs, "buildChatMessage").mockImplementationOnce(async (...args) => {
    await slowAttachment;
    return compose(...args);
  });
  const sends = questions.map((q) => send(id, q));
  try {
    // The author's three texts are safe on disk while Q1 is still being composed.
    await vi.waitFor(() => expect(useRoleplayStore.getState().sessions[id]?.turns).toHaveLength(3));
    expect(formal).toHaveLength(0);
    finishAttachment();
    await Promise.all(sends);
    await vi.waitFor(() => {
      expect(useRoleplayStore.getState().sessions[id]?.error).toBeNull();
      expect(formal).toHaveLength(1);
      expect(useRoleplayStore.getState().queue.map((job) => job.authorIndex)).toEqual([2, 3]);
    });
    expect(useRoleplayStore.getState().sessions[id].turns.map((turn) => turn.text)).toEqual(questions);
  } finally {
    finishAttachment();
    release();
  }
  await vi.waitFor(() => {
    expect(useRoleplayStore.getState().sessions[id].error).toBeNull();
    expect(formal).toHaveLength(3);
    expect(useRoleplayStore.getState().running).toEqual([]);
  });
  expect(sources.map((s) => s.turn)).toEqual(questions);
  expect(sources[2].accepted.split("\n")).toEqual([
    "author: " + questions[0], agent.name + ": " + answers[0],
    "author: " + questions[1], agent.name + ": " + answers[1],
  ]);
  // This is the new injection just before Q3, not a matching line in an old turn.
  expect(formal[2][formal[2].length - 2]).toContain("narrativeState.now=蓝裙");
  const { turns } = await loadTranscript(transcriptPath("/p", id));
  expect(turns.map((turn) => turn.text)).toEqual([...questions, ...answers]);
  expect(turns.slice(3).map((turn) => turn.replyTo)).toEqual([1, 2, 3]);
});

it.each(["reopen", "switch"] as const)("retires a slow attachment on project %s before another send to the same agent", async (mode) => {
  const { id } = agent;
  const nextProject = mode === "reopen" ? "/p" : "/other";
  const state = useRoleplayStore.getState();
  for (const path of ["/p", nextProject]) files.set(rosterPath(path), JSON.stringify({ agents: [agent] }));
  await state.load("/p");
  await state.select(id);

  const replies: string[] = [];
  vi.mocked(runStructuredTask).mockResolvedValue(JSON.stringify({ events: [] }));
  vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText }) => {
    replies.push(String(messages[messages.length - 1].content));
    onOutputText?.("新回复。");
    messages.push({ role: "assistant", content: "新回复。" });
    return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
  });
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const compose = chatRefs.buildChatMessage;
  const readAttachment = vi.spyOn(chatRefs, "buildChatMessage").mockImplementationOnce(async (...args) => {
    await blocked;
    return compose(...args);
  });
  const old = state.send(id, "旧附件。");
  try {
    await vi.waitFor(() => expect(readAttachment).toHaveBeenCalledTimes(1));
    if (mode === "reopen") state.reset();
    await state.load(nextProject);
    await state.select(id);
    const fresh = state.send(id, "新问题。");
    await vi.waitFor(() => expect(replies).toEqual(["新问题。"]));
    await fresh;
  } finally {
    finish();
    await old;
  }
  await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
  expect(replies).toEqual(["新问题。"]);
  expect(useRoleplayStore.getState().queue).toHaveLength(0);
  const { turns } = await loadTranscript(transcriptPath(nextProject, id));
  expect(turns.map((t) => t.text)).toEqual([...(mode === "reopen" ? ["旧附件。"] : []), "新问题。", "新回复。"]);
});

it("recovers an author append still on disk during reset before numbering the reopened scene", async () => {
  const { id } = agent;
  const state = useRoleplayStore.getState();
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  await state.load("/p");
  await state.select(id);
  const write = fileio.writeFile;
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const slowWrite = vi.spyOn(fileio, "writeFile").mockImplementationOnce(async (...args) => {
    await blocked;
    return write(...args);
  });
  const old = state.send(id, "保存旧回合。");
  try {
    await vi.waitFor(() => expect(slowWrite).toHaveBeenCalled());
    state.reset();
    await state.load("/p");
    const selecting = state.select(id);
    finish();
    await Promise.all([old, selecting]);
    const turns = useRoleplayStore.getState().sessions[id].turns;
    expect(turns.map((turn) => [turn.index, turn.text])).toEqual([[1, "保存旧回合。"]]);
    expect(runAgent).not.toHaveBeenCalled();
  } finally {
    finish();
    await old;
  }
});


it.each(["continue", "fresh", "reopen fresh"] as const)(
  "separates scene memory from accepted outfit evidence after %s", async (mode) => {
    const { id } = agent;
    const state = useRoleplayStore.getState();
    const observed = "我换上了红裙。";
    const recap = { title: "红裙的来历", body: "我们聊过红裙的来历。", keys: [] };
    files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
    await appendTurn(transcriptPath("/p", id), id, {
      index: 1, speaker: "agent", speakerName: hero.name, at: 0, text: observed,
    });
    await state.load("/p");
    await state.select(id);
    await state.newSession(id, { mode: "continue", recap });
    expect(files.has(transcriptPath("/p", id))).toBe(false);
    if (mode !== "continue") {
      await state.newSession(id, { mode: "fresh" });
      expect(useRoleplayStore.getState().sessions[id].sceneNo).toBe(3);
    }
    if (mode === "reopen fresh") {
      state.reset();
      await state.load("/p");
      await state.select(id);
    }
    const continued = mode === "continue";
    expect(useRoleplayStore.getState().sessions[id].sceneNo).toBe(continued ? 2 : 3);
    expect((await listArchives("/p", id)).map((scene) => scene.discarded))
      .toEqual(continued ? [false] : [true, false]);
    const accepted: string[] = [];
    vi.mocked(runStructuredTask).mockImplementation(async ({ userContent }) => {
      const { sources, groups } = JSON.parse(String(userContent));
      accepted.push(sources.accepted);
      return JSON.stringify({ events: sources.accepted.includes(observed) ? [{
        source: "accepted", quote: observed, action: "current", member: "红裙.md",
        from: "", purpose: "continuity", group: groups[0].group,
      }] : [] });
    });
    const formal: string[] = [];
    vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText }) => {
      formal.push(messages.map((m) => String(m.content)).join("\n"));
      onOutputText?.("走吧。");
      messages.push({ role: "assistant", content: "走吧。" });
      return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
    });
    await state.send(id, "接下来去哪？ " + mode);
    await vi.waitFor(() => {
      expect(useRoleplayStore.getState().sessions[id].error).toBeNull();
      expect(formal).toHaveLength(1);
      expect(useRoleplayStore.getState().running).toEqual([]);
    });
    expect(accepted).toHaveLength(1);
    expect(accepted[0].includes(observed)).toBe(continued);
    expect(useRoleplayStore.getState().sessions[id].memory).toContainEqual(expect.objectContaining(recap));
    expect(formal[0]).toContain(recap.title);
    expect(formal[0].includes("narrativeState.now=红裙")).toBe(continued);
  },
);
