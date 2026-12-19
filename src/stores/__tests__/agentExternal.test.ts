import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ project: "/proj" }));
const setAcpSessionConfigOption = vi.hoisted(() => vi.fn());
const getCachedAcpConfigOptions = vi.hoisted(() => vi.fn(() => null as unknown));
const ensureAcp = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
const warmAcpSession = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
const isAcpGenerationCurrent = vi.hoisted(() => vi.fn((_gen: number) => false));
const registerSessionListeners = vi.hoisted(() =>
  vi.fn((_sid: string, _onUpdate: (u: Record<string, unknown>) => void) => () => {}),
);
const imageForModel = vi.hoisted(() => vi.fn());
const stashedFilePath = vi.hoisted(() => vi.fn());
const writeStashedFile = vi.hoisted(() => vi.fn());
const fileExists = vi.hoisted(() => vi.fn(async (_p: string) => false));

vi.mock("../../lib/acp/flag", () => ({
  acpReady: () => true,
  isAcpEnabled: () => true,
  getAgyPath: () => "/bin/agy",
  isAcpSandbox: () => true,
}));

vi.mock("../../lib/acp/client", () => ({
  ensureAcp,
  warmAcpSession,
  isAcpGenerationCurrent,
  registerSessionListeners,
  shutdownAcp: vi.fn(async () => {}),
  getCachedAcpConfigOptions,
  setCachedAcpConfigOptions: vi.fn(),
  setAcpSessionConfigOption,
}));

vi.mock("../../lib/image/normalize", () => ({
  imageForModel,
}));

vi.mock("../../lib/agent/chatStash", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/agent/chatStash")>();
  return {
    ...actual,
    stashedFilePath,
    writeStashedFile,
  };
});

vi.mock("../../lib/fs/fileio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/fs/fileio")>();
  return {
    ...actual,
    fileExists,
  };
});

vi.mock("../projectStore", () => ({
  useProjectStore: { getState: () => ({ projectPath: env.project, refreshFileTree: async () => {} }) },
  loreOrganizer: () => ({}),
}));

vi.mock("../openDocument", () => ({
  getWritingFocus: () => ({ filePath: null, text: "", settled: true, pendingPath: null }),
}));

