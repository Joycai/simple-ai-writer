import { expect, it, vi } from "vitest";
import { streamCompletion } from "../../ai";
import { imagePayload } from "../../ai/imagePart";
import { estimateMessagesTokens } from "../../ai/tokenEstimate";
import type { ContentPart, StreamMessage } from "../../ai/types";
import { runAgent, type AgentRuntimeOptions } from "../runtime";

vi.mock("../../ai", () => ({ streamCompletion: vi.fn() }));

it("sends matched facet pictures in tool rounds without retaining them in chat history", async () => {
  const earlierAuthorImage: ContentPart = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const galleryImage: ContentPart = { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } };
  const question: StreamMessage = { role: "user", content: "Describe the outfit." };
  const history: StreamMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "Earlier reference" }, earlierAuthorImage] },
    { role: "assistant", content: "Done." },
    question,
  ];
  const base: AgentRuntimeOptions = {
    baseUrl: "http://localhost", standard: "openai", modelId: "fixture", apiKey: "fixture",
    modelType: "multimodal", preset: { id: "test", tools: ["list_lore_entities"], maxRounds: 3, finishPolicy: "force-text" },
    messages: history, workspaceInstructions: "", inputCeilingTokens: 10_000,
    toolContext: { projectPath: "/fixture", loreIndex: {}, multimodal: true },
    signal: new AbortController().signal, onEvent: () => {}, onOutputText: () => {},
  };
  const stream = vi.mocked(streamCompletion);
  stream.mockImplementationOnce(async ({ messages, onChunk }) => {
    expect(messages[3].content).toEqual([
      { type: "text", text: "Describe the outfit." },
      { type: "text", text: "[Rin / Coat] Blue sleeve" }, galleryImage,
    ]);
    onChunk({ toolCalls: [{ index: 0, id: "list", name: "list_lore_entities", arguments: "{}" }] });
    onChunk({ done: true, inputTokens: 1, outputTokens: 1 });
    return {};
  });
  stream.mockImplementationOnce(async ({ messages, onChunk }) => {
    expect(imagePayload(messages).count).toBe(2);
    onChunk({ text: "The coat has a blue sleeve." });
    onChunk({ done: true, inputTokens: 1, outputTokens: 1 });
    return {};
  });
  await runAgent({ ...base, turnContextParts: [{ type: "text", text: "[Rin / Coat] Blue sleeve" }, galleryImage] });
  expect(history[3]).toBe(question);
  expect(question.content).toBe("Describe the outfit.");
  expect(imagePayload(history).count).toBe(1);

  history.push({ role: "user", content: "Describe something else." });
  stream.mockImplementationOnce(async ({ messages, onChunk }) => {
    expect(imagePayload(messages).count).toBe(1);
    expect(JSON.stringify(messages)).not.toContain("Blue sleeve");
    onChunk({ done: true, inputTokens: 1, outputTokens: 1 });
    return {};
  });
  await runAgent(base);
});

it("fits the first wire request against its final system override", async () => {
  const question: StreamMessage = { role: "user", content: "What is she wearing?" };
  const history: StreamMessage[] = [{ role: "system", content: "sys" }, question];
  const systemPromptOverride = "Important instructions. ".repeat(80);
  const inputCeilingTokens = 700;
  vi.mocked(streamCompletion).mockImplementationOnce(async ({ messages, onChunk }) => {
    expect(messages[0].content).toBe(systemPromptOverride);
    expect(estimateMessagesTokens(messages)).toBeLessThanOrEqual(inputCeilingTokens);
    expect(imagePayload(messages).count).toBe(0);
    expect(messages[1].content).toBe("What is she wearing?\n\n[Hat] Wool");
    onChunk({ text: "She is wearing a wool hat." });
    onChunk({ done: true, inputTokens: 1, outputTokens: 1 });
    return {};
  });
  await runAgent({
    baseUrl: "http://localhost", standard: "openai", modelId: "fixture", apiKey: "fixture", modelType: "multimodal",
    preset: { id: "test", tools: [], maxRounds: 1, finishPolicy: "force-text" },
    messages: history, systemPromptOverride, workspaceInstructions: "", inputCeilingTokens,
    turnContextParts: [
      { type: "text", text: "[Coat] Blue sleeve" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: "[Hat] Wool" },
    ],
    toolContext: { projectPath: "/fixture", loreIndex: {}, multimodal: true },
    signal: new AbortController().signal, onEvent: () => {}, onOutputText: () => {},
  });
  expect(history[1]).toBe(question);
});
