import { afterEach, describe, expect, it, vi } from "vitest";
import { connOptions } from "../conn";
import { streamCompletion } from "../index";
import { fetchVertexModels, vertexBaseUrl, vertexDeployment, vertexModelUrl } from "../vertexServiceAccount";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

const PROJECT = "test-project";
const GLOBAL_BASE = "https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google";

describe("Vertex AI Gemini", () => {
  it("builds official endpoints and rejects redirects encoded in user input", () => {
    expect(vertexBaseUrl(PROJECT, "global")).toBe(GLOBAL_BASE);
    const regional = vertexBaseUrl(PROJECT, "us-central1");
    expect(new URL(regional).host).toBe("us-central1-aiplatform.googleapis.com");
    expect(vertexDeployment(regional)).toEqual({ projectId: PROJECT, location: "us-central1" });
    expect(vertexBaseUrl(PROJECT, "us.wrong.example")).toBe("");
    expect(vertexDeployment(GLOBAL_BASE.replace("googleapis.com", "googleapis.com.attacker.example"))).toBeUndefined();
    expect(vertexDeployment(regional.replace("locations/us-central1", "locations/europe-west1"))).toBeUndefined();
    expect(() => vertexModelUrl(GLOBAL_BASE, "../models/escaped", ":generateContent")).toThrow();
  });

  it("lists both catalog pages, skips non-chat model entries and deduplicates", async () => {
    invoke.mockResolvedValue("short-lived-token");
    const flash = { name: "publishers/google/models/gemini-2.5-flash", displayName: "Gemini Flash" };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        publisherModels: [flash, { name: "publishers/google/models/gemini-2.5-flash-image" }],
        nextPageToken: "page+2",
      }))
      .mockResolvedValueOnce(Response.json({
        publisherModels: [
          flash,
          { name: "publishers/google/models/gemini-3.5-transcribe" },
          { name: "publishers/google/models/multimodalembedding" },
          { name: "publishers/google/models/gemini-4-argon" },
        ],
      }));
    vi.stubGlobal("fetch", request);
    await expect(fetchVertexModels("account", GLOBAL_BASE)).resolves.toEqual([
      { id: "gemini-2.5-flash", name: "Gemini Flash" },
      { id: "gemini-4-argon", name: "gemini-4-argon" },
    ]);
    expect(invoke).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[1];
    expect(String(url)).toContain("pageToken=page%2B2");
    expect(options).toMatchObject({
      headers: { Authorization: "Bearer short-lived-token", "x-goog-user-project": PROJECT },
      redirect: "manual",
    });
  });

  it("uses the service-account token on Gemini SSE through the regular connection pipeline", async () => {
    invoke.mockResolvedValue("short-lived-token");
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]},"finishReason":"STOP"}]}\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", request);
    const onChunk = vi.fn();
    await streamCompletion({
      ...connOptions({
        apiKey: "",
        provider: {
          id: "account", platform: "vertex-service-account", name: "Vertex AI", baseUrl: GLOBAL_BASE,
          apiStandard: "gemini", createdAt: 0,
        },
        model: {
          id: "id", providerId: "account", name: "Flash", modelId: "gemini-2.5-flash", type: "text",
          enabled: true, priceIn: 0, priceOut: 0, priceCachedIn: 0,
        },
      }),
      messages: [{ role: "user", content: "Hi" }],
      onChunk,
    });
    expect(invoke).toHaveBeenCalledWith("vertex_access_token", { providerId: "account", selectionId: undefined });
    const [url, options] = request.mock.calls[0];
    expect(url).toBe(GLOBAL_BASE + "/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(options).toMatchObject({
      headers: { Authorization: "Bearer short-lived-token" },
      method: "POST",
      redirect: "manual",
    });
    expect(new Headers(options?.headers).has("x-goog-api-key")).toBe(false);
    expect(onChunk).toHaveBeenCalledWith({ text: "你好" });
  });

  it("rejects a tampered Vertex endpoint before requesting a token", async () => {
    await expect(fetchVertexModels("account", "https://example.com")).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});
