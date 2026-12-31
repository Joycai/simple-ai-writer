import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ project: "/proj" }));
const makeMockDriver = vi.hoisted(() => (id: "agy" | "codex", displayName: string, loginCommand: string) => ({
  meta: {
    id,
    displayName,
    loginCommand,
    pathPlaceholderKey: `placeholder.${id}`,
    supportsSandboxToggle: true,
    supportsQuota: true,
    defaultModeId: id === "agy" ? "default" : "on-request",
    defaultModeChoices: id === "agy"
      ? [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }]
      : [{ value: "on-request", name: "On request" }, { value: "never", name: "Never" }],
    isElevatedMode: (m: string | null | undefined) => (id === "agy" ? m === "auto" || m === "accept-edits" : m === "never"),
    groupModels: (opts: unknown[]) => (opts.length ? [{ label: displayName, items: opts }] : []),
    pickRelevantQuotaGroup: () => null,
  },
  isReady: vi.fn(() => true),
  getExePath: vi.fn(() => `/bin/${id}`),
  setExePath: vi.fn(),
  isSandbox: vi.fn(() => true),
  setSandbox: vi.fn(),
  getDefaultMode: vi.fn((): string => (id === "agy" ? "default" : "on-request")),
  setDefaultMode: vi.fn(),
  detect: vi.fn(async () => [`/bin/${id}`]),
  test: vi.fn(async () => ({ name: displayName, version: "1.0" })),
  getCachedControls: vi.fn(() => null as unknown),
  warmSession: vi.fn(() => new Promise(() => {})),
  isGenerationCurrent: vi.fn((_gen: number) => false),
  setConfigOption: vi.fn(),
  runTurn: vi.fn((_opts: {
    onSessionBound: (sid: string, c: unknown) => void;
    onRunStart: (m: string) => void;
    onDelta: (d: unknown) => void;
    onPermission?: (req: unknown) => Promise<string | null>;
  }): Promise<unknown> => new Promise(() => {})),
  getCachedQuota: vi.fn(() => null),
  fetchQuota: vi.fn(),
  isAuthError: vi.fn(() => false),
  shutdown: vi.fn(async () => {}),
}));

const agyMock = vi.hoisted(() => makeMockDriver("agy", "Antigravity (agy)", "agy login"));
const codexMock = vi.hoisted(() => makeMockDriver("codex", "Codex", "codex login"));

vi.mock("../../lib/extagent/registry", () => ({
  listExternalAgents: () => [agyMock, codexMock],
  readyExternalAgents: () => [agyMock, codexMock].filter((d) => d.isReady()),
  isExternalAgentId: (v: unknown) => v === "agy" || v === "codex",
  getExternalAgent: (id: "agy" | "codex") => (id === "codex" ? codexMock : agyMock),
  shutdownAllExternalAgents: vi.fn(async () => {}),
}));

vi.mock("../../lib/agent/chatStash", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/agent/chatStash")>();
  return { ...actual, stashedFilePath: vi.fn(), writeStashedFile: vi.fn() };
});

vi.mock("../../lib/fs/fileio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/fs/fileio")>();
  return { ...actual, fileExists: vi.fn(async () => false) };
});

vi.mock("../projectStore", () => ({
  useProjectStore: { getState: () => ({ projectPath: env.project, projectSession: 1, refreshFileTree: async () => {} }) },
  loreOrganizer: () => ({}),
}));

vi.mock("../openDocument", () => ({
  getWritingFocus: () => ({ filePath: null, text: "", settled: true, pendingPath: null }),
}));

