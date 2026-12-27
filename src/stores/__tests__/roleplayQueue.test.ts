import { beforeEach, expect, it, vi } from "vitest";
import type { RoleplayAgent } from "../../lib/roleplay/model";
import type { LoreEntity, LoreImage, LoreIndex } from "../../lib/lore/model";
import type { AttachedItem } from "../../lib/lore/aiTask";
import { hasImageParts } from "../../lib/agent/imageHistory";
import * as fileio from "../../lib/fs/fileio";
import * as imageNormalize from "../../lib/image/normalize";
import * as chatRefs from "../../lib/agent/chatRefs";
import { runAgent } from "../../lib/agent/runtime";
import { runStructuredTask } from "../../lib/agent/structured";
import { appendTurn, loadTranscript } from "../../lib/roleplay/transcript";
import { parseMemory, renderMemory } from "../../lib/roleplay/memory";
import { agentDir, listArchives, memoryPath, rosterPath, sessionPath, transcriptPath } from "../../lib/roleplay/store";
import { resetRoleplaySlotsForTest, tryAcquireRoleplaySlot } from "../../lib/roleplay/scheduler";
import { useRoleplayStore } from "../roleplayStore";
import { useAiStore } from "../aiStore";

const files = new Map<string, string>();
const dirs = new Set<string>();
vi.mock("../../lib/fs/fileio", () => ({
  makeDir: async (path: string) => { dirs.add(path); },
  readDir: async (dir: string) => [...files.keys()].filter((path) =>
    path.startsWith(dir + "/") && !path.slice(dir.length + 1).includes("/"),
  ).map((path) => ({ path, name: path.slice(dir.length + 1), isDirectory: false })),
  fileExists: async (path: string) => files.has(path) || dirs.has(path),
  renamePath: async (from: string, to: string) => {
    if (dirs.has(from)) {
      for (const path of [...dirs]) if (path === from || path.startsWith(from + "/")) {
        dirs.add(to + path.slice(from.length)); dirs.delete(path);
      }
      for (const [path, contents] of [...files]) if (path.startsWith(from + "/")) {
        files.set(to + path.slice(from.length), contents); files.delete(path);
      }
      return;
    }
    if (!files.has(from)) throw new Error("missing " + from);
    files.set(to, files.get(from)!);
    files.delete(from);
  },
  removeDir: async (dir: string) => {
    for (const path of [...dirs]) if (path === dir || path.startsWith(dir + "/")) dirs.delete(path);
    for (const path of [...files.keys()]) if (path.startsWith(dir + "/")) files.delete(path);
  },
  removeFile: async (path: string) => { files.delete(path); },
  readFile: async (path: string) => files.get(path) ?? "",
  writeFile: async (path: string, text: string) => { files.set(path, text); },
  appendFile: async (path: string, text: string) => { files.set(path, (files.get(path) ?? "") + text); },
}));
vi.mock("../../i18n", () => ({ default: { t: (key: string, values?: { name?: string }) => key === "roleplay.area.defaultName" ? values?.name + "的旧事" : key, language: "zh-CN" } }));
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
  resetRoleplaySlotsForTest();
  useRoleplayStore.getState().reset();
  files.clear();
  dirs.clear();
  loreIndex = { people: [hero] };
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("keeps a newer binding change when an older disk check finishes last", async () => {
  const { id } = agent;
  const primary = `${hero.dirPath}/index.md`;
  files.set(primary, "The original character.");
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  const state = useRoleplayStore.getState();
  await state.load("/p");
  await state.refreshBinding(id);
  expect(useRoleplayStore.getState().agents[id].contextHash).not.toBeNull();

  let finishRead!: (text: string) => void;
  vi.spyOn(fileio, "readFile").mockImplementationOnce(() =>
    new Promise(resolve => { finishRead = resolve; }));
  const olderCheck = state.checkBindings();
  files.set(primary, "The edited character.");
  await state.checkBindings();
  expect(useRoleplayStore.getState().stale[id]).toBe(true);

  finishRead("The original character.");
  await olderCheck;
  expect(useRoleplayStore.getState().stale[id]).toBe(true);

  await state.refreshBinding(id);
  await state.checkBindings();
  expect(useRoleplayStore.getState().stale[id]).toBe(false);
});

