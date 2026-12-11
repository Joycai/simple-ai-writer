import { afterEach, describe, expect, it, vi } from "vitest";
import { streamCompletion } from "../index";
import { VERTEX_EXPRESS_BASE } from "../platforms";
import { testVertexExpressConnection, vertexExpressModelUrl, VERTEX_EXPRESS_PROBE_MODEL } from "../vertexExpress";

afterEach(() => vi.unstubAllGlobals());

const key = "fixture-key";

describe("Vertex Express", () => {
  it("uses countTokens with the API key in the header, never model discovery", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ totalTokens: 1 }));
    vi.stubGlobal("fetch", request);
    await expect(testVertexExpressConnection(key)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `${VERTEX_EXPRESS_BASE}/models/${VERTEX_EXPRESS_PROBE_MODEL}:countTokens`,
      {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hi" }] }] }),
      },
    );
  });

  it("streams to the fixed projectless endpoint with no OAuth or redirects", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      'data: {"candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}]}\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", request);
    await streamCompletion({
      platform: "vertex-express", standard: "gemini", baseUrl: "https://wrong.example",
      apiKey: key, modelId: VERTEX_EXPRESS_PROBE_MODEL, authMode: "bearer",
      messages: [{ role: "user", content: "Hi" }], onChunk: vi.fn(),
    });
    expect(request.mock.calls[0][0]).toBe(`${VERTEX_EXPRESS_BASE}/models/${VERTEX_EXPRESS_PROBE_MODEL}:streamGenerateContent?alt=sse`);
    expect(request.mock.calls[0][1]).toMatchObject({ redirect: "manual", headers: { "x-goog-api-key": key } });
    expect(request.mock.calls[0][1]?.headers).not.toHaveProperty("Authorization");
  });

  it("rejects AI Studio keys, Interactions and Nano Banana 3 before making a request", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(testVertexExpressConnection("AIza-fake")).rejects.toThrow(/AI Studio/);
    expect(() => vertexExpressModelUrl("publishers/google/models/gemini-nano-banana-3", ":generateContent")).toThrow(/Nano Banana 3/);
    await expect(streamCompletion({
      platform: "vertex-express", standard: "gemini_interactions", baseUrl: VERTEX_EXPRESS_BASE, apiKey: key,
      modelId: VERTEX_EXPRESS_PROBE_MODEL, messages: [{ role: "user", content: "Hi" }], onChunk: vi.fn(),
    })).rejects.toThrow(/Interactions/);
    expect(request).not.toHaveBeenCalled();
  });
});
