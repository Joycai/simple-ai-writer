import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nearestFolderNote } from "../../lib/fs/folderNote";
import { loadApiKey } from "../../lib/keyStore";
import { MAX_CONCURRENT_RUNS } from "../../lib/agent/scheduler";
import { runAgent } from "../../lib/agent/runtime";
import { pump } from "../agent/chatJob";
import type { ModelChatJob } from "../agent/types";
import { emptyChat, useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";
import { useProjectStore } from "../projectStore";

vi.mock("../../lib/fs/folderNote", async (original) => ({
  ...await original<typeof import("../../lib/fs/folderNote")>(),
  nearestFolderNote: vi.fn(),
}));
vi.mock("../../lib/keyStore", () => ({ loadApiKey: vi.fn() }));
vi.mock("../appStore", () => ({ useAppStore: { getState: () => ({}) } }));
vi.mock("../../lib/agent/runtime", async (original) => ({
  ...await original<typeof import("../../lib/agent/runtime")>(),
  runAgent: vi.fn(),
}));
vi.mock("../../lib/agent/sessionDb", async (original) => ({
  ...await original<typeof import("../../lib/agent/sessionDb")>(),
  listChatSessions: async () => [],
}));
vi.mock("../../lib/context/workspaceInstructions", async (original) => ({
  ...await original<typeof import("../../lib/context/workspaceInstructions")>(),
  loadWorkspaceInstructions: vi.fn(async () => ""),
}));
vi.mock("../outputRecoveryStore", async (original) => ({
  ...await original<typeof import("../outputRecoveryStore")>(),
  trackOutput: () => ({ update() {}, setModel() {}, finish: async () => {} }),
}));

const original = useAgentStore.getState();
const originalProject = useProjectStore.getState();
const state = useAgentStore.getState;
let keyLoad: ReturnType<typeof deferred<string>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function queue(key: string, message = key) {
  const job: ModelChatJob = {
    key, projectPath: "/old", projectSession: useProjectStore.getState().projectSession, message, wireMessage: message, matchText: message, composed: message,
    focus: { filePath: "/old/doc.md", text: "", settled: true, pendingPath: null },
    model: { id: "model", name: "Test", modelId: "test" } as ModelChatJob["model"],
    provider: { id: "provider", baseUrl: "https://model.example/v1", apiStandard: "openai_compat" } as ModelChatJob["provider"],
    effectiveSubs: useAiStore.getState().subAgents,
    quoted: undefined, refs: [], opts: undefined, imagePaths: [],
    userTurnId: `user-${message}`, assistantTurnId: `assistant-${message}`,
  };
  useAgentStore.setState((s) => ({ chatQueue: [...s.chatQueue, job] }));
  pump(useAgentStore.setState, state);
}

beforeEach(() => {
  vi.resetAllMocks();
  keyLoad = deferred<string>();
  vi.mocked(loadApiKey).mockReturnValue(keyLoad.promise);
  useProjectStore.setState({ projectPath: "/old" });
  useAgentStore.setState({
    chats: { a: emptyChat("a"), b: emptyChat("b") }, activeChatKey: "a", chatOrder: ["a", "b"],
    persistChat: vi.fn(async () => {}),
  });
});

afterEach(async () => {
  for (const key of Object.keys(state().chatAborts)) state().stopChat(key);
  keyLoad.resolve("key");
  await vi.dynamicImportSettled();
  useAgentStore.setState(original, true);
  useProjectStore.setState(originalProject, true);
});

describe("chat startup", () => {
  it("does not restart a stopped job when its folder lookup returns", async () => {
    const folder = deferred<null>();
    vi.mocked(nearestFolderNote).mockReturnValueOnce(folder.promise);
    queue("a");
    await vi.waitFor(() => expect(nearestFolderNote).toHaveBeenCalledTimes(1));
    const controller = state().chatAborts.a;
    state().stopChat("a");
    folder.resolve(null);
    await vi.dynamicImportSettled();
    expect(loadApiKey).not.toHaveBeenCalled();
    expect(controller?.signal.aborted).toBe(true);
    expect(state().chatAborts.a).toBeUndefined();
    expect(state().persistChat).not.toHaveBeenCalled();
  });

  it("keeps the replacement run when the stopped startup returns late", async () => {
    const stale = deferred<null>();
    const replacement = deferred<null>();
    vi.mocked(nearestFolderNote).mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise);
    queue("a", "first");
    await vi.waitFor(() => expect(nearestFolderNote).toHaveBeenCalledTimes(1));
    state().stopChat("a");
    queue("a", "second");
    await vi.waitFor(() => expect(nearestFolderNote).toHaveBeenCalledTimes(2));
    const owner = state().chatAborts.a;
    const answer = state().requestQuestion({ question: "Continue?", options: [] }, owner, "chat:a");
    stale.resolve(null);
    await vi.dynamicImportSettled();
    expect(loadApiKey).not.toHaveBeenCalled();
    expect(owner).toBeInstanceOf(AbortController);
    expect(state().chatAborts.a).toBe(owner);
    expect(state().runningChats).toEqual(["a"]);
    expect(state().pendingQuestions).toMatchObject([{ runId: owner, question: "Continue?" }]);
    expect(state().persistChat).not.toHaveBeenCalled();
    state().stopChat("a");
    await answer;
    replacement.resolve(null);
    await vi.dynamicImportSettled();
  });

  it("does not restart a pending job after returning to the same project", async () => {
    const folder = deferred<null>();
    vi.mocked(nearestFolderNote).mockReturnValueOnce(folder.promise);
    queue("a");
    await vi.waitFor(() => expect(nearestFolderNote).toHaveBeenCalledTimes(1));
    useProjectStore.setState(s => ({ projectPath: "/new", projectSession: s.projectSession + 1 }));
    useProjectStore.setState(s => ({ projectPath: "/old", projectSession: s.projectSession + 1 }));
    folder.resolve(null);
    await vi.waitFor(() => expect(state().chatAborts.a).toBeUndefined());
    expect(loadApiKey).not.toHaveBeenCalled();
    expect(state().persistChat).not.toHaveBeenCalled();
  });

  it("discards startup after project reset", async () => {
    const folder = deferred<null>();
    vi.mocked(nearestFolderNote).mockReturnValueOnce(folder.promise);
    queue("a");
    await vi.waitFor(() => expect(nearestFolderNote).toHaveBeenCalledTimes(1));
    useProjectStore.setState({ projectPath: "/new" });
    await state().resetChatForProject("/new");
    const chats = state().chats;
    folder.resolve(null);
    await vi.dynamicImportSettled();
    expect(loadApiKey).not.toHaveBeenCalled();
    expect(state().chats).toBe(chats);
    expect(state().chatAborts).toEqual({});
    expect(state().persistChat).not.toHaveBeenCalled();
  });

  it("releases the slot and starts the next chat when initialization throws", async () => {
    const folder = deferred<null>();
    vi.mocked(nearestFolderNote).mockReturnValueOnce(folder.promise).mockResolvedValueOnce(null);
    const otherRunning = Array.from({ length: MAX_CONCURRENT_RUNS - 1 }, (_, i) => `other-${i}`);
    useAgentStore.setState({ runningChats: otherRunning });
    queue("a");
    queue("b");
    await vi.waitFor(() => expect(nearestFolderNote).toHaveBeenCalledTimes(1));
    folder.reject(new Error("folder lookup failed"));
    await vi.dynamicImportSettled();
    expect(state().runningChats).toEqual([...otherRunning, "b"]);
    expect(state().chatAborts.a).toBeUndefined();
    expect(state().chats.a.error).toContain("folder lookup failed");
    state().stopChat("b");
  });

  it("flushes text on stop, then ignores old output and a late approval request", async () => {
    const chat = {
      ...emptyChat("a"),
      history: [{ role: "system" as const, content: "System" }],
      turns: [{ id: "assistant-first", role: "assistant" as const, text: "", at: 0, log: [] }],
    };
    useAgentStore.setState({ chats: { a: chat } });
    vi.mocked(nearestFolderNote).mockResolvedValueOnce(null);
    vi.mocked(loadApiKey).mockResolvedValueOnce("key");
    const runtime = deferred<Awaited<ReturnType<typeof runAgent>>>();
    vi.mocked(runAgent).mockReturnValueOnce(runtime.promise);
    queue("a", "first");
    await vi.waitFor(() => expect(runAgent, state().chats.a.error ?? undefined).toHaveBeenCalledTimes(1));
    const run = vi.mocked(runAgent).mock.calls[0][0];
    run.onOutputText?.("partial");
    state().stopChat("a");
    expect(state().chats.a.turns[0].text).toBe("partial");
    expect(state().persistChat).toHaveBeenCalledExactlyOnceWith("a", "/old");
    run.onOutputText?.("late");
    run.messages.push({ role: "assistant", content: "late history" });
    expect(() => run.toolContext.askAuthor?.({ question: "Late?", options: [] })).toThrow();
    runtime.reject(new DOMException("Aborted", "AbortError"));
    await vi.dynamicImportSettled();
    expect(state().chats.a.turns[0].text).toBe("partial");
    expect(state().chats.a.history).not.toContainEqual({ role: "assistant", content: "late history" });
    expect(state().pendingQuestions).toEqual([]);
    expect(state().persistChat).toHaveBeenCalledTimes(1);
  });
});