it.each(["request error", "image deselected", "missing model", "legacy cache", "stopped"] as const)(
  "retries the same roleplay turn after reopening a session with %s", async (failure) => {
    const { id } = agent;
    const state = useRoleplayStore.getState();
    const path = transcriptPath("/p", id);
    const message = "Tell me about the trip.";
    const quote = "We left in the rain.";
    const modelMissing = failure === "missing model";
    const hasImages = failure === "request error" || failure === "image deselected";
    const refs: AttachedItem[] = hasImages ? ["map.png", "harbor.png"].map((name) => ({
      kind: "image", file: { kind: "image", name, path: `/p/${name}` },
      dataUrl: "data:image/png;base64,original",
    })) : [];
    if (hasImages) {
      const facet = { ...hero.facets[0], group: null, keys: ["trip"], imageIds: ["trip-photo"], modelImageIds: ["trip-photo"] };
      loreIndex = { people: [{
        ...hero, stateGroups: [], facets: [facet],
        images: [{ id: "trip-photo", file: "trip.png", absPath: `${hero.dirPath}/trip.png`, desc: "The harbor", slot: null }],
      }] };
      files.set(`${hero.dirPath}/${facet.file}`, "We stopped at the harbor.");
    }
    files.set(rosterPath("/p"), JSON.stringify({ agents: [{
      ...agent, modelId: modelMissing ? "missing" : null,
    }] }));
    vi.mocked(runStructuredTask).mockResolvedValue(JSON.stringify({ events: [] }));
    vi.mocked(runAgent).mockRejectedValue(failure === "stopped"
      ? new DOMException("Aborted", "AbortError") : new Error("Connection lost"));
    await state.load("/p");
    await state.select(id);
    await state.send(id, message, refs, quote);
    await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
    const expectedError = useRoleplayStore.getState().sessions[id].error;
    expect(expectedError).toBe(failure === "stopped" ? null
      : modelMissing ? "ai.errors.modelNotFound" : "Error: Connection lost");
    expect(files.get(sessionPath("/p", id))).not.toContain("base64,original");
    if (hasImages) {
      expect(vi.mocked(runAgent).mock.lastCall?.[0].turnContextParts).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image_url" })]),
      );
    }
    if (failure === "image deselected") loreIndex.people![0].facets[0].modelImageIds = undefined;

    if (failure === "legacy cache") {
      const cachePath = sessionPath("/p", id);
      const legacyCache = JSON.parse(files.get(cachePath)!);
      delete legacyCache.retry;
      files.set(cachePath, JSON.stringify(legacyCache));
    }
    state.reset();
    await state.load("/p");
    await state.select(id);
    expect(useRoleplayStore.getState().sessions[id]).toMatchObject({
      lastJob: { authorIndex: 1 },
      error: failure === "legacy cache" ? "roleplay.unanswered" : expectedError,
      stopped: failure === "stopped",
    });
    if (modelMissing) await state.setAgentModel(id, "test");
    if (failure === "request error") {
      const read = imageNormalize.imageForModel;
      const readImage = vi.spyOn(imageNormalize, "imageForModel").mockImplementation(async (imagePath, root) => {
        if (imagePath === "/p/map.png") throw new Error("missing");
        return read(imagePath, root);
      });
      state.retry(id);
      await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
      expect(useRoleplayStore.getState().sessions[id]).toMatchObject({
        error: "Error: roleplay.composer.refUnreadable",
        lastJob: { authorIndex: 1 },
      });
      expect(runAgent).toHaveBeenCalledTimes(1);
      readImage.mockRestore();
    }

    const prompts: string[] = [];
    const withImages: boolean[] = [];
    vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText, turnContextParts }) => {
      prompts.push(messages.map((m) => typeof m.content === "string" ? m.content
        : (m.content ?? []).flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")).join("\n"));
      withImages.push(messages.some(hasImageParts));
      if (hasImages) {
        if (failure === "image deselected") expect(turnContextParts ?? []).toEqual([]);
        else expect(turnContextParts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "image_url" })]));
        const imageParts = messages.filter(hasImageParts).flatMap((m) =>
          Array.isArray(m.content) ? m.content.filter((part) => part.type === "image_url") : [],
        );
        expect(imageParts).toHaveLength(2);
      }
      onOutputText?.("We walked to the harbor.");
      messages.push({ role: "assistant", content: "We walked to the harbor." });
      return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
    });
    state.retry(id);
    await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
    expect(prompts).toHaveLength(1);
    expect(withImages).toEqual([hasImages]);
    expect(prompts[0].split(message)).toHaveLength(2);
    expect(prompts[0].includes(quote)).toBe(failure !== "legacy cache");
    const { turns } = await loadTranscript(path);
    expect(turns.map((turn) => [turn.speaker, turn.replyTo])).toEqual([["author", undefined], ["agent", 1]]);

    state.reset();
    await state.load("/p");
    await state.select(id);
    expect(useRoleplayStore.getState().sessions[id]).toMatchObject({ lastJob: null, error: null, stopped: false });
  },
);

