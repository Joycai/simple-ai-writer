import { afterEach, describe, expect, it, vi } from "vitest";
import { connOptions, type AiConn } from "../../ai/conn";
import type { Model, Provider } from "../../ai/configDb";
import type { LoreIndex } from "../../lore";
import { runAgent } from "../runtime";

vi.mock("../../ai", () => ({ streamCompletion: vi.fn() }));
vi.mock("../registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../registry")>();
  return { ...actual, executeRegisteredTool: vi.fn() };
});
import { streamCompletion } from "../../ai";
import { executeRegisteredTool } from "../registry";

afterEach(() => vi.clearAllMocks());

describe("agent model-group connections", () => {
  it("retries a thinking cut from the active member after failover", async () => {
    const provider = { id: "p", name: "Provider", baseUrl: "https://sample.example/v1", apiStandard: "openai_compat" } as Provider;
    const first = { id: "first", providerId: "p", modelId: "first", name: "First", type: "text", contextSize: 1000, enabled: true } as Model;
    const second = { ...first, id: "second", modelId: "second", name: "Second" };
    const group = { id: "g", name: "Group", candidates: [first, second].map((model) => ({ model, provider })) };
    const initial: AiConn = { model: first, provider, apiKey: "key", modelGroup: group };
    const retryIndices: number[] = [];
    vi.mocked(streamCompletion).mockImplementationOnce(async (opts) => {
      opts.onModelGroupConnection?.({ model: second, provider, apiKey: "key" }, 1);
      opts.onChunk({ reasoning: "继续考虑不同方案。".repeat(1000) });
      expect(opts.signal?.aborted).toBe(true);
      throw new DOMException("Aborted", "AbortError");
    }).mockImplementationOnce(async (opts) => {
      retryIndices.push(opts.modelGroupCursor!.index);
      opts.onChunk({ text: "Finished" });
      opts.onChunk({ done: true, inputTokens: 5, outputTokens: 2 });
      return {};
    });
    const result = await runAgent({
      ...connOptions(initial),
      preset: { id: "test-group", tools: [], maxRounds: 1, finishPolicy: "force-text" },
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "Write" }],
      toolContext: { projectPath: "/p", loreIndex: {} as LoreIndex, multimodal: false },
      signal: new AbortController().signal,
      onEvent: () => {},
      onOutputText: () => {},
    });
    expect(result.outcome).toBe("completed");
    expect(retryIndices).toEqual([1]);
  });

  it.each([false, true])("uses the active member's image capability and nested connection after failover (%s)", async (visionFirst) => {
    const provider = { id: "p", name: "Provider", baseUrl: "https://sample.example/v1", apiStandard: "openai_compat" } as Provider;
    const model = (id: string, vision: boolean): Model => ({
      id, providerId: provider.id, modelId: id, name: id, enabled: true,
      type: vision ? "multimodal" : "text", priceIn: 0, priceOut: 0, priceCachedIn: 0,
    });
    const first = model("first", visionFirst);
    const second = model("second", !visionFirst);
    const third = model("third", true);
    const group = { id: "g", name: "Group", candidates: [first, second, third].map((model) => ({ model, provider })) };
    const initial: AiConn = { model: first, provider, apiKey: "first-key", modelGroup: group };
    const active: AiConn = { model: second, provider, apiKey: "active-key" };
    vi.mocked(streamCompletion).mockImplementationOnce(async (opts) => {
      opts.onModelGroupConnection?.(active, 1);
      opts.onChunk({ toolCalls: [{ index: 0, id: "image", name: "read_image", arguments: '{"path":"picture.png"}' }] });
      opts.onChunk({ done: true, inputTokens: 5, outputTokens: 2 });
      return {};
    }).mockImplementationOnce(async (opts) => {
      opts.onChunk({ text: "Finished" });
      opts.onChunk({ done: true, inputTokens: 5, outputTokens: 2 });
      return {};
    });
    vi.mocked(executeRegisteredTool).mockResolvedValueOnce({ toolCallId: "image", content: "Image inspected" });
    await runAgent({
      ...connOptions(initial),
      preset: { id: "test-group", tools: ["read_image"], maxRounds: 2, finishPolicy: "force-text" },
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "Inspect picture.png" }],
      toolContext: { projectPath: "/p", loreIndex: {} as LoreIndex, multimodal: visionFirst, selfConn: initial },
      signal: new AbortController().signal,
      onEvent: () => {},
      onOutputText: () => {},
    });
    expect(executeRegisteredTool).toHaveBeenCalledTimes(1);
    const [, tools, context] = vi.mocked(executeRegisteredTool).mock.calls[0];
    expect(tools).toContain("read_image");
    expect(context.multimodal).toBe(!visionFirst);
    expect(context.selfConn).toMatchObject({ model: second, provider, apiKey: "active-key" });
    expect(context.selfConn?.modelGroup?.candidates.map(({ model }) => model.id)).toEqual(["second", "third"]);
  });
});