import { createSessionMeta } from "../../lib/agent/compact";
import { deserializeChatSession, serializeChatSession } from "../../lib/agent/chatSession";
import { buildExternalPrompt, buildExternalPromptBlocks, executeExternalJob } from "../agent/externalJob";
import { chatFromSnapshot, emptyChat } from "../agent/chatJob";
import { useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";

describe("external agy agent chat wiring", () => {
  beforeEach(() => {
    env.project = "/proj";
    setAcpSessionConfigOption.mockReset();
    getCachedAcpConfigOptions.mockReset();
    getCachedAcpConfigOptions.mockReturnValue(null);
    ensureAcp.mockReset();
    ensureAcp.mockImplementation(() => new Promise(() => {}));
    warmAcpSession.mockReset();
    warmAcpSession.mockImplementation(() => new Promise(() => {}));
    isAcpGenerationCurrent.mockReset();
    isAcpGenerationCurrent.mockReturnValue(false);
    registerSessionListeners.mockReset();
    registerSessionListeners.mockImplementation(() => () => {});
    imageForModel.mockReset();
    stashedFilePath.mockReset();
    writeStashedFile.mockReset();
    fileExists.mockReset();
    fileExists.mockResolvedValue(false);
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
    });
  });

  it("rejects toggling externalAgent once a chat has turns", () => {
    useAgentStore.getState().setExternalAgent(true, "a");
    expect(useAgentStore.getState().chats.a.externalAgent).toBe(true);

    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          turns: [{ id: "t1", role: "user", text: "hi", log: [], at: 1 }],
        },
      },
    }));
    useAgentStore.getState().setExternalAgent(false, "a");
    expect(useAgentStore.getState().chats.a.externalAgent).toBe(true);
  });

  it("enqueues external job even when no app LLM model is configured", async () => {
    useAgentStore.getState().setExternalAgent(true, "a");
    await useAgentStore.getState().sendChatTo("a", "Build script", "quoted line", [
      { kind: "text", file: { name: "data.csv", path: "/proj/sub/data.csv", relativePath: "sub/data.csv", isDir: false } } as never,
    ]);
    const chat = useAgentStore.getState().chats.a;
    expect(chat.error).toBeNull();
    expect(chat.turns).toHaveLength(2);
    expect(chat.history).toEqual([]);
    expect(chat.meta?.externalAgent).toEqual({ kind: "agy", acpSessionId: null });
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

  it("roundtrips externalAgent metadata including modelId and thoughtLevel", () => {
    const meta = createSessionMeta();
    meta.externalAgent = {
      kind: "agy",
      acpSessionId: "sess-123",
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "low",
    };
    const raw = serializeChatSession({
      turns: [{ id: "t1", role: "user", text: "hi", log: [], at: 1 }],
      history: [],
      meta,
      usage: null,
      taskId: null,
    });
    const snap = deserializeChatSession(raw);
    expect(snap).not.toBeNull();
    expect(snap!.meta.externalAgent).toEqual({
      kind: "agy",
      acpSessionId: "sess-123",
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "low",
    });
    const restored = chatFromSnapshot(snap!, 1, "agy", null);
    expect(restored.externalAgent).toBe(true);
    expect(restored.externalModelId).toBe("gemini-4-hydrogen");
    expect(restored.externalThoughtLevel).toBe("low");
  });

  it("updates external config optimistically, ignores while running, and rolls back on RPC error", async () => {
    const initialConfig = [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "gemini-4-carbon", name: "Gemini Carbon" },
        ],
      },
    ];
    getCachedAcpConfigOptions.mockReturnValue(initialConfig);
    useAgentStore.getState().setExternalAgent(true, "a");
    expect(useAgentStore.getState().chats.a.externalConfig).toEqual(initialConfig);

    // Empty chat (no acpSessionId yet) stores preference without calling RPC.
    await useAgentStore.getState().setExternalConfig("model", "gemini-4-carbon", "a");
    expect(useAgentStore.getState().chats.a.externalModelId).toBe("gemini-4-carbon");
    expect(setAcpSessionConfigOption).not.toHaveBeenCalled();

    // Live session: refused while running.
    const meta = createSessionMeta();
    meta.externalAgent = { kind: "agy", acpSessionId: "sess-1", modelId: "gemini-4-neon" };
    useAgentStore.setState((s) => ({
      runningChats: ["a"],
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          meta,
          externalConfig: initialConfig,
          externalModelId: "gemini-4-neon",
        },
      },
    }));
    await useAgentStore.getState().setExternalConfig("model", "gemini-4-carbon", "a");
    expect(useAgentStore.getState().chats.a.externalModelId).toBe("gemini-4-neon");
    expect(setAcpSessionConfigOption).not.toHaveBeenCalled();

    // Live session: rolls back when RPC fails.
    setAcpSessionConfigOption.mockRejectedValueOnce(new Error("rpc failed"));
    useAgentStore.setState({ runningChats: [] });
    await useAgentStore.getState().setExternalConfig("model", "gemini-4-carbon", "a");
    expect(setAcpSessionConfigOption).toHaveBeenCalledWith("/proj", "sess-1", "model", "gemini-4-carbon");
    expect(useAgentStore.getState().chats.a.externalModelId).toBe("gemini-4-neon");
    expect(useAgentStore.getState().chats.a.externalConfig?.[0].currentValue).toBe("gemini-4-neon");
  });

  it("keeps execution mode memory-only, ignores while running, and rolls back on RPC error", async () => {
    const config = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
          { value: "auto", name: "Auto" },
        ],
      },
    ];
    const meta = createSessionMeta();
    meta.externalAgent = { kind: "agy", acpSessionId: "sess-2", modelId: "gemini-4-neon" };
    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: true,
          meta,
          externalConfig: config,
          externalModeId: "default",
        },
      },
    }));

    // Ignored while running.
    useAgentStore.setState({ runningChats: ["a"] });
    await useAgentStore.getState().setExternalConfig("mode", "auto", "a");
    expect(useAgentStore.getState().chats.a.externalModeId).toBe("default");
    expect(setAcpSessionConfigOption).not.toHaveBeenCalled();

    // Success updates memory state without touching meta.externalAgent.
    useAgentStore.setState({ runningChats: [] });
    setAcpSessionConfigOption.mockResolvedValueOnce([
      { ...config[0], currentValue: "plan" },
    ]);
    await useAgentStore.getState().setExternalConfig("mode", "plan", "a");
    expect(setAcpSessionConfigOption).toHaveBeenCalledWith("/proj", "sess-2", "mode", "plan");
    expect(useAgentStore.getState().chats.a.externalModeId).toBe("plan");
    expect(useAgentStore.getState().chats.a.meta?.externalAgent).toEqual({
      kind: "agy",
      acpSessionId: "sess-2",
      modelId: "gemini-4-neon",
    });

    // Failure rolls back externalModeId and externalConfig.
    setAcpSessionConfigOption.mockRejectedValueOnce(new Error("mode failed"));
    await useAgentStore.getState().setExternalConfig("mode", "auto", "a");
    expect(useAgentStore.getState().chats.a.externalModeId).toBe("plan");
    expect(useAgentStore.getState().chats.a.externalConfig?.[0].currentValue).toBe("plan");
  });

  it("encodes attached images as ACP prompt blocks only when allowed", async () => {
    imageForModel.mockResolvedValueOnce({
      dataUrl: "data:image/jpeg;base64,QUJD",
      ext: "jpg",
      bytes: new Uint8Array([65, 66, 67]),
    });
    const refs = [{ kind: "image", file: { path: "/proj/assets/ref.jpg" } } as never];

    const textOnly = await buildExternalPromptBlocks("/proj", "describe", refs, false);
    expect(textOnly).toEqual([{ type: "text", text: "describe" }]);
    expect(imageForModel).not.toHaveBeenCalled();

    const withImage = await buildExternalPromptBlocks("/proj", "describe", refs, true);
    expect(imageForModel).toHaveBeenCalledWith("/proj/assets/ref.jpg", "/proj");
    expect(withImage).toEqual([
      { type: "text", text: "describe" },
      { type: "image", data: "QUJD", mimeType: "image/jpeg" },
    ]);
  });

  it("sends prompt images and attaches inline and generated location images to the assistant turn", async () => {
    let emitUpdate: ((u: Record<string, unknown>) => void) | null = null;
    const request = vi.fn(async (method: string) => {
      if (method === "session/new") return { sessionId: "sess-img" };
      if (method === "session/prompt") {
        emitUpdate?.({
          sessionUpdate: "agent_message_chunk",
          content: { type: "image", data: "QUJD", mimeType: "image/png" },
        });
        emitUpdate?.({
          sessionUpdate: "tool_call",
          toolCallId: "tc-gen",
          kind: "edit",
          status: "in_progress",
        });
        emitUpdate?.({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-gen",
          status: "completed",
          locations: [{ path: "assets/out.png" }, { path: "/proj/assets/in.png" }],
        });
        emitUpdate?.({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-read",
          kind: "read",
          status: "completed",
          locations: [{ path: "assets/ignored.png" }],
        });
        return {};
      }
      return {};
    });

    ensureAcp.mockResolvedValue({
      conn: { request, notify: vi.fn() },
      init: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } },
      },
    } as never);
    registerSessionListeners.mockImplementation((_sid, onUpdate) => {
      emitUpdate = onUpdate as (u: Record<string, unknown>) => void;
      return () => {
        emitUpdate = null;
      };
    });
    imageForModel.mockResolvedValue({
      dataUrl: "data:image/png;base64,SU5Q",
      ext: "png",
      bytes: new Uint8Array([1, 2, 3]),
    });
    stashedFilePath.mockResolvedValue("/proj/.ai-writer/tmp/chat/stash1/abc.png");
    writeStashedFile.mockResolvedValue(undefined);
    fileExists.mockImplementation(async (p: string) => p.endsWith("out.png") || p.endsWith("ignored.png"));

    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          externalAgent: true,
          stashId: "stash1",
          meta: { ...createSessionMeta(), externalAgent: { kind: "agy", acpSessionId: null } },
          turns: [
            { id: "u1", role: "user", text: "draw", log: [], at: 1 },
            { id: "a1", role: "assistant", text: "", log: [], at: 2 },
          ],
        },
      },
    }));

    const controller = new AbortController();
    await executeExternalJob(
      {
        kind: "external",
        key: "a",
        projectPath: "/proj",
        message: "draw",
        rawMessage: "draw",
        refs: [{ kind: "image", file: { path: "/proj/assets/in.png" } } as never],
        userTurnId: "u1",
        assistantTurnId: "a1",
      },
      (fn) => useAgentStore.setState(fn as never),
      () => useAgentStore.getState(),
      controller,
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

    expect(request).toHaveBeenCalledWith("session/prompt", {
      sessionId: "sess-img",
      prompt: [
        { type: "text", text: "draw" },
        { type: "image", data: "SU5Q", mimeType: "image/png" },
      ],
    });
    expect(writeStashedFile).toHaveBeenCalledWith(
      "/proj/.ai-writer/tmp/chat/stash1/abc.png",
      new Uint8Array([65, 66, 67]),
    );
    const assistant = useAgentStore.getState().chats.a.turns.find((t) => t.id === "a1");
    expect(assistant?.images).toHaveLength(2);
    expect(assistant?.images).toEqual(
      expect.arrayContaining([
        "/proj/.ai-writer/tmp/chat/stash1/abc.png",
        "/proj/assets/out.png",
      ]),
    );
  });

  it("pre-warms agy config on toggle, applies config on warm session without locking, and reuses it on send", async () => {
    const warmedConfig = [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "gemini-4-carbon", name: "Gemini Carbon" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    warmAcpSession.mockResolvedValueOnce({
      sessionId: "warm-sess-1",
      configOptions: warmedConfig,
      generation: 7,
    });
    isAcpGenerationCurrent.mockImplementation((gen: number) => gen === 7);

    useAgentStore.getState().setExternalAgent(true, "a");
    await vi.waitFor(() => {
      expect(useAgentStore.getState().chats.a.externalWarmSessionId).toBe("warm-sess-1");
    });
    expect(useAgentStore.getState().chats.a.externalConfig).toEqual(warmedConfig);
    expect(useAgentStore.getState().chats.a.externalConfigLoading).toBe(false);

    // Switching model on the warm empty chat sends RPC, syncs thought_level, and does not lock meta.externalAgent.
    setAcpSessionConfigOption.mockResolvedValueOnce([
      { ...warmedConfig[0], currentValue: "gemini-4-carbon" },
      { ...warmedConfig[1], currentValue: "low" },
    ]);
    await useAgentStore.getState().setExternalConfig("model", "gemini-4-carbon", "a");
    expect(setAcpSessionConfigOption).toHaveBeenCalledWith(
      "/proj",
      "warm-sess-1",
      "model",
      "gemini-4-carbon",
    );
    expect(useAgentStore.getState().chats.a.externalThoughtLevel).toBe("low");
    expect(useAgentStore.getState().chats.a.meta?.externalAgent).toBeUndefined();

    // First send reuses `warm-sess-1` instead of calling `session/new`.
    const request = vi.fn(async () => ({}));
    ensureAcp.mockResolvedValueOnce({
      conn: { request, notify: vi.fn() },
      init: { protocolVersion: 1 },
    } as never);
    useAgentStore.setState((s) => ({
      chats: {
        ...s.chats,
        a: {
          ...s.chats.a,
          meta: { ...createSessionMeta(), externalAgent: { kind: "agy", acpSessionId: null } },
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
        key: "a",
        projectPath: "/proj",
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

    expect(request).not.toHaveBeenCalledWith("session/new", expect.anything());
    expect(request).toHaveBeenCalledWith("session/prompt", {
      sessionId: "warm-sess-1",
      prompt: [{ type: "text", text: "hi" }],
    });
    expect(useAgentStore.getState().chats.a.meta?.externalAgent?.acpSessionId).toBe("warm-sess-1");
    expect(useAgentStore.getState().chats.a.externalWarmSessionId).toBeNull();
  });
});