it("recovers the latest unanswered question even when an earlier reply was appended after it", async () => {
  const { id } = agent;
  const state = useRoleplayStore.getState();
  const path = transcriptPath("/p", id);
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  await appendTurn(path, id, { index: 1, speaker: "author", speakerName: "", at: 0, text: "First question." });
  await appendTurn(path, id, { index: 2, speaker: "author", speakerName: "", at: 0, text: "Second question." });
  await appendTurn(path, id, { index: 3, speaker: "agent", speakerName: hero.name, at: 0, replyTo: 1, text: "First answer." });
  await state.load("/p");
  await state.select(id);
  expect(useRoleplayStore.getState().sessions[id].lastJob).toMatchObject({ authorIndex: 2, wire: "Second question." });
  expect(runAgent).not.toHaveBeenCalled();
});

it("retries saved pictures through a group whose later member supports images", async () => {
  const settings = useAiStore.getState();
  const vision = { ...settings.models[0], name: "Vision", enabled: true };
  vi.spyOn(useAiStore, "getState").mockReturnValue({
    ...settings,
    activeModelId: "group:mixed",
    models: [{ ...vision, id: "text", modelId: "text", type: "text" }, vision],
    modelGroups: [{ id: "mixed", name: "Mixed", memberIds: ["text", vision.id] }],
  });
  const { id } = agent;
  const state = useRoleplayStore.getState();
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  vi.mocked(runStructuredTask).mockResolvedValue(JSON.stringify({ events: [] }));
  vi.mocked(runAgent).mockRejectedValueOnce(new Error("Connection lost"));
  await state.load("/p");
  await state.select(id);
  await state.send(id, "Describe this picture.", [{
    kind: "image", file: { kind: "image", name: "map.png", path: "/p/map.png" },
    dataUrl: "data:image/png;base64,original",
  }]);
  await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
  expect(runAgent).toHaveBeenCalledOnce();

  state.reset();
  await state.load("/p");
  await state.select(id);
  vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText }) => {
    expect(messages.some(hasImageParts)).toBe(true);
    onOutputText?.("A map.");
    messages.push({ role: "assistant", content: "A map." });
    return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
  });
  state.retry(id);
  await vi.waitFor(() => expect(useRoleplayStore.getState().running).toEqual([]));
  expect(runAgent).toHaveBeenCalledTimes(2);
  expect(useRoleplayStore.getState().sessions[id].error).toBeNull();
});

