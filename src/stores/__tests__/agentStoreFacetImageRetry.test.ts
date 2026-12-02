import { afterEach, describe, expect, it, vi } from "vitest";
import { imageForModel } from "../../lib/image/normalize";
import type { AgentRuntimeOptions } from "../../lib/agent/runtime";
import { runAgent } from "../../lib/agent/runtime";
import type { Model, Provider } from "../../lib/ai/configDb";
import type { LoreEntity, LoreImage, LoreIndex } from "../../lib/lore/model";
import { emptyChat, useAgentStore } from "../agentStore";
import { useAiStore } from "../aiStore";
import { useLoreStore } from "../loreStore";

const projectPath = "/project";
const entryDir = `${projectPath}/.ai-writer/lore/character/rin`;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

vi.mock("../projectStore", () => ({
  useProjectStore: { getState: () => ({ projectPath }) },
  loreOrganizer: () => ({}),
}));
vi.mock("../openDocument", () => ({ getWritingFocus: () => ({ filePath: null, text: "", settled: true, pendingPath: null }) }));
vi.mock("../appStore", () => ({ useAppStore: { getState: () => ({
  loreBudgetTokens: 1200, contextUtilization: 0.8, autoCompact: false,
}) } }));
vi.mock("../../lib/fs/fileio", async (original) => ({
  ...await original<typeof import("../../lib/fs/fileio")>(),
  fileExists: async () => false,
  readFile: async (path: string) => {
    if (path === `${entryDir}/dress.md`) return "---\nfacet: Red dress\n---\nThe dress has ruffled sleeves.";
    throw new Error("not found");
  },
}));
vi.mock("../../lib/keyStore", async (original) => ({
  ...await original<typeof import("../../lib/keyStore")>(),
  loadApiKey: async () => null,
}));
vi.mock("../outputRecoveryStore", async (original) => ({
  ...await original<typeof import("../outputRecoveryStore")>(),
  trackOutput: () => ({ update: vi.fn(), finish: vi.fn() }),
}));
vi.mock("../../lib/image/normalize", () => ({ imageForModel: vi.fn() }));
vi.mock("../../lib/lore/gallery", async (original) => ({
  ...await original<typeof import("../../lib/lore/gallery")>(),
  withCurrentGalleryImage: async (dir: string, id: string, use: (image: LoreImage) => Promise<unknown>) => {
    const image = useLoreStore.getState().index.character?.find((entity) => entity.dirPath === dir)?.images
      .find((item) => item.id === id);
    return image ? use(image) : undefined;
  },
}));
vi.mock("../../lib/agent/runtime", async (original) => ({
  ...await original<typeof import("../../lib/agent/runtime")>(),
  runAgent: vi.fn(),
}));

const model: Model = {
  id: "model", providerId: "provider", modelId: "chat", name: "Chat", type: "text",
  priceIn: 0, priceCachedIn: 0, priceOut: 0, contextSize: 64_000, enabled: true,
};
const provider: Provider = {
  id: "provider", name: "Test Provider", baseUrl: "https://api.test/v1", apiStandard: "openai", createdAt: 0,
};

function gallery(file: string, sendToModel = true): LoreIndex {
  return { character: [{
    id: "rin", category: "character", dirPath: entryDir, name: "Rin",
    aliases: [], summary: "", collections: [], avatarPath: null, mdFiles: ["index.md", "dress.md"],
    facets: [{
      file: "dress.md", title: "Red dress", charCount: 30, keys: ["dress"],
      mode: "auto", slot: null, group: null, priority: 0, imageIds: ["red-dress"],
      modelImageIds: sendToModel ? ["red-dress"] : undefined,
    }],
    images: [{ id: "red-dress", file, absPath: `${entryDir}/${file}`, desc: "Red fabric", slot: null }],
  } satisfies LoreEntity] };
}

const originalAgent = useAgentStore.getState();
const originalAi = useAiStore.getState();
const originalLore = useLoreStore.getState();
afterEach(() => {
  vi.clearAllMocks();
  useAgentStore.setState(originalAgent, true);
  useAiStore.setState(originalAi, true);
  useLoreStore.setState(originalLore, true);
});

describe("retry chat with facet images", () => {
  it.each([true, false])("respects the current send option (%s) when retrying on a new model", async (sendToModel) => {
    useAiStore.setState({ models: [model], providers: [provider], activeModelId: model.id, prompts: [] });
    useLoreStore.setState({ index: gallery("old.png"), scope: null });
    useAgentStore.setState({
      chats: { retry: emptyChat("retry") }, activeChatKey: "retry",
      chatOrder: ["retry"], chatQueue: [], runningChats: [], persistChat: async () => {},
    });
    const requests: AgentRuntimeOptions[] = [];
    vi.mocked(runAgent).mockImplementation(async (opts) => {
      requests.push(opts);
      if (requests.length === 1) {
        opts.onFirstTurnContextProjection?.([], opts.messages);
        throw new Error("first provider failed");
      }
      opts.onFirstTurnContextProjection?.(opts.turnContextParts ?? [], opts.messages);
      return { inputTokens: 3, outputTokens: 1, cachedTokens: 0, reportedCost: null, outcome: "completed", rounds: 1 };
    });
    vi.mocked(imageForModel).mockResolvedValue({
      dataUrl: `data:image/png;base64,${PNG}`, bytes: Uint8Array.from(atob(PNG), c => c.charCodeAt(0)), ext: "png",
    });

    await useAgentStore.getState().sendChatTo("retry", "Describe Rin wearing the dress.");
    await vi.waitFor(() => expect(useAgentStore.getState().chats.retry.error).toContain("first provider failed"));
    await vi.waitFor(() => expect(useAgentStore.getState().runningChats).toEqual([]));
    expect(requests[0].turnContextParts).toMatchObject([{ type: "text", text: expect.stringContaining("Red fabric") }]);
    expect(imageForModel).not.toHaveBeenCalled();
    const firstTrace = useAgentStore.getState().chats.retry.turns.slice(-1)[0].log.find((event) => event.kind === "context-seeded");
    expect(firstTrace?.facetImages).toMatchObject([{ imageId: "red-dress", status: "description-budget" }]);

    useLoreStore.setState({ index: gallery("renamed.png", sendToModel) });
    useAiStore.setState({ models: [{ ...model, type: "multimodal" }] });
    await useAgentStore.getState().retryChat("retry");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await vi.waitFor(() => expect(useAgentStore.getState().runningChats).toEqual([]));
    if (sendToModel) {
      expect(imageForModel).toHaveBeenCalledExactlyOnceWith(`${entryDir}/renamed.png`, entryDir);
      expect(requests[1].turnContextParts).toMatchObject([
        { type: "text", text: expect.stringContaining("Rin / Red dress") }, { type: "image_url" },
      ]);
    } else {
      expect(imageForModel).not.toHaveBeenCalled();
      expect(requests[1].turnContextParts ?? []).toEqual([]);
    }
    const history = useAgentStore.getState().chats.retry.history;
    expect(JSON.stringify(history)).not.toContain("data:image/png");
    expect(JSON.stringify(history)).not.toContain("Red fabric");
    const trace = useAgentStore.getState().chats.retry.turns.slice(-1)[0].log.find((event) => event.kind === "context-seeded");
    if (sendToModel) expect(trace?.facetImages).toMatchObject([{ imageId: "red-dress", status: "sent" }]);
    else expect(trace?.facetImages).toBeUndefined();
  });
});