import { fileExists } from "../../lib/fs/fileio";
import { createSessionMeta } from "../../lib/agent/compact";
import { deserializeChatSession, serializeChatSession } from "../../lib/agent/chatSession";
import { chatFromSnapshot, emptyChat } from "../agent/chatJob";
import { buildExternalPrompt, executeExternalJob } from "../agent/externalJob";
import { useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";

describe("external agent chat wiring (agy + codex)", () => {
  beforeEach(() => {
    env.project = "/proj";
    for (const d of [agyMock, codexMock]) {
      d.isReady.mockReturnValue(true);
      d.getCachedControls.mockReset().mockReturnValue(null);
      d.warmSession.mockReset().mockImplementation(() => new Promise(() => {}));
      d.isGenerationCurrent.mockReset().mockReturnValue(false);
      d.setConfigOption.mockReset();
      d.isSandbox.mockReset().mockReturnValue(true);
      d.getDefaultMode.mockReset().mockReturnValue(d.meta.id === "agy" ? "default" : "on-request");
      d.runTurn.mockReset().mockImplementation(() => new Promise(() => {}));
    }
    useAiStore.setState({ models: [], providers: [], activeModelId: null });
    useAgentStore.setState({
      chats: { a: emptyChat("a") },
      chatOrder: ["a"],
      activeChatKey: "a",
      runningChats: [],
      compactingChats: [],
      chatQueue: [],
      chatAborts: {},
      externalPermissions: [],
      autoApprove: null,
    });
  });

  it("allows switching between built-in, agy, and codex on an empty chat, and locks after first turn", () => {
    useAgentStore.getState().setExternalAgent("agy", "a");
    expect(useAgentStore.getState().chats.a.externalAgent).toBe("agy");

    useAgentStore.getState().setExternalAgent("codex", "a");
    expect(useAgentStore.getState().chats.a.externalAgent).toBe("codex");

    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          turns: [{ id: "t1", role: "user", text: "hi", log: [], at: 1 }],
        },
      },
    }));
    useAgentStore.getState().setExternalAgent(null, "a");
    expect(useAgentStore.getState().chats.a.externalAgent).toBe("codex");
  });

  it("enqueues Codex external job even when no app LLM model is configured", async () => {
    useAgentStore.getState().setExternalAgent("codex", "a");
    await useAgentStore.getState().sendChatTo("a", "Refactor", undefined, []);
    const chat = useAgentStore.getState().chats.a;
    expect(chat.error).toBeNull();
    expect(chat.turns).toHaveLength(2);
    expect(chat.meta?.externalAgent).toEqual({ kind: "codex", sessionId: null });
    expect(useAgentStore.getState().runningChats).toContain("a");
  });

  it("builds prompt without system prompt or lore", () => {
    const text = buildExternalPrompt(
      "/proj",
      "Convert it",
      "line 1\nline 2",
      [{ kind: "text", file: { path: "/proj/a/b.md" } } as never],
      "/proj/doc.md",
    );
    expect(text).toContain("> line 1\n> line 2");
    expect(text).toContain("a/b.md");
    expect(text).toContain("(Currently open document: doc.md)");
    expect(text).toContain("Convert it");
  });

  it("roundtrips legacy agy acpSessionId and new codex sessionId metadata", () => {
    const agyMeta = createSessionMeta();
    agyMeta.externalAgent = {
      kind: "agy",
      acpSessionId: "legacy-sess-1",
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "low",
    };
    const agySnap = deserializeChatSession(
      serializeChatSession({
        turns: [{ id: "t1", role: "user", text: "hi", log: [], at: 1 }],
        history: [],
        meta: agyMeta,
        usage: null,
        taskId: null,
      }),
    );
    expect(agySnap!.meta.externalAgent).toEqual({
      kind: "agy",
      sessionId: "legacy-sess-1",
      acpSessionId: "legacy-sess-1",
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "low",
    });
    expect(chatFromSnapshot(agySnap!, 1, "agy", null).externalAgent).toBe("agy");

    const codexMeta = createSessionMeta();
    codexMeta.externalAgent = {
      kind: "codex",
      sessionId: "thread-99",
      modelId: "gpt-5.4-codex",
      thoughtLevel: "high",
    };
    const codexSnap = deserializeChatSession(
      serializeChatSession({
        turns: [{ id: "t1", role: "user", text: "hi", log: [], at: 1 }],
        history: [],
        meta: codexMeta,
        usage: null,
        taskId: null,
      }),
    );
    expect(codexSnap!.meta.externalAgent).toEqual({
      kind: "codex",
      sessionId: "thread-99",
      modelId: "gpt-5.4-codex",
      thoughtLevel: "high",
    });
    expect(chatFromSnapshot(codexSnap!, 2, "codex", null).externalAgent).toBe("codex");
  });

  it("rolls back optimistic config changes on driver error and keeps mode memory-only", async () => {
    const controls = {
      models: [{ value: "gpt-5.4-codex", name: "Codex" }, { value: "gpt-5.4", name: "GPT-5.4" }],
      currentModel: "gpt-5.4-codex",
      thoughtLevels: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
      currentThoughtLevel: "low",
      modes: [{ value: "on-request", name: "On request" }, { value: "never", name: "Never" }],
      currentMode: "on-request",
      effortKeyLabel: "effort",
    };
    const meta = createSessionMeta();
    meta.externalAgent = { kind: "codex", sessionId: "th-1", modelId: "gpt-5.4-codex" };
    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: "codex",
          meta,
          externalConfig: controls,
          externalModelId: "gpt-5.4-codex",
          externalModeId: "on-request",
        },
      },
    }));

    codexMock.setConfigOption.mockRejectedValueOnce(new Error("boom"));
    await useAgentStore.getState().setExternalConfig("model", "gpt-5.4", "a");
    expect(useAgentStore.getState().chats.a.externalModelId).toBe("gpt-5.4-codex");

    codexMock.setConfigOption.mockResolvedValueOnce({ ...controls, currentMode: "never" });
    await useAgentStore.getState().setExternalConfig("mode", "never", "a");
    expect(useAgentStore.getState().chats.a.externalModeId).toBe("never");
    expect(useAgentStore.getState().chats.a.meta?.externalAgent).toEqual({
      kind: "codex",
      sessionId: "th-1",
      modelId: "gpt-5.4-codex",
    });
  });

  it("streams text deltas and binds session via driver.runTurn", async () => {
    codexMock.runTurn.mockImplementationOnce(async (opts: {
      onSessionBound: (sid: string, c: unknown) => void;
      onRunStart: (m: string) => void;
      onDelta: (d: unknown) => void;
    }) => {
      opts.onSessionBound("thread-abc", null);
      opts.onRunStart("GPT-5.4 Codex");
      opts.onDelta({ kind: "text", text: "Hello " });
      opts.onDelta({ kind: "text", text: "Codex" });
      opts.onDelta({ kind: "usage", used: 1000, size: 200000 });
      return { sessionId: "thread-abc", controls: null };
    });

    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: "codex",
          meta: { ...createSessionMeta(), externalAgent: { kind: "codex", sessionId: null } },
          turns: [
            { id: "u1", role: "user", text: "hi", log: [], at: 1 },
            { id: "a1", role: "assistant", text: "", log: [], at: 2 },
          ],
        },
      },
    }));

    await executeExternalJob(
      {
        kind: "external",
        agentId: "codex",
        key: "a",
        projectPath: "/proj", projectSession: 1,
        message: "hi",
        rawMessage: "hi",
        refs: [],
        userTurnId: "u1",
        assistantTurnId: "a1",
      },
      (fn) => useAgentStore.setState(fn as never),
      () => useAgentStore.getState(),
      new AbortController(),
      () => true,
      {
        chatSurface: () => "chat",
        noteCardFor: () => {},
        patchChat: (setFn, k, patch) =>
          setFn((s) => {
            const c = s.chats[k];
            const next = typeof patch === "function" ? patch(c) : patch;
            return { chats: { ...s.chats, [k]: { ...c, ...next } } };
          }),
        refreshFileTree: async () => {},
      },
    );

    const chat = useAgentStore.getState().chats.a;
    expect(chat.meta?.externalAgent?.sessionId).toBe("thread-abc");
    expect(chat.externalUsage).toEqual({ used: 1000, size: 200000 });
    expect(chat.turns.find((t) => t.id === "a1")?.text).toBe("Hello Codex");
  });

  it("ignores tool-update image locations without file-image and attaches explicit file-image deltas", async () => {
    vi.mocked(fileExists).mockResolvedValue(true);
    codexMock.runTurn.mockImplementationOnce(async (opts: {
      onSessionBound: (sid: string, c: unknown) => void;
      onRunStart: (m: string) => void;
      onDelta: (d: unknown) => void;
    }) => {
      opts.onDelta({
        kind: "tool-update",
        callId: "c1",
        status: "completed",
        locations: ["/proj/read-only.png"],
      });
      opts.onDelta({
        kind: "file-image",
        path: "/proj/generated.png",
      });
      return { sessionId: "thread-img", controls: null };
    });

    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: "codex",
          meta: { ...createSessionMeta(), externalAgent: { kind: "codex", sessionId: null } },
          turns: [
            { id: "u1", role: "user", text: "draw", log: [], at: 1 },
            { id: "a1", role: "assistant", text: "", log: [], at: 2 },
          ],
        },
      },
    }));

    await executeExternalJob(
      {
        kind: "external",
        agentId: "codex",
        key: "a",
        projectPath: "/proj", projectSession: 1,
        message: "draw",
        rawMessage: "draw",
        refs: [],
        userTurnId: "u1",
        assistantTurnId: "a1",
      },
      (fn) => useAgentStore.setState(fn as never),
      () => useAgentStore.getState(),
      new AbortController(),
      () => true,
      {
        chatSurface: () => "chat",
        noteCardFor: () => {},
        patchChat: (setFn, k, patch) =>
          setFn((s) => {
            const c = s.chats[k];
            const next = typeof patch === "function" ? patch(c) : patch;
            return { chats: { ...s.chats, [k]: { ...c, ...next } } };
          }),
        refreshFileTree: async () => {},
      },
    );

    const images = useAgentStore.getState().chats.a.turns.find((t) => t.id === "a1")?.images ?? [];
    expect(images).toEqual(["/proj/generated.png"]);
    vi.mocked(fileExists).mockResolvedValue(false);
  });

  it("ignores stale setExternalConfig resolution or error after switching agents", async () => {
    const agyControls = {
      models: [{ value: "gemini-4", name: "Gemini 4" }],
      currentModel: "gemini-4",
      thoughtLevels: [],
      currentThoughtLevel: null,
      modes: [],
      currentMode: "default",
    };
    const codexControls = {
      models: [{ value: "gpt-5.4-codex", name: "Codex" }],
      currentModel: "gpt-5.4-codex",
      thoughtLevels: [],
      currentThoughtLevel: null,
      modes: [],
      currentMode: "on-request",
    };
    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: "codex",
          externalConfig: codexControls,
          externalModelId: "gpt-5.4-codex",
          externalModeId: "on-request",
        },
      },
    }));

    let resolveStale!: (v: unknown) => void;
    codexMock.setConfigOption.mockImplementationOnce(
      () => new Promise((res) => { resolveStale = res; }),
    );
    const pending = useAgentStore.getState().setExternalConfig("model", "gpt-5.4", "a");
    await vi.waitFor(() => expect(codexMock.setConfigOption).toHaveBeenCalledTimes(1));

    // Switch to agy before codex resolves.
    agyMock.getCachedControls.mockReturnValue(agyControls);
    useAgentStore.getState().setExternalAgent("agy", "a");

    resolveStale({ ...codexControls, currentModel: "gpt-5.4" });
    await pending;

    expect(useAgentStore.getState().chats.a.externalAgent).toBe("agy");
    expect(useAgentStore.getState().chats.a.externalConfig).toEqual(agyControls);
    expect(useAgentStore.getState().chats.a.externalModelId).toBeNull();

    // Also verify stale rejection after switching back does not rollback new agent.
    let rejectStale!: (e: unknown) => void;
    agyMock.setConfigOption.mockImplementationOnce(
      () => new Promise((_, rej) => { rejectStale = rej; }),
    );
    const pendingErr = useAgentStore.getState().setExternalConfig("model", "gemini-4-pro", "a");
    await vi.waitFor(() => expect(agyMock.setConfigOption).toHaveBeenCalledTimes(1));

    codexMock.getCachedControls.mockReturnValue(codexControls);
    useAgentStore.getState().setExternalAgent("codex", "a");

    rejectStale(new Error("stale failure"));
    await pendingErr;

    expect(useAgentStore.getState().chats.a.externalAgent).toBe("codex");
    expect(useAgentStore.getState().chats.a.externalConfig).toEqual(codexControls);
    expect(useAgentStore.getState().chats.a.externalModelId).toBeNull();
  });

  it("allowAllExternalPermissions drains matching chat queue, leaves other chats untouched, and sets autoApprove", () => {
    const resolveA1 = vi.fn();
    const resolveA2 = vi.fn();
    const resolveANoAllow = vi.fn();
    const resolveB = vi.fn();

    useAgentStore.setState({
      externalPermissions: [
        {
          id: "p-a1",
          chatKey: "a",
          toolTitle: "cmd 1",
          kind: "execute",
          locations: [],
          options: [
            { optionId: "once", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
          resolve: resolveA1,
          at: 1,
        },
        {
          id: "p-a2",
          chatKey: "a",
          toolTitle: "cmd 2",
          kind: "execute",
          locations: [],
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Allow always", kind: "allow_always" },
          ],
          resolve: resolveA2,
          at: 2,
        },
        {
          id: "p-a-no-allow",
          chatKey: "a",
          toolTitle: "cmd 3",
          kind: "execute",
          locations: [],
          options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
          resolve: resolveANoAllow,
          at: 3,
        },
        {
          id: "p-b1",
          chatKey: "b",
          toolTitle: "cmd b",
          kind: "execute",
          locations: [],
          options: [{ optionId: "once", name: "Allow", kind: "allow_once" }],
          resolve: resolveB,
          at: 4,
        },
      ],
    });

    useAgentStore.getState().allowAllExternalPermissions("a");

    expect(resolveA1).toHaveBeenCalledWith("once");
    expect(resolveA2).toHaveBeenCalledWith("always");
    expect(resolveANoAllow).not.toHaveBeenCalled();
    expect(resolveB).not.toHaveBeenCalled();
    expect(useAgentStore.getState().externalPermissions.map((p) => p.id)).toEqual([
      "p-a-no-allow",
      "p-b1",
    ]);
    expect(useAgentStore.getState().autoApprove).toMatchObject({
      key: "chat:a",
      externalPermissions: true,
    });
  });

  it("auto-approves subsequent permissions in executeExternalJob while granted, and asks again after revoke", async () => {
    const results: Array<string | null> = [];
    agyMock.runTurn.mockImplementationOnce(async (opts: {
      onSessionBound: (sid: string, c: unknown) => void;
      onRunStart: (m: string) => void;
      onDelta: (d: unknown) => void;
      onPermission?: (req: unknown) => Promise<string | null>;
    }) => {
      const r1 = await opts.onPermission?.({
        toolTitle: "python3 a.py",
        kind: "execute",
        locations: [],
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      results.push(r1 ?? null);

      const r2 = await opts.onPermission?.({
        toolTitle: "no allow option",
        kind: "execute",
        locations: [],
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
      });
      results.push(r2 ?? null);
      return { sessionId: "s-auto", controls: null };
    });

    useAgentStore.setState((s) => ({
      autoApprove: {
        key: "chat:a",
        proposals: false,
        plans: false,
        appendPaths: [],
        illustrateLeft: 0,
        commandLeft: 0,
        externalPermissions: true,
      },
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: "agy",
          meta: { ...createSessionMeta(), externalAgent: { kind: "agy", sessionId: null } },
          turns: [
            { id: "u1", role: "user", text: "go", log: [], at: 1 },
            { id: "a1", role: "assistant", text: "", log: [], at: 2 },
          ],
        },
      },
    }));

    const jobPromise = executeExternalJob(
      {
        kind: "external",
        agentId: "agy",
        key: "a",
        projectPath: "/proj", projectSession: 1,
        message: "go",
        rawMessage: "go",
        refs: [],
        userTurnId: "u1",
        assistantTurnId: "a1",
      },
      (fn) => useAgentStore.setState(fn as never),
      () => useAgentStore.getState(),
      new AbortController(),
      () => true,
      {
        chatSurface: () => "chat",
        noteCardFor: () => {},
        patchChat: (setFn, k, patch) =>
          setFn((s) => {
            const c = s.chats[k];
            const next = typeof patch === "function" ? patch(c) : patch;
            return { chats: { ...s.chats, [k]: { ...c, ...next } } };
          }),
        refreshFileTree: async () => {},
      },
    );

    await vi.waitFor(() => expect(useAgentStore.getState().externalPermissions).toHaveLength(1));
    const pendingId = useAgentStore.getState().externalPermissions[0].id;
    useAgentStore.getState().answerExternalPermission(pendingId, "deny");
    await jobPromise;

    expect(results).toEqual(["allow", "deny"]);

    // After revoking, a normal permission request must queue again.
    useAgentStore.getState().clearAutoApprove();
    agyMock.runTurn.mockImplementationOnce(async (opts: {
      onPermission?: (req: unknown) => Promise<string | null>;
    }) => {
      await opts.onPermission?.({
        toolTitle: "python3 b.py",
        kind: "execute",
        locations: [],
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      return { sessionId: "s-auto", controls: null };
    });

    const job2 = executeExternalJob(
      {
        kind: "external",
        agentId: "agy",
        key: "a",
        projectPath: "/proj", projectSession: 1,
        message: "go2",
        rawMessage: "go2",
        refs: [],
        userTurnId: "u1",
        assistantTurnId: "a1",
      },
      (fn) => useAgentStore.setState(fn as never),
      () => useAgentStore.getState(),
      new AbortController(),
      () => true,
      {
        chatSurface: () => "chat",
        noteCardFor: () => {},
        patchChat: (setFn, k, patch) =>
          setFn((s) => {
            const c = s.chats[k];
            const next = typeof patch === "function" ? patch(c) : patch;
            return { chats: { ...s.chats, [k]: { ...c, ...next } } };
          }),
        refreshFileTree: async () => {},
      },
    );

    await vi.waitFor(() => expect(useAgentStore.getState().externalPermissions).toHaveLength(1));
    useAgentStore.getState().answerExternalPermission(
      useAgentStore.getState().externalPermissions[0].id,
      "allow",
    );
    await job2;
  });

  it("syncExternalAgentDefaults updates unpinned chats and invalidates warm sessions", () => {
    const baseControls = {
      models: [{ value: "gemini-4", name: "Gemini 4" }],
      currentModel: "gemini-4",
      thoughtLevels: [],
      currentThoughtLevel: null,
      modes: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
      currentMode: "default",
    };
    agyMock.getDefaultMode.mockReturnValue("auto");

    useAgentStore.setState({
      chats: {
        unpinned: {
          ...emptyChat("unpinned"),
          externalAgent: "agy",
          externalConfig: baseControls,
          externalModeId: null,
          externalWarmSessionId: "warm-1",
          externalWarmGeneration: 3,
        },
        pinned: {
          ...emptyChat("pinned"),
          externalAgent: "agy",
          externalConfig: { ...baseControls, currentMode: "plan" },
          externalModeId: "plan",
          externalWarmSessionId: "warm-2",
          externalWarmGeneration: 3,
        },
        other: {
          ...emptyChat("other"),
          externalAgent: "codex",
          externalConfig: { ...baseControls, currentMode: "on-request" },
          externalModeId: null,
          externalWarmSessionId: "warm-3",
          externalWarmGeneration: 7,
        },
      },
    });

    useAgentStore.getState().syncExternalAgentDefaults("agy");

    const chats = useAgentStore.getState().chats;
    expect(chats.unpinned.externalWarmSessionId).toBeNull();
    expect(chats.unpinned.externalWarmGeneration).toBeNull();
    expect(chats.unpinned.externalConfig?.currentMode).toBe("auto");

    expect(chats.pinned.externalWarmSessionId).toBeNull();
    expect(chats.pinned.externalWarmGeneration).toBeNull();
    expect(chats.pinned.externalConfig?.currentMode).toBe("plan");
    expect(chats.pinned.externalModeId).toBe("plan");

    expect(chats.other.externalWarmSessionId).toBe("warm-3");
    expect(chats.other.externalWarmGeneration).toBe(7);
    expect(chats.other.externalConfig?.currentMode).toBe("on-request");

    // Turning sandbox off clamps elevated per-chat mode back to the safe default.
    agyMock.isSandbox.mockReturnValue(false);
    agyMock.getDefaultMode.mockReturnValue("default");
    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        elevated: {
          ...emptyChat("elevated"),
          externalAgent: "agy",
          externalConfig: { ...baseControls, currentMode: "auto" },
          externalModeId: "auto",
        },
      },
    }));
    useAgentStore.getState().syncExternalAgentDefaults("agy");
    const afterSandboxOff = useAgentStore.getState().chats;
    expect(afterSandboxOff.elevated.externalModeId).toBeNull();
    expect(afterSandboxOff.elevated.externalConfig?.currentMode).toBe("default");
    expect(afterSandboxOff.pinned.externalModeId).toBe("plan");
  });
});