it("files bound gallery reports on their actual reply when another author turn queues mid-run", async () => {
  const { id } = agent;
  const boundFile = hero.facets[0].file;
  loreIndex = { people: [{
    ...hero,
    facets: [{ ...hero.facets[0], mode: "manual", imageIds: ["dress"], modelImageIds: ["dress"] }],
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

it("keeps both notebook writes and patches only the edited fields", async () => {
  const state = useRoleplayStore.getState();
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  await state.load("/p");
  await state.select(agent.id);
  const item = { kind: "scene" as const, body: "正文", subject: "灯塔", keys: ["归航"] };
  await Promise.all([
    state.addMemory(agent.id, { ...item, title: "甲" }),
    state.addMemory(agent.id, { ...item, title: "乙" }),
  ]);
  await Promise.all([
    state.reviseMemory(agent.id, "m1", { title: "新标题" }),
    state.reviseMemory(agent.id, "m1", { body: "新正文" }),
  ]);
  const path = memoryPath("/p", agent.id);
  const records = parseMemory(files.get(path)!).records;
  expect(records.map(r => r.title)).toEqual(["新标题", "乙"]);
  expect(records[0]).toMatchObject({ id: "m1", kind: "scene", body: "新正文", subject: "灯塔", keys: ["归航"], scene: 1, turn: 0 });
  const beforeFailure = files.get(path);
  vi.spyOn(fileio, "fileExists").mockResolvedValueOnce(false);
  const read = vi.spyOn(fileio, "readFile").mockRejectedValueOnce(new Error("disk unavailable"));
  await expect(state.addMemory(agent.id, { ...item, title: "重试" })).rejects.toThrow("disk unavailable");
  expect(files.get(path)).toBe(beforeFailure);
  read.mockRestore();
  await state.addMemory(agent.id, { ...item, title: "重试" });
  expect(parseMemory(files.get(path)!).records.map(r => r.id)).toEqual(["m1", "m2", "m3"]);
});
it("leaves the transcript intact when rewind cannot read the notebook", async () => {
  const state = useRoleplayStore.getState();
  const path = transcriptPath("/p", agent.id);
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  await appendTurn(path, agent.id, { index: 1, at: 0, speaker: "author", speakerName: "", text: "雾还没散。" });
  await state.load("/p");
  await state.select(agent.id);
  await state.addMemory(agent.id, { kind: "note", title: "灯", body: "仍亮着", subject: null });
  const before = files.get(path);
  vi.spyOn(fileio, "readFile").mockRejectedValueOnce(new Error("notebook unavailable"));
  expect(await state.rewind(agent.id, 1)).toBeNull();
  expect(files.get(path)).toBe(before);
  expect(useRoleplayStore.getState().sessions[agent.id].turns).toHaveLength(1);
});

it("excludes overlapping scene writes and restores the transcript when a rewind write fails", async () => {
  const state = useRoleplayStore.getState();
  const tPath = transcriptPath("/p", agent.id), mPath = memoryPath("/p", agent.id);
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  await appendTurn(tPath, agent.id, { index: 1, at: 0, speaker: "author", speakerName: "", text: "原话" });
  files.set(mPath, renderMemory(agent.id, { next: 2, records: [{ id: "m1", kind: "pact", title: "原记录",
    body: "", turn: 1, scene: 1, subject: null, status: "open", keys: [], updatedAt: 0 }] }));
  await state.load("/p");
  await state.select(agent.id);
  const transcript = files.get(tPath), memory = files.get(mPath);
  let proceed!: () => void, reached!: () => void;
  const paused = new Promise<void>(resolve => { reached = resolve; });
  const release = new Promise<void>(resolve => { proceed = resolve; });
  const write = fileio.writeFile;
  let fail = true;
  vi.spyOn(fileio, "writeFile").mockImplementation(async (path, value) => {
    if (path === mPath && fail) {
      fail = false;
      reached();
      await release;
      throw new Error("memory write failed");
    }
    await write(path, value);
  });
  const rewind = state.rewind(agent.id, 1);
  await paused;
  expect(state.canChangeScene(agent.id)).toBe(false);
  await state.send(agent.id, "不应落盘", []);
  expect(await state.rewind(agent.id, 1)).toBeNull();
  expect(await state.newSession(agent.id, { mode: "fresh" })).toBe(false);
  proceed();
  expect(await rewind).toBeNull();
  expect(files.get(tPath)).toBe(transcript);
  expect(files.get(mPath)).toBe(memory);
  expect(useRoleplayStore.getState().sessions[agent.id].turns).toHaveLength(1);
  expect(await state.rewind(agent.id, 1)).toBe("原话");
  expect(parseMemory(files.get(mPath)!).records).toEqual([]);
});
it("keeps the current transcript and notebook when archive fails and allows one clean retry", async () => {
  const { id } = agent;
  const state = useRoleplayStore.getState();
  const path = transcriptPath("/p", id);
  const recap = { title: "归航", body: "雾散时出港。", keys: ["潮时"] };
  files.set(rosterPath("/p"), JSON.stringify({ agents: [agent] }));
  await appendTurn(path, id, { index: 1, speaker: "author", speakerName: "", at: 0, text: "等潮来。" });
  await state.load("/p");
  await state.select(id);
  const rename = vi.spyOn(fileio, "renamePath").mockRejectedValueOnce(new Error("archive busy"));
  expect(await state.newSession(id, { mode: "continue", recap })).toBe(false);
  expect(files.get(path)).toContain("等潮来。");
  expect(files.has(memoryPath("/p", id))).toBe(false);
  expect(useRoleplayStore.getState().sessions[id].sceneNo).toBe(1);
  rename.mockRestore();
  expect(await state.newSession(id, { mode: "continue", recap })).toBe(true);
  expect(useRoleplayStore.getState().sessions[id].memory.map(record => record.title)).toEqual(["归航"]);
});

it("only publishes durable roster edits and retries create, update, area binding and removal without duplicates", async () => {
  const store = useRoleplayStore.getState();
  await store.load("/p");
  const draft = {kind: "character" as const, primaryDirPath: hero.dirPath, name: hero.name, modelId: null,
    boundPaths: [], instruction: "守灯", areaId: null};
  let rejectRoster = true;
  const rename = fileio.renamePath;
  vi.spyOn(fileio, "renamePath").mockImplementation((from, to) => {
    if (rejectRoster && to === rosterPath("/p")) return Promise.reject(new Error("roster is read-only"));
    return rename(from, to);
  });
  await expect(store.createAgent(draft)).rejects.toThrow("read-only");
  expect(useRoleplayStore.getState().order).toEqual([]);
  expect([...files.keys()].filter(path => path.endsWith("agent.md"))).toEqual([]);

  rejectRoster = false;
  const id = (await store.createAgent(draft))!;
  expect(useRoleplayStore.getState().order).toEqual([id]);
  const card = agentDir("/p", id) + "/agent.md";
  const before = "---\r\nkind: character\r\ncustom: true\r\n---\r\n守灯\r\n";
  files.set(card, before);
  const roster = files.get(rosterPath("/p"));
  rejectRoster = true;
  await expect(store.updateAgent(id, {...draft, name: "新名字", instruction: "离岗"})).rejects.toThrow("read-only");
  expect(files.get(card)).toBe(before);
  expect(files.get(rosterPath("/p"))).toBe(roster);
  expect(useRoleplayStore.getState().agents[id].name).toBe(hero.name);

  await expect(store.bindArea(id, "new")).rejects.toThrow("read-only");
  expect(useRoleplayStore.getState().agents[id].areaId).toBeNull();
  expect([...files.keys()].filter(path => path.endsWith("/meta.json"))).toEqual([]);
  rejectRoster = false;
  await store.bindArea(id, "new");
  const area = useRoleplayStore.getState().agents[id].areaId;
  expect(area).toBeTruthy();
  const areaMeta = "/p/.ai-writer/roleplay/areas/" + area + "/meta.json";
  expect(JSON.parse(files.get(areaMeta)!).boundTo).toBe(id);
  await store.updateAgent(id, {...draft, name: "新名字", instruction: "离岗"});
  expect(useRoleplayStore.getState().agents[id].name).toBe("新名字");
  expect(files.get(card)).toContain("离岗");

  rejectRoster = true;
  await expect(store.removeAgent(id)).rejects.toThrow("read-only");
  expect(useRoleplayStore.getState().order).toEqual([id]);
  expect(files.get(card)).toContain("离岗");
  expect(JSON.parse(files.get(areaMeta)!).boundTo).toBe(id);
  rejectRoster = false;
  await store.removeAgent(id);
  expect(useRoleplayStore.getState().order).toEqual([]);
  expect(files.has(card)).toBe(false);
  expect([...files.keys()].some(path => path.includes("/backups/") && path.endsWith("/agent.md"))).toBe(true);
  expect(JSON.parse(files.get(areaMeta)!)).toMatchObject({boundTo: null, formerName: "新名字"});
  expect(JSON.parse(files.get(rosterPath("/p"))!).agents).toEqual([]);
});

it("commits role fields and area ownership together for editor create and edit", async () => {
  const store = useRoleplayStore.getState();
  await store.load("/p");
  const draft = {kind: "character" as const, primaryDirPath: hero.dirPath, name: hero.name, modelId: null,
    boundPaths: [], instruction: "守灯"};
  const write = fileio.writeFile;
  let rejectOwner = true;
  vi.spyOn(fileio, "writeFile").mockImplementation((path, data) => {
    if (rejectOwner && path.endsWith("/meta.json") && JSON.parse(data).boundTo) {
      return Promise.reject(new Error("area is read-only"));
    }
    return write(path, data);
  });
  await expect(store.createAgent(draft, "new")).rejects.toThrow("area is read-only");
  expect(useRoleplayStore.getState().order).toEqual([]);
  expect([...files.keys()]).toEqual([]);

  rejectOwner = false;
  const id = (await store.createAgent(draft, "new"))!;
  const original = useRoleplayStore.getState().agents[id];
  const oldAreaMeta = "/p/.ai-writer/roleplay/areas/" + original.areaId + "/meta.json";
  const previousMeta = files.get(oldAreaMeta);
  const previousCard = files.get(agentDir("/p", id) + "/agent.md");
  const previousRoster = files.get(rosterPath("/p"));
  const next = {...draft, name: "新角色", modelId: "different-model", instruction: "离岗"};
  // Fail only the *new* owner write; undo must be free to restore the previous owner.
  vi.mocked(fileio.writeFile).mockImplementation((path, data) => {
    if (path.endsWith("/meta.json") && path !== oldAreaMeta && JSON.parse(data).boundTo) {
      return Promise.reject(new Error("area is read-only"));
    }
    return write(path, data);
  });
  await expect(store.updateAgent(id, next, "new")).rejects.toThrow("area is read-only");
  expect(useRoleplayStore.getState().agents[id]).toEqual(original);
  expect(files.get(rosterPath("/p"))).toBe(previousRoster);
  expect(files.get(agentDir("/p", id) + "/agent.md")).toBe(previousCard);
  expect(files.get(oldAreaMeta)).toBe(previousMeta);
  expect([...files.keys()].filter(path => path.endsWith("meta.json"))).toEqual([oldAreaMeta]);

  vi.mocked(fileio.writeFile).mockImplementation(write);
  await store.updateAgent(id, next, "new");
  const updated = useRoleplayStore.getState().agents[id];
  expect(updated).toMatchObject({ name: next.name, modelId: next.modelId });
  expect(updated.areaId).not.toBe(original.areaId);
  expect(JSON.parse(files.get(oldAreaMeta)!)).toMatchObject({ boundTo: null, formerName: draft.name });
  const newAreaMeta = "/p/.ai-writer/roleplay/areas/" + updated.areaId + "/meta.json";
  expect(JSON.parse(files.get(newAreaMeta)!)).toMatchObject({ boundTo: id, name: next.name + "的旧事" });
  expect(JSON.parse(files.get(rosterPath("/p"))!).agents).toEqual([updated]);
});

it.each(["reset", "load"] as const)(
  "does not re-entrantly pump queued jobs on the old project during %s",
  async (mode) => {
    const runningAgent: RoleplayAgent = { ...agent, id: "rp-running", name: "运行中" };
    const queuedAgent: RoleplayAgent = { ...agent, id: "rp-queued", name: "排队中" };
    files.set(rosterPath("/p"), JSON.stringify({ agents: [runningAgent, queuedAgent] }));
    files.set(rosterPath("/other"), JSON.stringify({ agents: [] }));

    vi.mocked(runStructuredTask).mockResolvedValue(JSON.stringify({ events: [] }));
    let releaseRunning!: () => void;
    const startedIds: string[] = [];
    vi.mocked(runAgent).mockImplementation(async ({ messages, onOutputText }) => {
      const sys = String(messages[0]?.content ?? "");
      if (sys.includes("排队中")) startedIds.push("rp-queued");
      else startedIds.push("rp-running");
      await new Promise<void>((resolve) => {
        releaseRunning = resolve;
      });
      onOutputText?.("done");
      return { rounds: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed" };
    });

    const store = useRoleplayStore.getState();
    await store.load("/p");
    await store.select(runningAgent.id);

    // Occupy 2 of the 3 global slots externally so rp-running fills slot 3 and rp-queued waits in queue.
    expect(tryAcquireRoleplaySlot("ext:1")).toBe(true);
    expect(tryAcquireRoleplaySlot("ext:2")).toBe(true);
    try {
      await store.send(runningAgent.id, "开始占用最后一个槽位。");
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(1));
      await store.send(queuedAgent.id, "应当在重置或切换时被清空，不能启动。");
      expect(useRoleplayStore.getState().queue.map((j) => j.agentId)).toEqual(["rp-queued"]);

      if (mode === "reset") {
        store.reset();
      } else {
        await store.load("/other");
      }

      expect(useRoleplayStore.getState().queue).toEqual([]);
      expect(useRoleplayStore.getState().running).toEqual([]);
      expect(startedIds).toEqual(["rp-running"]);
      expect(runAgent).toHaveBeenCalledTimes(1);
    } finally {
      releaseRunning?.();
      resetRoleplaySlotsForTest();
    }
  },
);
