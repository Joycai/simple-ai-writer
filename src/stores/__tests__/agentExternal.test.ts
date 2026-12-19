import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ project: "/proj" }));
const setAcpSessionConfigOption = vi.hoisted(() => vi.fn());
const getCachedAcpConfigOptions = vi.hoisted(() => vi.fn(() => null as unknown));

vi.mock("../../lib/acp/flag", () => ({
  acpReady: () => true,
  isAcpEnabled: () => true,
  getAgyPath: () => "/bin/agy",
  isAcpSandbox: () => true,
}));

vi.mock("../../lib/acp/client", () => ({
  ensureAcp: vi.fn(() => new Promise(() => {})),
  registerSessionListeners: vi.fn(() => () => {}),
  shutdownAcp: vi.fn(async () => {}),
  getCachedAcpConfigOptions,
  setCachedAcpConfigOptions: vi.fn(),
  setAcpSessionConfigOption,
}));

vi.mock("../projectStore", () => ({
  useProjectStore: { getState: () => ({ projectPath: env.project, refreshFileTree: async () => {} }) },
  loreOrganizer: () => ({}),
}));

vi.mock("../openDocument", () => ({
  getWritingFocus: () => ({ filePath: null, text: "", settled: true, pendingPath: null }),
}));

import { createSessionMeta } from "../../lib/agent/compact";
import { deserializeChatSession, serializeChatSession } from "../../lib/agent/chatSession";
import { buildExternalPrompt } from "../agent/externalJob";
import { chatFromSnapshot, emptyChat } from "../agent/chatJob";
import { useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";

describe("external agy agent chat wiring", () => {
  beforeEach(() => {
    env.project = "/proj";
    setAcpSessionConfigOption.mockReset();
    getCachedAcpConfigOptions.mockReset();
    getCachedAcpConfigOptions.mockReturnValue(null);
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
});
