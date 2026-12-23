import { afterEach, describe, expect, it, vi } from "vitest";
import { findModelPreset } from "../modelPresets";
import { FEE_GROUP_PRESETS } from "../feeGroupPresets";
import { platformModelCalibration, resolveThinkingCategory } from "../capabilities";
import { wireThinks } from "../capability/conditions";
import { effortMenuForDisplay, reasoningBody } from "../reasoning";
import { convertToGeminiContents, streamGemini } from "../gemini";
import { jsonModeShaping } from "../jsonMode";
import type { StreamChunk, StreamOptions } from "../types";

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const line = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;

function mockFetch(...replies: string[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(replies[bodies.length - 1] ?? replies[replies.length - 1]);
  });
  vi.stubGlobal("fetch", fetcher);
  return { fetcher, bodies };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Gemma 4 model family", () => {
  it.each([
    ["gemma-4-31b-it", 262_144, ["gemma-4-31b", "gemma4:31b"]],
    ["gemma-4-26b-a4b-it", 262_144, ["gemma-4-26b-a4b", "gemma4:26b"]],
    ["gemma-4-12b-it", 262_144, ["gemma-4-12b", "gemma4:12b"]],
    ["gemma-4-e4b-it", 131_072, ["gemma-4-e4b", "gemma4:e4b"]],
    ["gemma-4-e2b-it", 131_072, ["gemma-4-e2b", "gemma4:e2b"]],
  ] as const)("registers preset, aliases, and free-tier fee group for %s", (id, contextSize, aliases) => {
    const expected = { id, vendor: "Google", type: "multimodal", contextSize, maxOutput: 32_768 };
    expect(findModelPreset(id)).toMatchObject(expected);
    expect(findModelPreset(`google/${id}`)).toMatchObject(expected);
    expect(findModelPreset(`models/${id}`)).toMatchObject(expected);
    for (const alias of aliases) {
      expect(findModelPreset(alias)).toMatchObject(expected);
    }
    expect(FEE_GROUP_PRESETS.find((p) => p.id === id)?.draft).toMatchObject({
      vendor: "Google",
      inputPrice: 0,
      cacheInputPrice: 0,
      outputPrice: 0,
    });
  });

  it("does not match unrelated generations like gemma-40-it", () => {
    expect(findModelPreset("gemma-40-it")).toBeUndefined();
    const cat = resolveThinkingCategory({ modelId: "gemma-40-it" }, "gemini", "google");
    expect(cat.menu).toEqual(["off", "low", "medium", "high"]);
    expect(cat.offSpelling).toBe("lowest");
  });

  it("resolves two-stop off/high thinking and omits thoughts when disabled on Gemini GenerateContent", () => {
    const cat = resolveThinkingCategory({ modelId: "gemma-4-31b-it" }, "gemini", "google");
    expect(cat.id).toBe("gemini3");
    expect(cat.offSpelling).toBe("disable");
    expect(effortMenuForDisplay(cat, cat.menu)).toEqual(["off", "high"]);
    expect(wireThinks(cat, "off")).toBe("off");
    expect(wireThinks(cat, "high")).toBe("on");
    expect(reasoningBody(cat, "default")).toBeUndefined();

    for (const eff of ["off", "minimal", "low"] as const) {
      expect(reasoningBody(cat, eff)).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: "MINIMAL" } },
      });
    }
    for (const eff of ["medium", "high", "xhigh", "max"] as const) {
      expect(reasoningBody(cat, eff)).toEqual({
        generationConfig: { thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } },
      });
    }
  });

  it("resolves two-stop off/high thinking and omits summaries when disabled on Gemini Interactions", () => {
    const cat = resolveThinkingCategory({ modelId: "gemma-4-26b-a4b-it" }, "gemini_interactions", "google");
    expect(cat.id).toBe("gemini-interactions");
    expect(cat.offSpelling).toBe("disable");
    expect(effortMenuForDisplay(cat, cat.menu)).toEqual(["off", "high"]);
    expect(wireThinks(cat, "off")).toBe("off");
    expect(wireThinks(cat, "high")).toBe("on");
    expect(reasoningBody(cat, "default")).toBeUndefined();
    expect(reasoningBody(cat, "off")).toEqual({
      generation_config: { thinking_level: "minimal" },
    });
    expect(reasoningBody(cat, "high")).toEqual({
      generation_config: { thinking_level: "high", thinking_summaries: "auto" },
    });
  });

  it("prefills multimodal without PDF on Google and Vertex for hosted Gemma 4 models", () => {
    for (const platform of ["google", "vertex-service-account"] as const) {
      for (const family of ["gemini", "gemini_interactions"] as const) {
        for (const id of ["gemma-4-31b-it", "gemma-4-26b-a4b-it"] as const) {
          const cal = platformModelCalibration(platform, id, family);
          expect(cal?.type).toBe("multimodal");
          expect(cal?.pdfInput).toBeUndefined();
        }
      }
    }
  });

  it("keeps standard openai-generic thinking on OpenAI-compatible wires", () => {
    for (const platform of ["ollama", "custom"] as const) {
      const cat = resolveThinkingCategory({ modelId: "gemma4:31b" }, "openai_compat", platform);
      expect(cat.id).toBe("openai-generic");
      expect(reasoningBody(cat, "high")).toEqual({ reasoning_effort: "high" });
      expect(reasoningBody(cat, "off")).toEqual({ reasoning_effort: "none" });
    }
  });

  it("streams systemInstruction, temperature, toolConfig, strict JSON schema, and echoes thoughtSignature", async () => {
    const schema = {
      name: "answer",
      parameters: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    };
    const json = jsonModeShaping(
      { standard: "gemini", baseUrl: GEMINI_BASE, platform: "google", modelId: "gemma-4-31b-it" },
      "Reply with JSON",
      schema,
    );
    expect(json.mode).toBe("json_schema");
    expect(json.extraBody).toMatchObject({
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema.parameters },
    });

    const thoughtPart = { thought: true, text: "thinking..." };
    const callPart = {
      functionCall: { name: "lookup", args: { q: "gemma" } },
      thoughtSignature: "sig-gemma-4",
    };
    const { bodies } = mockFetch(
      line({
        candidates: [{ content: { role: "model", parts: [thoughtPart, callPart] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, thoughtsTokenCount: 7 },
      }),
      line({
        candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }],
      }),
    );

    const chunks: StreamChunk[] = [];
    const baseOpts: StreamOptions = {
      standard: "gemini",
      baseUrl: GEMINI_BASE,
      platform: "google",
      apiKey: "test",
      modelId: "gemma-4-31b-it",
      temperature: 0.4,
      reasoningEffort: "high",
      tools: [{
        type: "function",
        function: { name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } },
      }],
      toolChoice: "required",
      messages: [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Find info" },
      ],
      onChunk: (c) => chunks.push(c),
    };

    await streamGemini(baseOpts);
    expect(bodies[0].systemInstruction).toEqual({ parts: [{ text: "You are concise." }] });
    expect(bodies[0].generationConfig).toEqual({
      temperature: 0.4,
      thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
    });
    expect(bodies[0].tools).toEqual([{
      functionDeclarations: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
    }]);
    expect(bodies[0].toolConfig).toEqual({ functionCallingConfig: { mode: "ANY" } });

    const toolChunk = chunks.find((c) => "toolCalls" in c);
    expect(toolChunk && "toolCalls" in toolChunk ? toolChunk._geminiModelParts : undefined).toEqual([
      thoughtPart,
      callPart,
    ]);
    expect(chunks.filter((c) => "reasoning" in c)).toEqual([{ reasoning: "thinking..." }]);

    const nextMessages: StreamOptions["messages"] = [
      ...baseOpts.messages,
      {
        role: "assistant",
        content: null,
        tool_calls: (toolChunk && "toolCalls" in toolChunk ? toolChunk.toolCalls : []).map((t) => ({
          id: t.id,
          type: "function" as const,
          function: { name: t.name, arguments: t.arguments },
        })),
        _geminiModelParts: toolChunk && "toolCalls" in toolChunk ? toolChunk._geminiModelParts : undefined,
      },
      {
        role: "tool",
        tool_call_id: toolChunk && "toolCalls" in toolChunk ? toolChunk.toolCalls[0].id : "",
        content: "result",
      },
    ];
    expect(convertToGeminiContents(nextMessages.filter((m) => m.role !== "system"))[1].parts).toEqual([
      thoughtPart,
      callPart,
    ]);

    await streamGemini({
      ...baseOpts,
      reasoningEffort: "off",
      messages: nextMessages,
    });
    expect(bodies[1].generationConfig).toEqual({
      temperature: 0.4,
      thinkingConfig: { thinkingLevel: "MINIMAL" },
    });
    expect((bodies[1].contents as { role: string; parts: unknown[] }[])[1].parts).toEqual([
      thoughtPart,
      callPart,
    ]);
  });
});
