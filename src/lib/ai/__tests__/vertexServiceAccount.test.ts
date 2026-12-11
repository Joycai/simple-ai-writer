import { afterEach, describe, expect, it, vi } from "vitest";
import { connOptions } from "../conn";
import { generateImage, imageConnOf } from "../image";
import { streamCompletion } from "../index";
import {
  fetchVertexModels,
  isVertexInteractionsLocation,
  vertexBaseUrl,
  vertexDeployment,
  vertexInteractionsModelId,
  vertexInteractionsUrl,
  vertexModelUrl,
} from "../vertexServiceAccount";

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
    expect(vertexDeployment(regional)).toEqual({ projectId: PROJECT, location: "us-central1", version: "v1" });
    const usBase = vertexBaseUrl(PROJECT, "us");
    expect(usBase).toBe(`https://aiplatform.us.rep.googleapis.com/v1/projects/${PROJECT}/locations/us/publishers/google`);
    expect(vertexDeployment(usBase)).toEqual({ projectId: PROJECT, location: "us", version: "v1" });
    const euBase = vertexBaseUrl(PROJECT, "eu");
    expect(euBase).toBe(`https://aiplatform.eu.rep.googleapis.com/v1/projects/${PROJECT}/locations/eu/publishers/google`);
    expect(vertexDeployment(euBase)).toEqual({ projectId: PROJECT, location: "eu", version: "v1" });
    expect(vertexDeployment(usBase.replace("locations/us", "locations/eu"))).toBeUndefined();
    expect(vertexBaseUrl(PROJECT, "us.wrong.example")).toBe("");
    expect(vertexDeployment(GLOBAL_BASE.replace("googleapis.com", "googleapis.com.attacker.example"))).toBeUndefined();
    expect(vertexDeployment(regional.replace("locations/us-central1", "locations/europe-west1"))).toBeUndefined();
    expect(() => vertexModelUrl(GLOBAL_BASE, "../models/escaped", ":generateContent")).toThrow();

    expect(isVertexInteractionsLocation("global")).toBe(true);
    expect(isVertexInteractionsLocation("us")).toBe(true);
    expect(isVertexInteractionsLocation("eu")).toBe(true);
    expect(isVertexInteractionsLocation("us-central1")).toBe(false);
    expect(vertexInteractionsUrl(GLOBAL_BASE)).toBe(
      `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/interactions`,
    );
    const beta = vertexBaseUrl(PROJECT, "global", "v1beta1");
    expect(vertexInteractionsUrl(beta)).toBe(
      `https://aiplatform.googleapis.com/v1beta1/projects/${PROJECT}/locations/global/interactions`,
    );
    expect(vertexInteractionsUrl(usBase)).toBe(
      `https://aiplatform.us.rep.googleapis.com/v1/projects/${PROJECT}/locations/us/interactions`,
    );
    expect(vertexInteractionsUrl(euBase)).toBe(
      `https://aiplatform.eu.rep.googleapis.com/v1/projects/${PROJECT}/locations/eu/interactions`,
    );
    expect(() => vertexInteractionsUrl(regional)).toThrow();
    expect(() => vertexInteractionsUrl(GLOBAL_BASE.replace("googleapis.com", "googleapis.com.attacker.example"))).toThrow();
    expect(vertexInteractionsModelId("publishers/google/models/gemini-3-flash-preview")).toBe("gemini-3-flash-preview");
    expect(() => vertexInteractionsModelId("../models/escaped")).toThrow();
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

  it("uses service-account OAuth for the global Nano Banana 3 image endpoint", async () => {
    const baseUrl = vertexBaseUrl(PROJECT, "global", "v1beta1");
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("test error", { status: 400 }));
    vi.stubGlobal("fetch", request);
    invoke.mockResolvedValue("short-lived-token");
    const conn = imageConnOf({ modelId: "gemini-nano-banana-3" }, {
      id: "account", platform: "vertex-service-account", apiStandard: "gemini", baseUrl,
    }, "");
    await expect(generateImage(conn, { prompt: "A lighthouse" })).rejects.toThrow(/400/);
    expect(request.mock.calls[0][0]).toBe(`${baseUrl}/models/gemini-nano-banana-3:generateContent`);
    expect(request.mock.calls[0][1]).toMatchObject({
      redirect: "manual", headers: { Authorization: "Bearer short-lived-token" },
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

  it("uses the service-account token on Gemini Interactions SSE through global and multi-region endpoints", async () => {
    invoke.mockResolvedValue("short-lived-token");
    for (const [location, expectedUrl] of [
      ["global", `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/interactions`],
      ["us", `https://aiplatform.us.rep.googleapis.com/v1/projects/${PROJECT}/locations/us/interactions`],
    ] as const) {
      invoke.mockClear();
      const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(
        [
          'data: {"event_type":"step.start","index":0,"step":{"type":"model_output","content":[{"type":"text","text":"你好"}]}}',
          'data: {"event_type":"step.stop","index":0}',
          'data: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_input_tokens":5,"total_output_tokens":2}}}',
        ].join("\n\n") + "\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      ));
      vi.stubGlobal("fetch", request);
      const onChunk = vi.fn();
      await streamCompletion({
        ...connOptions({
          apiKey: "",
          provider: {
            id: "account", platform: "vertex-service-account", name: "Vertex AI",
            baseUrl: vertexBaseUrl(PROJECT, location),
            apiStandard: "gemini_interactions", createdAt: 0,
          },
          model: {
            id: "id", providerId: "account", name: "Flash", modelId: "publishers/google/models/gemini-3-flash-preview",
            type: "text", enabled: true, priceIn: 0, priceCachedIn: 0, priceOut: 0,
          },
        }),
        messages: [{ role: "user", content: "Hi" }],
        onChunk,
      });
      expect(invoke).toHaveBeenCalledWith("vertex_access_token", { providerId: "account", selectionId: undefined });
      const [url, options] = request.mock.calls[0];
      expect(url).toBe(expectedUrl);
      expect(options).toMatchObject({
        headers: { Authorization: "Bearer short-lived-token" },
        method: "POST",
        redirect: "manual",
      });
      expect(new Headers(options?.headers).has("x-goog-api-key")).toBe(false);
      const sentBody = JSON.parse(String(options?.body));
      expect(sentBody.model).toBe("gemini-3-flash-preview");
      expect(sentBody.store).toBe(false);
      expect(sentBody).not.toHaveProperty("previous_interaction_id");
      expect(onChunk).toHaveBeenCalledWith({ text: "你好" });
    }
  });

  it("rejects single-region or tampered Vertex Interactions endpoints before requesting a token", async () => {
    for (const badBase of [vertexBaseUrl(PROJECT, "us-central1"), "https://example.com"]) {
      await expect(
        streamCompletion({
          ...connOptions({
            apiKey: "",
            provider: {
              id: "account", platform: "vertex-service-account", name: "Vertex AI",
              baseUrl: badBase, apiStandard: "gemini_interactions", createdAt: 0,
            },
            model: {
              id: "id", providerId: "account", name: "Flash", modelId: "gemini-3-flash-preview",
              type: "text", enabled: true, priceIn: 0, priceCachedIn: 0, priceOut: 0,
            },
          }),
          messages: [{ role: "user", content: "Hi" }],
          onChunk: () => {},
        }),
      ).rejects.toThrow();
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects a tampered Vertex endpoint before requesting a token", async () => {
    await expect(fetchVertexModels("account", "https://example.com")).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});
