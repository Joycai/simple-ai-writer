/**
 * Response handling for the image client — the part that differs most between
 * providers and is invisible until a real generation is paid for.
 *
 * Covers the three shapes an endpoint can answer in (inline base64, a signed
 * URL, or a refusal dressed as a 200) plus the parameter decisions that break
 * whole providers when wrong: `size` must be absent unless asked for, since
 * xAI rejects the field outright.
 */
import { newChannelEndpoints, normalizeChannel, routeProvider } from "../routes";
import { platformOrigin } from "../platforms";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  dashscopeNativeBase, imageConnOf, generateImage, ImageHttpError, imageModelFallbackFailure, isEditUnsupportedError, NoImageError,
  type ImageProgress,
} from "../image";

const OPENAI = {
  baseUrl: "https://api.example.com/v1",
  apiKey: "k",
  standard: "openai" as const,
  modelId: "img-1",
};

const GEMINI = {
  baseUrl: "https://gem.example.com/v1beta",
  apiKey: "k",
  standard: "gemini" as const,
  modelId: "gemini-image",
};

/** Stub fetch with one JSON response, recording what was sent. */
function mockJson(payload: unknown, status = 200) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

vi.mock("../imageTasks", () => ({
  imageTaskKey: vi.fn(async () => "a".repeat(64)), readImageTask: vi.fn(async () => undefined),
  reserveImageTask: vi.fn(async () => true), saveImageTask: vi.fn(async () => {}), forgetImageTask: vi.fn(async () => {}),
}));
afterEach(() => vi.unstubAllGlobals());

/** Base64 whose leading bytes carry a real signature — what mime sniffing keys on. */
import { PNG_B64, JPEG_B64 } from "./imageFixtures";

describe("image model group refusals", () => {
  it.each([
    { choices: [{ finish_reason: "content_filter", message: {} }] },
    { choices: [{ message: { refusal: "The provider refused this image." } }] },
  ])("recognizes structured refusals from Chat Completions", async (payload) => {
    mockJson(payload);
    const error = await generateImage({ ...OPENAI, route: "chat" }, { prompt: "a cat" }).catch((error: unknown) => error);
    expect(imageModelFallbackFailure(error)).toBe(true);
  });

  it("recognizes a blocked Responses image request", async () => {
    mockJson({ status: "incomplete", incomplete_details: { reason: "content_filter" } });
    const error = await generateImage({ ...OPENAI, route: "responses", options: { responsesModel: "driver" } }, { prompt: "a cat" })
      .catch((error: unknown) => error);
    expect(imageModelFallbackFailure(error)).toBe(true);
  });

  it("does not classify a failed download of a generated Chat image as a reason to switch models", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { images: ["https://fixture.invalid/generated.png"] } }],
      })))
      .mockRejectedValue(new Error("fetch failed"));
    vi.stubGlobal("fetch", fetch);

    const error = await generateImage({ ...OPENAI, route: "chat" }, { prompt: "a cat" }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    expect(imageModelFallbackFailure(error)).toBe(false);
  });
});

describe("generateImage · OpenAI shape", () => {
  it("turns b64_json into a data URL and reports token usage", async () => {
    mockJson({
      data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }],
      usage: { input_tokens: 12, output_tokens: 34, input_tokens_details: { cached_tokens: 4 } },
    });
    const res = await generateImage(OPENAI, { prompt: "a cat" });
    expect(res.images).toHaveLength(1);
    expect(res.images[0].dataUrl).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==");
    expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 34, cachedTokens: 4 });
    expect(res.requestId).toEqual(expect.any(String));
    const next = await generateImage(OPENAI, { prompt: "a cat" });
    expect(next.requestId).not.toBe(res.requestId);
  });

  it("omits `size` unless the caller asked for one", async () => {
    const calls = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "a cat" });
    expect(calls[0].body).not.toHaveProperty("size");

    vi.unstubAllGlobals();
    const sized = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "a cat", size: "1024x1024" });
    expect(sized[0].body.size).toBe("1024x1024");
  });

  it("asks for the bytes, not a link", async () => {
    // A signed-URL response costs a second network round-trip that can fail
    // after the generation is already billed. `extraBody` can still drop the
    // field for relays that reject it.
    const calls = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "a cat" });
    expect(calls[0].body.response_format).toBe("b64_json");

    vi.unstubAllGlobals();
    const overridden = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "a cat", extraBody: { response_format: undefined } });
    expect(overridden[0].body.response_format).toBeUndefined();
  });

  it("retries without response_format when the endpoint rejects the field", async () => {
    // gpt-image-1 always returns base64 and refuses the parameter. Failing
    // here would mean the app could not use it at all without the author
    // discovering `extraBody`.
    const bodies: Record<string, unknown>[] = [];
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      call++;
      return call === 1
        ? new Response(JSON.stringify({
            error: { message: "Unknown parameter: 'response_format'.", param: "response_format" },
          }), { status: 400, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] }), {
            status: 200, headers: { "content-type": "application/json" },
          });
    }));

    const res = await generateImage(OPENAI, { prompt: "a cat" });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].response_format).toBe("b64_json");
    expect(bodies[1]).not.toHaveProperty("response_format");
    expect(res.images).toHaveLength(1);
    // And it is not read as "this endpoint cannot edit" — that would bill a
    // second full generation on the edit path.
    expect(isEditUnsupportedError(new ImageHttpError("Image edit error", 400,
      JSON.stringify({ error: { message: "Unknown parameter: 'response_format'.", param: "response_format" } })))).toBe(false);
  });

  it("sends `n` only when it isn't the default", async () => {
    // dall-e-3 rejects any n but 1, and omitting it means 1 everywhere — the
    // same rule the edit and Gemini routes already followed.
    const one = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "x", n: 1 });
    expect(one[0].body).not.toHaveProperty("n");

    vi.unstubAllGlobals();
    const many = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }, { b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "x", n: 2 });
    expect(many[0].body.n).toBe(2);
  });

  it("reads the format off the bytes instead of assuming PNG", async () => {
    // gpt-image-1 takes an output_format, and relays return whatever their
    // upstream produced — a JPEG saved as `.png` opens nowhere.
    const jpeg = JPEG_B64;
    mockJson({ data: [{ b64_json: jpeg }] });
    const res = await generateImage(OPENAI, { prompt: "x" });
    expect(res.images[0].mime).toBe("image/jpeg");
  });

  it("accepts base64 delivered in the `url` field", async () => {
    // A common relay habit. Fetching it as a link happens to work in a browser
    // and does not in Tauri's reqwest transport.
    mockJson({ data: [{ url: "data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=" }] });
    const res = await generateImage(OPENAI, { prompt: "x" });
    expect(res.images[0]).toEqual({ dataUrl: "data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=", mime: "image/webp" });
  });

  it("refuses a download that isn't an image", async () => {
    // A relay answering 200 with an HTML error page otherwise lands in the
    // gallery as an unopenable `.png` while the UI reports success.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? new Response(JSON.stringify({ data: [{ url: "https://cdn.example.com/x" }] }), {
              status: 200, headers: { "content-type": "application/json" },
            })
          : new Response("<html>gateway error</html>", {
              status: 200, headers: { "content-type": "text/html" },
            })),
    );
    await expect(generateImage(OPENAI, { prompt: "x" })).rejects.toThrow(/rather than an image/);
  });

  it("keeps the pictures that downloaded, and the usage, when one link of several fails", async () => {
    // Every picture is already paid for; one dead link used to throw away the
    // rest and the usage along with them.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(JSON.stringify({
            data: [{ url: "https://cdn.example.com/ok" }, { url: "https://cdn.example.com/dead" }],
            usage: { input_tokens: 5, output_tokens: 9 },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return String(url).endsWith("/dead")
          ? new Response("gone", { status: 404 })
          : new Response(Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0)), { status: 200, headers: { "content-type": "image/png" } });
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await generateImage(OPENAI, { prompt: "two cats", n: 2 });
    expect(res.images).toHaveLength(1);
    expect(res.usage).toEqual({ inputTokens: 5, outputTokens: 9 });
    warn.mockRestore();
  });

  it("downloads a URL response into bytes rather than storing the link", async () => {
    // Signed URLs expire; a gallery entry pointing at one would rot within the
    // hour, so the adapter must inline the bytes at generation time.
    const png = Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0));
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call++;
        if (call === 1) {
          return new Response(JSON.stringify({ data: [{ url: "https://cdn.example.com/x?sig=1" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      }),
    );
    const res = await generateImage(OPENAI, { prompt: "a cat" });
    expect(call).toBe(2);
    expect(res.images[0].dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(atob(res.images[0].dataUrl.split(",")[1])).toBe(atob(PNG_B64));
  });

  it("surfaces an error delivered inside a 200 body", async () => {
    mockJson({ error: { message: "content policy" } });
    await expect(generateImage(OPENAI, { prompt: "x" })).rejects.toThrow(/content policy/);
  });

  it("throws NoImageError when the response carries no image", async () => {
    mockJson({ data: [] });
    await expect(generateImage(OPENAI, { prompt: "x" })).rejects.toBeInstanceOf(NoImageError);
  });
});

describe("generateImage · Gemini shape", () => {
  it("extracts inlineData and keeps any accompanying text", async () => {
    const calls = mockJson({
      candidates: [{
        content: { parts: [{ text: "here you go" }, { inlineData: { mimeType: "image/webp", data: "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=" } }] },
        finishReason: "STOP",
      }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 1290, cachedContentTokenCount: 0, thoughtsTokenCount: 10 },
    });
    const res = await generateImage(GEMINI, { prompt: "a cat" });
    expect(calls[0].url).toContain(":generateContent");
    expect((calls[0].body.generationConfig as Record<string, unknown>).responseModalities)
      .toEqual(["TEXT", "IMAGE"]);
    expect(res.images[0]).toEqual({ dataUrl: "data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=", mime: "image/webp" });
    expect(res.text).toBe("here you go");
    expect(res.usage).toEqual({ inputTokens: 7, outputTokens: 1300, cachedTokens: 0 });
  });

  it("types inlineData by its bytes when the declared mime lies", async () => {
    // hk.chenmoai.com `[R]gemini-3.1-flash-image-preview` (2026-09): mimeType
    // says image/png over JPEG bytes — saved as .png the file lies about itself.
    mockJson({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: JPEG_B64 } }] } }] });
    const res = await generateImage(GEMINI, { prompt: "a cat" });
    expect(res.images[0]).toEqual({ dataUrl: `data:image/jpeg;base64,${JPEG_B64}`, mime: "image/jpeg" });
  });

  it("reports a blocked prompt as a safety refusal", async () => {
    mockJson({ promptFeedback: { blockReason: "SAFETY" } });
    await expect(generateImage(GEMINI, { prompt: "x" })).rejects.toThrow(/SAFETY/);
  });

  it("names the finish reason when a candidate came back imageless", async () => {
    mockJson({ candidates: [{ content: { parts: [] }, finishReason: "IMAGE_SAFETY" }] });
    await expect(generateImage(GEMINI, { prompt: "x" })).rejects.toThrow(/IMAGE_SAFETY/);
  });

  it("ignores thought parts so thought prose and preview images never leak into output", async () => {
    mockJson({
      candidates: [{
        content: {
          parts: [
            { thought: true, text: "internal reasoning" },
            { thought: true, inlineData: { mimeType: "image/png", data: PNG_B64 } },
            { text: "final caption" },
            { inlineData: { mimeType: "image/jpeg", data: JPEG_B64 } },
          ],
        },
        finishReason: "STOP",
      }],
    });
    const res = await generateImage(GEMINI, { prompt: "a cat" });
    expect(res.images).toEqual([{ dataUrl: `data:image/jpeg;base64,${JPEG_B64}`, mime: "image/jpeg" }]);
    expect(res.text).toBe("final caption");
  });

  it("fans out Nano Banana 3 n > 1 into parallel single-candidate requests and aggregates usage", async () => {
    const calls = mockJson({
      candidates: [{
        content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: JPEG_B64 } }] },
        finishReason: "STOP",
      }],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 1120,
        thoughtsTokenCount: 300,
        candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
      },
    });
    const res = await generateImage({ ...GEMINI, modelId: "gemini-nano-banana-3", dialect: "nanobanana-3" }, {
      prompt: "two cats",
      n: 2,
      imageSize: "1K",
    });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect((c.body.generationConfig as Record<string, unknown>).candidateCount).toBeUndefined();
    }
    expect(res.images).toHaveLength(2);
    expect(res.usage).toEqual({ inputTokens: 20, outputTokens: 2840 });
    expect(res.evidence?.requests).toBe(2);
    expect(res.evidence?.generatedImages).toBe(2);
    expect(res.evidence?.modalities?.image).toEqual({ outputTokens: 2240 });
  });
});

describe("generateImage · chat route", () => {
  // newAPI-style relays serve non-Imagen image models here; their
  // /images/generations answers "only imagen models are supported".
  const RELAY = { ...OPENAI, standard: "openai_compat" as const, route: "chat" as const };

  it("posts to /chat/completions instead of the images endpoint", async () => {
    const calls = mockJson({
      choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" } }] } }],
    });
    const res = await generateImage(RELAY, { prompt: "a cat" });
    expect(calls[0].url).toBe("https://api.example.com/v1/chat/completions");
    expect(calls[0].body.model).toBe("img-1");
    expect(res.images[0].dataUrl).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==");
  });

  it("pulls the image out of markdown in the message text", async () => {
    mockJson({
      choices: [{ message: { content: "画好了：\n![img](data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=)" } }],
    });
    const res = await generateImage(RELAY, { prompt: "a cat" });
    expect(res.images[0].mime).toBe("image/webp");
    // The prose around the image survives as commentary, without the markdown.
    expect(res.text).toBe("画好了：");
  });

  it("reads a multimodal content array", async () => {
    mockJson({
      choices: [{ message: { content: [
        { type: "text", text: "done" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" } },
      ] } }],
    });
    const res = await generateImage(RELAY, { prompt: "a cat" });
    expect(res.images).toHaveLength(1);
    expect(res.text).toBe("done");
  });

  it("quotes the model's own words when it replied in text only", async () => {
    // The usual symptom of a text model configured as an image model.
    mockJson({ choices: [{ message: { content: "I cannot generate images." } }] });
    await expect(generateImage(RELAY, { prompt: "x" }))
      .rejects.toThrow(/I cannot generate images/);
  });

  it("sends the prompt as a one-part array even without input images", async () => {
    // hk.chenmoai.com `[R]gpt-image-2` (2026-09): a string `content` gets
    // `400 images[0] must be an http/https URL or image data URI`; the array works.
    const calls = mockJson({ choices: [{ message: { images: [{ b64_json: PNG_B64 }] } }] });
    await generateImage(RELAY, { prompt: "a cat" });
    const content = (calls[0].body.messages as { content: unknown }[])[0].content;
    expect(content).toEqual([{ type: "text", text: "a cat" }]);
  });

  it("reads images[].b64_json, typing it by its bytes", async () => {
    mockJson({ choices: [{ message: { images: [{ b64_json: JPEG_B64 }] } }] });
    const res = await generateImage(RELAY, { prompt: "a cat" });
    expect(res.images).toEqual([{ dataUrl: `data:image/jpeg;base64,${JPEG_B64}`, mime: "image/jpeg" }]);
  });

  it("dedupes one picture delivered in three fields at once", async () => {
    // hk.chenmoai.com `[R]gpt-image-2`: `content`, `images[0].b64_json` and
    // `image_b64_json` are the same bare base64 string.
    mockJson({
      choices: [{ message: { role: "assistant", content: PNG_B64, images: [{ b64_json: PNG_B64 }], image_b64_json: PNG_B64 } }],
      usage: { prompt_tokens: 14, completion_tokens: 1756, prompt_tokens_details: { cached_tokens: 3 } },
    });
    const res = await generateImage(RELAY, { prompt: "a cat" });
    expect(res.images).toHaveLength(1);
    expect(res.images[0].mime).toBe("image/png");
    // The base64 must not survive as "commentary".
    expect(res.text).toBeUndefined();
    expect(res.usage).toEqual({ inputTokens: 14, outputTokens: 1756, cachedTokens: 3 });
  });

  it("treats a bare link as the picture and downloads it", async () => {
    // The same relay answers an *edit* with nothing but a signed S3 URL.
    const link = "https://signed.example.com/images/abc?X-Amz-Expires=86400";
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith("/chat/completions")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: `${link}\n` } }] }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(Uint8Array.from(atob(JPEG_B64), (c) => c.charCodeAt(0)), {
        status: 200, headers: { "content-type": "image/png" },
      });
    }));
    const res = await generateImage(RELAY, { prompt: "make it green", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] });
    expect(calls[1]).toBe(link);
    expect(res.images).toHaveLength(1);
    // The link's content-type said PNG; the bytes are JPEG, and the bytes win.
    expect(res.images[0].mime).toBe("image/jpeg");
    expect(res.text).toBeUndefined();
  });

  it("still quotes short prose rather than mistaking it for base64", async () => {
    mockJson({ choices: [{ message: { content: "Done, here is your apple." } }] });
    await expect(generateImage(RELAY, { prompt: "x" })).rejects.toThrow(/here is your apple/);
  });

  it("is only taken when declared — openai_compat defaults to the images API", async () => {
    const calls = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage({ ...OPENAI, standard: "openai_compat" }, { prompt: "x" });
    expect(calls[0].url).toBe("https://api.example.com/v1/images/generations");
  });
});

describe("generateImage · aspect ratio", () => {
  it("sends the ratio to Gemini, which has no size parameter", async () => {
    const calls = mockJson({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" } }] } }],
    });
    await generateImage(GEMINI, { prompt: "x", aspect: "9:16", size: "1024x1024" });
    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    expect(cfg.imageConfig).toEqual({ aspectRatio: "9:16" });
    expect(calls[0].body).not.toHaveProperty("size");
  });

  it("sends the resolution tier as imageConfig.imageSize alongside the ratio", async () => {
    const calls = mockJson({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" } }] } }],
    });
    await generateImage(GEMINI, { prompt: "x", aspect: "16:9", imageSize: "2K" });
    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    expect(cfg.imageConfig).toEqual({ aspectRatio: "16:9", imageSize: "2K" });
  });

  it("omits imageConfig entirely when neither field is set", async () => {
    const calls = mockJson({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" } }] } }],
    });
    await generateImage(GEMINI, { prompt: "x" });
    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    expect(cfg).not.toHaveProperty("imageConfig");
  });
});

describe("generateImage · quality tier", () => {
  it("sends `quality` on the OpenAI route only when set", async () => {
    let calls = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "x", quality: "high" });
    expect(calls[0].body.quality).toBe("high");

    calls = mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "x" });
    expect(calls[0].body).not.toHaveProperty("quality");
  });
});

describe("generateImage · editing", () => {
  const SOURCE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==";

  /** Stub fetch for a multipart request, capturing the parsed form. */
  function mockMultipart(payload: unknown) {
    const calls: { url: string; form: FormData; contentType: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url: String(url),
          form: init.body as FormData,
          contentType: new Headers(init.headers).get("content-type"),
        });
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    return calls;
  }

  it("uploads to /images/edits as multipart, without setting Content-Type", async () => {
    // The header must come from the webview's FormData serialization, boundary
    // included — declaring it by hand breaks every such request. See
    // docs/feature/image-generation-plan.md §2.3.
    const calls = mockMultipart({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "make it blue", images: [SOURCE] });

    expect(calls[0].url).toBe("https://api.example.com/v1/images/edits");
    expect(calls[0].contentType).toBeNull();
    const form = calls[0].form;
    expect(form.get("prompt")).toBe("make it blue");
    expect(form.get("model")).toBe("img-1");
    expect(form.get("image")).toBeInstanceOf(Blob);
  });

  it("retries a rejected edit size with the closest documented preset", async () => {
    // gpt-image-2 edits get the same computed sizes generations do; an
    // endpoint that enforces the documented presets answers 400 (unbilled),
    // and the one retry falls back to the nearest preset ratio.
    const calls: { form: FormData }[] = [];
    let first = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        calls.push({ form: init.body as FormData });
        if (first) {
          first = false;
          return new Response(
            JSON.stringify({ error: { message: "Invalid value for size", param: "size" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const res = await generateImage(OPENAI, { prompt: "recompose", images: [SOURCE], size: "1440x2160" });
    expect(calls).toHaveLength(2);
    expect(calls[0].form.get("size")).toBe("1440x2160");
    expect(calls[1].form.get("size")).toBe("1024x1536");
    expect(res.images).toHaveLength(1);
  });

  it("drops size on the retry when the rejected size already was a preset", async () => {
    const calls: { form: FormData }[] = [];
    let first = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        calls.push({ form: init.body as FormData });
        if (first) {
          first = false;
          return new Response(
            JSON.stringify({ error: { message: "size is not supported", param: "size" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await generateImage(OPENAI, { prompt: "x", images: [SOURCE], size: "1024x1536" });
    expect(calls).toHaveLength(2);
    expect(calls[1].form.get("size")).toBeNull();
  });

  it("does not size-retry an error about something else", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: { message: "image file size exceeds the limit", param: "image" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        )),
    );
    await expect(
      generateImage(OPENAI, { prompt: "x", images: [SOURCE], size: "1440x2160" }),
    ).rejects.toThrow(/file size exceeds/);
  });

  it("switches to the plural field name for several inputs", async () => {
    // `image` for one, `image[]` for many — older endpoints only know the
    // singular form, so sending the plural always would break them.
    const calls = mockMultipart({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "blend", images: [SOURCE, SOURCE] });
    expect(calls[0].form.getAll("image[]")).toHaveLength(2);
    expect(calls[0].form.get("image")).toBeNull();
  });

  it("sends the mask when one is given", async () => {
    const calls = mockMultipart({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
    await generateImage(OPENAI, { prompt: "repaint", images: [SOURCE], mask: SOURCE });
    expect(calls[0].form.get("mask")).toBeInstanceOf(Blob);
  });

  it("keeps Gemini on one endpoint, with the source image inline", async () => {
    const calls = mockJson({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" } }] } }],
    });
    await generateImage(GEMINI, { prompt: "make it blue", images: [SOURCE] });
    expect(calls[0].url).toContain(":generateContent");
    const parts = (calls[0].body.contents as { parts: Record<string, unknown>[] }[])[0].parts;
    expect(parts).toHaveLength(2);
    expect(parts[1]).toHaveProperty("inlineData");
  });

  it("sends a chat-route edit as a multimodal message", async () => {
    const calls = mockJson({
      choices: [{ message: { images: [{ image_url: { url: SOURCE } }] } }],
    });
    await generateImage(
      { ...OPENAI, standard: "openai_compat", route: "chat" },
      { prompt: "make it blue", images: [SOURCE] },
    );
    const content = (calls[0].body.messages as { content: Record<string, unknown>[] }[])[0].content;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]).toEqual({ type: "text", text: "make it blue" });
    expect(content[1]).toEqual({ type: "image_url", image_url: { url: SOURCE } });
  });
});

describe("generateImage · dashscope route", () => {
  // Qwen/Wan image models speak DashScope's native protocol at /api/v1 — the
  // provider row stores the compatible-mode base the text side uses, and the
  // route derives the native base from it.
  const DASHSCOPE = {
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: "k",
    standard: "openai_compat" as const,
    modelId: "qwen-image-3.0",
    route: "dashscope" as const,
  };
  const NATIVE = "https://dashscope.aliyuncs.com/api/v1";
  const IMAGE_PART = { image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" };

  /** Like mockJson, but keeps the request headers too. */
  function mockDashscope(payload: unknown, status = 200) {
    const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
        return new Response(JSON.stringify(payload), {
          status,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    return calls;
  }

  it("derives the native base from whatever the author configured", () => {
    expect(dashscopeNativeBase("https://dashscope.aliyuncs.com/compatible-mode/v1")).toBe(NATIVE);
    expect(dashscopeNativeBase("https://dashscope-intl.aliyuncs.com/compatible-mode/v1/")).toBe(
      "https://dashscope-intl.aliyuncs.com/api/v1",
    );
    // Already native, or a bare host: pass through rather than doubling up.
    expect(dashscopeNativeBase(NATIVE)).toBe(NATIVE);
    expect(dashscopeNativeBase("https://dashscope.aliyuncs.com")).toBe(NATIVE);
  });

  // 百炼's new host, from each route a channel on it can hand over: the Chat
  // route's base and the native route's own (dashscope-native-plan.md §2).
  it("derives it on the new host too, from the Chat route or the native one", () => {
    const channel = normalizeChannel({
      id: "p", name: "百炼", baseUrl: "", apiStandard: "openai_compat", createdAt: 0,
      platform: "dashscope", host: platformOrigin("dashscope"), endpoints: newChannelEndpoints("dashscope"),
    });
    for (const family of ["openai", "dashscope"] as const) {
      expect(dashscopeNativeBase(routeProvider(channel, family)!.baseUrl)).toBe("https://maas.qianwenaiapi.com/api/v1");
    }
  });

  it("posts the native body to multimodal-generation with Bearer auth", async () => {
    const calls = mockDashscope({
      output: { choices: [{ message: { content: [IMAGE_PART] } }] },
    });
    const res = await generateImage(DASHSCOPE, {
      prompt: "a cat",
      size: "1024x1024",
      extraBody: { watermark: false },
    });

    expect(calls[0].url).toBe(`${NATIVE}/services/aigc/multimodal-generation/generation`);
    expect(calls[0].headers.get("authorization")).toBe("Bearer k");
    expect(calls[0].body.model).toBe("qwen-image-3.0");
    const input = calls[0].body.input as { messages: { role: string; content: unknown[] }[] };
    expect(input.messages[0].content).toEqual([{ text: "a cat" }]);
    const params = calls[0].body.parameters as Record<string, unknown>;
    // The size reaches the wire in DashScope's spelling regardless of how the
    // author wrote it, n is ALWAYS explicit — wan2.7's documented default is
    // n = 4, so omitting it would bill four pictures for one — and extraBody
    // lands in `parameters`, DashScope's knob namespace, not the top level.
    expect(params.size).toBe("1024*1024");
    expect(params.n).toBe(1);
    expect(params.watermark).toBe(false);
    expect(res.images[0].dataUrl).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==");
  });

  it("sends an edit as image parts before the instruction, on the same endpoint", async () => {
    const calls = mockDashscope({
      output: { choices: [{ message: { content: [IMAGE_PART] } }] },
    });
    await generateImage(DASHSCOPE, {
      prompt: "make it blue",
      images: ["data:image/png;base64,c3Jj"],
      n: 2,
    });
    const input = calls[0].body.input as { messages: { content: unknown[] }[] };
    expect(input.messages[0].content).toEqual([
      { image: "data:image/png;base64,c3Jj" },
      { text: "make it blue" },
    ]);
    expect((calls[0].body.parameters as Record<string, unknown>).n).toBe(2);
  });

  it("downloads a URL answer immediately — DashScope links die in 24 hours", async () => {
    const png = Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0));
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call++;
        if (call === 1) {
          return new Response(JSON.stringify({
            output: { choices: [{ message: { content: [
              { image: "https://dashscope-result.oss.aliyuncs.com/x.png?Expires=1" },
              { text: "扩写后的提示词" },
            ] } }] },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      }),
    );
    const res = await generateImage(DASHSCOPE, { prompt: "a cat" });
    expect(call).toBe(2);
    expect(res.images[0].dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    // The rewritten prompt survives as commentary, same as revised_prompt does.
    expect(res.text).toBe("扩写后的提示词");
  });

  it("carries a refusal's code so it is not misread as a missing route", async () => {
    // DashScope's errors are top-level {code, message} — DataInspectionFailed
    // is a content-review refusal, and regenerating on it would bill twice.
    mockDashscope({ code: "DataInspectionFailed", message: "inappropriate content" }, 400);
    let caught: unknown;
    try {
      await generateImage(DASHSCOPE, { prompt: "x", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ImageHttpError);
    expect((caught as ImageHttpError).code).toBe("DataInspectionFailed");
    expect((caught as ImageHttpError).message).toMatch(/inappropriate content/);
    expect(isEditUnsupportedError(caught)).toBe(false);
  });

  it("surfaces an error delivered inside a 200 body", async () => {
    mockDashscope({ code: "Throttling", message: "Requests throttled" });
    await expect(generateImage(DASHSCOPE, { prompt: "x" })).rejects.toThrow(/Requests throttled/);
  });

  it("throws NoImageError when the response carries no image", async () => {
    mockDashscope({ output: { choices: [{ message: { content: [{ text: "只有文字" }] } }] } });
    await expect(generateImage(DASHSCOPE, { prompt: "x" })).rejects.toBeInstanceOf(NoImageError);
  });

  describe("async task flow (caps.asyncTask — wan text-to-image)", () => {
    const WAN = { ...DASHSCOPE, modelId: "wan2.7-image", asyncTask: true };

    afterEach(() => vi.useRealTimers());

    it("submits with X-DashScope-Async and polls the task to completion", async () => {
      vi.useFakeTimers();
      const png = Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0));
      const calls: { url: string; headers: Headers; method: string }[] = [];
      let poll = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          calls.push({ url: String(url), headers: new Headers(init?.headers), method: init?.method ?? "GET" });
          const u = String(url);
          if (u.endsWith("/services/aigc/image-generation/generation")) {
            return new Response(JSON.stringify({ output: { task_id: "t1", task_status: "PENDING" } }), {
              status: 200, headers: { "content-type": "application/json" },
            });
          }
          if (u.endsWith("/tasks/t1")) {
            poll++;
            return new Response(JSON.stringify(
              poll === 1
                ? { output: { task_id: "t1", task_status: "RUNNING" } }
                // Wan tasks answer in the results[].url shape, not choices.
                : { output: { task_id: "t1", task_status: "SUCCEEDED", results: [{ url: "https://cdn/x.png" }] } },
            ), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
        }),
      );

      const pending = generateImage(WAN, { prompt: "a cat" });
      // Swallow a rejection that fires while timers are still being advanced.
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_000); // → poll 1: RUNNING
      await vi.advanceTimersByTimeAsync(3_000); // → poll 2: SUCCEEDED → download
      const res = await pending;

      expect(calls[0].url).toBe(`${NATIVE}/services/aigc/image-generation/generation`);
      expect(calls[0].method).toBe("POST");
      expect(calls[0].headers.get("x-dashscope-async")).toBe("enable");
      expect(calls[1].url).toBe(`${NATIVE}/tasks/t1`);
      expect(res.images[0].dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    });

    it("轮询时报出进度：排队 / 生成，各带已等多久和放弃上限", async () => {
      // 批准之后这次工具调用就停在审批的 promise 里了，日志上只剩一个 running
      // 的工具步——那和端点挂了长得一模一样。上限是有用的那一半：把「是不是卡了」
      // 变成「它还有八分钟」。
      vi.useFakeTimers();
      const png = Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0));
      let poll = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const u = String(url);
          if (u.endsWith("/services/aigc/image-generation/generation")) {
            return new Response(JSON.stringify({ output: { task_id: "t1", task_status: "PENDING" } }), {
              status: 200, headers: { "content-type": "application/json" },
            });
          }
          if (u.endsWith("/tasks/t1")) {
            poll++;
            const output =
              poll === 1
                ? { task_id: "t1", task_status: "PENDING" }
                : poll === 2
                  ? { task_id: "t1", task_status: "RUNNING" }
                  : { task_id: "t1", task_status: "SUCCEEDED", results: [{ url: "https://cdn/x.png" }] };
            return new Response(JSON.stringify({ output }), {
              status: 200, headers: { "content-type": "application/json" },
            });
          }
          return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
        }),
      );

      const seen: ImageProgress[] = [];
      const pending = generateImage(WAN, { prompt: "a cat", onProgress: (p) => seen.push(p) });
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(3_000);
      await pending;

      // 成功的那一次不报——那一刻等待结束了，说话的是结果。
      expect(seen.map((p) => p.phase)).toEqual(["queued", "running"]);
      expect(seen.map((p) => p.polls)).toEqual([1, 2]);
      expect(seen[1].elapsedMs).toBeGreaterThan(seen[0].elapsedMs);
      expect(seen[0].timeoutMs).toBe(600_000);
    });

    it("同步路由一次都不报——一个请求没有中间状态可言", async () => {
      // 那种「先动起来再说」的假进度条正是这里要避免的：一条 tick 就是一句
      // 「我知道进展」，而同步路由在发出去和答回来之间什么都不知道。
      mockJson({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==" }] });
      const seen: ImageProgress[] = [];
      await generateImage(OPENAI, { prompt: "x", onProgress: (p) => seen.push(p) });
      expect(seen).toEqual([]);
    });

    it("reports a failed task with its own error message", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          String(url).endsWith("/tasks/t1")
            ? new Response(JSON.stringify({
                output: { task_id: "t1", task_status: "FAILED", code: "InvalidParameter", message: "size out of range" },
              }), { status: 200, headers: { "content-type": "application/json" } })
            : new Response(JSON.stringify({ output: { task_id: "t1", task_status: "PENDING" } }), {
                status: 200, headers: { "content-type": "application/json" },
              })),
      );
      const pending = generateImage(WAN, { prompt: "x" });
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).rejects.toThrow(/size out of range/);
    });

    it("stops polling the moment the caller aborts", async () => {
      vi.useFakeTimers();
      const ctrl = new AbortController();
      const fetchMock = vi.fn(async (url: string) =>
        String(url).endsWith("/tasks/t1")
          ? new Response(JSON.stringify({ output: { task_id: "t1", task_status: "RUNNING" } }), {
              status: 200, headers: { "content-type": "application/json" },
            })
          : new Response(JSON.stringify({ output: { task_id: "t1", task_status: "PENDING" } }), {
              status: 200, headers: { "content-type": "application/json" },
            }));
      vi.stubGlobal("fetch", fetchMock);

      const pending = generateImage(WAN, { prompt: "x", signal: ctrl.signal });
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_000); // one poll happens
      const pollsBefore = fetchMock.mock.calls.length;
      ctrl.abort(new DOMException("stopped", "AbortError"));
      await expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock.mock.calls.length).toBe(pollsBefore);
    });
  });
});

describe("generateImage · ComfyUI route", () => {
  // 一张最小 txt2img 工作流：KSampler 连着正/负 CLIPTextEncode 和 latent。
  const WORKFLOW = {
    "3": {
      class_type: "KSampler",
      inputs: { seed: 5, positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] },
    },
    "5": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: "old" } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "bad hands" } },
    "9": { class_type: "SaveImage", inputs: { images: ["8", 0] } },
  };

  const COMFY = {
    baseUrl: "http://127.0.0.1:8188",
    apiKey: "",
    standard: "openai_compat" as const,
    modelId: "sdxl-portrait",
    route: "comfyui" as const,
    comfy: { workflow: JSON.stringify(WORKFLOW) },
  };

  const png = Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0));

  afterEach(() => vi.useRealTimers());

  /** submit → history(挂起 N 次) → history(完成) → view 的整条链路。 */
  function mockComfy(entry: unknown, pendingPolls = 1) {
    const calls: { url: string; method: string; body?: Record<string, unknown>; form?: FormData }[] = [];
    let polls = 0;
    let uploads = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      calls.push({
        url: u,
        method: init?.method ?? "GET",
        // multipart 上传的 body 是 FormData，不能当 JSON 解析。
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        form: init?.body instanceof FormData ? init.body : undefined,
      });
      if (u.endsWith("/upload/image")) {
        uploads++;
        return new Response(JSON.stringify({ name: `up-${uploads}.png`, subfolder: "" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (u.endsWith("/prompt")) {
        return new Response(JSON.stringify({ prompt_id: "p1", number: 0 }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/history/p1")) {
        polls++;
        // 完成前 history 是 {}——条目缺席即"仍在跑"。
        return new Response(JSON.stringify(polls <= pendingPolls ? {} : { p1: entry }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/view")) {
        return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }));
    return calls;
  }

  it("injects the prompt into the graph, polls history and fetches the files", async () => {
    vi.useFakeTimers();
    const calls = mockComfy({
      status: { status_str: "success", completed: true },
      outputs: { "9": { images: [{ filename: "ComfyUI_0001.png", subfolder: "", type: "output" }] } },
    });

    const pending = generateImage(COMFY, { prompt: "a cat", size: "832x1216", n: 2, extraBody: { seed: 42 } });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000); // → poll 1: 还没好
    await vi.advanceTimersByTimeAsync(1_000); // → poll 2: 完成 → view
    const res = await pending;

    expect(calls[0].url).toBe("http://127.0.0.1:8188/prompt");
    const graph = calls[0].body!.prompt as typeof WORKFLOW;
    expect(graph["6"].inputs.text).toBe("a cat");
    expect(graph["7"].inputs.text).toBe("bad hands"); // 模板负面原样照发
    expect(graph["3"].inputs.seed).toBe(42);           // extraBody.seed 显式覆盖
    expect(graph["5"].inputs).toMatchObject({ width: 832, height: 1216, batch_size: 2 });
    expect(calls[calls.length - 1].url).toContain("/view?filename=ComfyUI_0001.png");
    expect(res.images[0].dataUrl.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("randomizes the seed when none is given — an unchanged graph re-executes nothing", async () => {
    vi.useFakeTimers();
    const calls = mockComfy({
      status: { status_str: "success", completed: true },
      outputs: { "9": { images: [{ filename: "x.png", subfolder: "", type: "output" }] } },
    }, 0);
    const pending = generateImage(COMFY, { prompt: "x" });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    const graph = calls[0].body!.prompt as typeof WORKFLOW;
    expect(typeof graph["3"].inputs.seed).toBe("number");
    expect(graph["3"].inputs.seed).not.toBe(5); // 1/2^32 的碰撞概率可以接受
  });

  it("keeps only SaveImage outputs when preview temps are present", async () => {
    vi.useFakeTimers();
    const calls = mockComfy({
      status: { status_str: "success", completed: true },
      outputs: {
        "8": { images: [{ filename: "preview.png", subfolder: "", type: "temp" }] },
        "9": { images: [{ filename: "final.png", subfolder: "sub", type: "output" }] },
      },
    }, 0);
    const pending = generateImage(COMFY, { prompt: "x" });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await pending;
    expect(res.images).toHaveLength(1);
    const view = calls.find((c) => c.url.includes("/view"))!;
    expect(view.url).toContain("filename=final.png");
    expect(view.url).toContain("subfolder=sub");
  });

  it("surfaces a run's execution_error with the failing node named", async () => {
    vi.useFakeTimers();
    mockComfy({
      status: {
        status_str: "error", completed: false,
        messages: [["execution_start", {}], ["execution_error", {
          node_id: "4", node_type: "CheckpointLoaderSimple",
          exception_message: "Model not found: sdxl.safetensors",
        }]],
      },
    }, 0);
    const pending = generateImage(COMFY, { prompt: "x" });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).rejects.toThrow(/CheckpointLoaderSimple: Model not found/);
  });

  it("passes a submit rejection (node_errors) through verbatim", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: { type: "invalid_prompt", message: "Cannot execute because a node is missing" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    )));
    await expect(generateImage(COMFY, { prompt: "x" })).rejects.toThrow(/node is missing/);
  });

  it("uploads input images and fills the LoadImage slot, negative included", async () => {
    vi.useFakeTimers();
    const wf = {
      ...WORKFLOW,
      "10": { class_type: "LoadImage", inputs: { image: "default.png" } },
    };
    const conn = { ...COMFY, comfy: { workflow: JSON.stringify(wf) } };
    const calls = mockComfy({
      status: { status_str: "success", completed: true },
      outputs: { "9": { images: [{ filename: "x.png", subfolder: "", type: "output" }] } },
    }, 0);

    const pending = generateImage(conn, {
      prompt: "a cat", negative: "blurry", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="],
    });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await pending;

    const upload = calls.find((c) => c.url.endsWith("/upload/image"))!;
    expect(upload.method).toBe("POST");
    expect(upload.form).toBeInstanceOf(FormData); // multipart，绝不能手动设 Content-Type
    const submit = calls.find((c) => c.url.endsWith("/prompt"))!;
    const graph = submit.body!.prompt as typeof wf;
    expect(graph["10"].inputs.image).toBe("up-1.png");
    expect(graph["7"].inputs.text).toBe("blurry");   // 负面进负面节点
    expect(graph["6"].inputs.text).toBe("a cat");    // 正面里没有 "Avoid:"
    expect(res.images).toHaveLength(1);
  });

  it("refuses input images when the workflow has no LoadImage slot — before any upload", async () => {
    const calls = mockComfy({}, 0);
    await expect(
      generateImage(COMFY, { prompt: "x", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] }),
    ).rejects.toThrow(/no LoadImage node/);
    expect(calls.some((c) => c.url.endsWith("/upload/image"))).toBe(false);
  });

  it("refuses more images than the workflow has slots", async () => {
    const wf = { ...WORKFLOW, "10": { class_type: "LoadImage", inputs: { image: "d.png" } } };
    const conn = { ...COMFY, comfy: { workflow: JSON.stringify(wf) } };
    mockComfy({}, 0);
    await expect(
      generateImage(conn, { prompt: "x", images: ["data:a;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==", "data:a;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] }),
    ).rejects.toThrow(/1 image input/);
  });

  it("refuses to run without an imported workflow", async () => {
    await expect(
      generateImage({ ...COMFY, comfy: undefined }, { prompt: "x" }),
    ).rejects.toThrow(/no ComfyUI workflow/);
  });

  it("cancels the queued job when the caller aborts", async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const calls = mockComfy({}, 99);
    const pending = generateImage(COMFY, { prompt: "x", signal: ctrl.signal });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    ctrl.abort(new DOMException("stopped", "AbortError"));
    await expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    const cancel = calls.find((c) => c.url.endsWith("/queue") && c.method === "POST");
    expect(cancel?.body).toEqual({ delete: ["p1"] });
  });
});

describe("generateImage · ark route (火山方舟 Seedream)", () => {
  // The plan base; pay-as-you-go is the same with /api/v3.
  const ARK = {
    baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
    apiKey: "k",
    standard: "openai_compat" as const,
    modelId: "doubao-seedream-5.0-lite",
    route: "ark" as const,
  };

  it("posts Seedream's body to {base}/images/generations with the watermark off", async () => {
    const calls = mockJson({ data: [{ b64_json: PNG_B64, size: "2048x2048" }] });
    const res = await generateImage(ARK, { prompt: "a cat", size: "2K" });
    expect(calls[0].url).toBe("https://ark.cn-beijing.volces.com/api/plan/v3/images/generations");
    // Upstream stamps 「AI 生成」 unless told not to, and bills the same.
    expect(calls[0].body.watermark).toBe(false);
    expect(calls[0].body.response_format).toBe("b64_json");
    expect(calls[0].body.size).toBe("2K");
    // No `n` (not a Seedream field) and no group mode (5.0 pro 400s on it).
    expect(calls[0].body).not.toHaveProperty("n");
    expect(calls[0].body).not.toHaveProperty("sequential_image_generation");
    expect(res.images).toHaveLength(1);
    expect(res.images[0].mime).toBe("image/png");
  });

  it("asks for transparency as the pair the endpoint insists on, only when told to", async () => {
    const plain = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage(ARK, { prompt: "edit", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] });
    expect(plain[0].body).not.toHaveProperty("background");
    expect(plain[0].body).not.toHaveProperty("output_format");

    vi.unstubAllGlobals();
    const kept = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage(ARK, { prompt: "edit", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="], transparentBackground: true });
    // Transparent output with jpeg is a 400, so both or neither.
    expect(kept[0].body.background).toBe("transparent");
    expect(kept[0].body.output_format).toBe("png");
  });

  it("ignores transparentBackground on a route with no such field", async () => {
    const calls = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage({ ...ARK, route: "images-api" }, { prompt: "a cat", transparentBackground: true });
    expect(calls[0].body).not.toHaveProperty("background");
  });

  /** A fetch that answers each call from the list in turn, recording the bodies. */
  function mockSequence(answers: { status: number; payload: unknown }[]) {
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      const a = answers[Math.min(calls.length - 1, answers.length - 1)];
      return new Response(JSON.stringify(a.payload), { status: a.status, headers: { "content-type": "application/json" } });
    }));
    return calls;
  }

  it("retries once without the pair when the PNG has an alpha channel but nothing transparent in it", async () => {
    // Measured wording (2026-09-23). The header said "may be transparent";
    // the endpoint decoded it and said no — before drawing, so for free.
    const calls = mockSequence([
      { status: 400, payload: { error: { code: "InvalidParameter", param: "image", message: "The parameter `image` specified in the request are not valid: transparent background requires a PNG input with at least one transparent pixel." } } },
      { status: 200, payload: { data: [{ b64_json: PNG_B64 }] } },
    ]);
    const res = await generateImage(ARK, { prompt: "edit", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="], transparentBackground: true });
    expect(calls).toHaveLength(2);
    expect(calls[0].background).toBe("transparent");
    expect(calls[1]).not.toHaveProperty("background");
    expect(calls[1]).not.toHaveProperty("output_format");
    expect(res.images).toHaveLength(1);
  });

  it("does not retry any other 400 of a transparent request", async () => {
    const calls = mockSequence([
      { status: 400, payload: { error: { code: "InvalidParameter", param: "background", message: "The parameter `background` specified in the request are not valid: transparent background requires exactly one input image." } } },
    ]);
    await expect(generateImage(ARK, { prompt: "edit", images: ["a", "b"], transparentBackground: true })).rejects.toBeInstanceOf(ImageHttpError);
    expect(calls).toHaveLength(1);
  });

  it("lets extraBody turn the watermark back on", async () => {
    const calls = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage(ARK, { prompt: "a cat", extraBody: { watermark: true } });
    expect(calls[0].body.watermark).toBe(true);
  });

  it("sends references as a JSON `image` field — one as a string, several as an array, mime lowercased", async () => {
    const one = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage(ARK, { prompt: "edit", images: ["data:image/PNG;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] });
    expect(one[0].body.image).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==");

    vi.unstubAllGlobals();
    const two = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage(ARK, { prompt: "edit", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==", "data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] });
    expect(two[0].body.image).toEqual(["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==", "data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="]);
    // Still the generations path — Seedream has no /images/edits.
    expect(two[0].url).toMatch(/\/images\/generations$/);
  });

  it("turns n candidates into n single-picture requests", async () => {
    const calls = mockJson({ data: [{ b64_json: PNG_B64 }] });
    const res = await generateImage(ARK, { prompt: "a cat", n: 3 });
    expect(calls).toHaveLength(3);
    expect(res.images).toHaveLength(3);
    for (const c of calls) expect(c.body).not.toHaveProperty("n");
  });

  it("keeps the pictures that came back when one of the requests failed", async () => {
    let i = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (i++ === 0
      ? new Response(JSON.stringify({ error: { code: "InternalServiceError", message: "boom" } }), { status: 500 })
      : new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), { status: 200 }))));
    const res = await generateImage(ARK, { prompt: "a cat", n: 2 });
    expect(res.images).toHaveLength(1);
    expect(res.text).toMatch(/1 of 2/);
  });

  it("keeps the rest of a response when one entry is a moderation refusal", async () => {
    mockJson({ data: [
      { error: { code: "OutputImageSensitiveContentDetected", message: "no" } },
      { b64_json: JPEG_B64 },
    ] });
    const res = await generateImage(ARK, { prompt: "a cat" });
    expect(res.images).toHaveLength(1);
    expect(res.images[0].mime).toBe("image/jpeg");
  });

  it("throws a refusal with its code — never read as 'cannot edit'", async () => {
    mockJson({ data: [{ error: { code: "OutputImageSensitiveContentDetected", message: "no" } }] });
    const err = await generateImage(ARK, { prompt: "a cat", images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="] }).catch((e) => e);
    expect(err).toBeInstanceOf(ImageHttpError);
    expect(err.code).toBe("OutputImageSensitiveContentDetected");
    expect(isEditUnsupportedError(err)).toBe(false);
  });

  it("does not report pixel-derived output_tokens as usage (billing is per picture)", async () => {
    mockJson({ data: [{ b64_json: PNG_B64 }], usage: { generated_images: 1, output_tokens: 16384, total_tokens: 16384 } });
    const res = await generateImage(ARK, { prompt: "a cat" });
    expect(res.usage).toBeUndefined();
  });

  it("derives Ark from a recognized Seedream ID when no route is declared", async () => {
    const calls = mockJson({ data: [{ b64_json: PNG_B64 }] });
    await generateImage({ ...ARK, route: undefined }, { prompt: "a cat" });
    expect(calls[0].body).toHaveProperty("watermark", false);
  });
});

describe("isEditUnsupportedError", () => {
  // Drives the visible fallback to regeneration — a second, separately billed
  // call — so it must fire on a missing route and stay quiet on anything the
  // endpoint actually understood.
  const http = (status: number, body: string) => new ImageHttpError("Image edit error", status, body);

  it("recognises a missing or rejecting endpoint", () => {
    expect(isEditUnsupportedError(http(404, "Not Found"))).toBe(true);
    expect(isEditUnsupportedError(http(405, "method not allowed"))).toBe(true);
    expect(isEditUnsupportedError(http(501, "not implemented"))).toBe(true);
    // Structured, naming the model rather than a field.
    expect(isEditUnsupportedError(http(400, JSON.stringify({
      error: { message: "The model `x` does not exist", code: "model_not_found" },
    })))).toBe(true);
    expect(isEditUnsupportedError(http(400, JSON.stringify({
      error: { message: "unsupported model for this endpoint", param: "model" },
    })))).toBe(true);
    // Unstructured relay text, explicitly about editing.
    expect(isEditUnsupportedError(http(400, "this model does not support image editing"))).toBe(true);
    expect(isEditUnsupportedError(http(400, "editing is not supported for this model"))).toBe(true);
    expect(isEditUnsupportedError(http(400, "only imagen models are supported"))).toBe(true);
  });

  it("never reads an error from an accepted task as a missing route", () => {
    // A 404 while polling is the task gone, not the endpoint — regenerating
    // would bill a second picture for it.
    expect(isEditUnsupportedError(new ImageHttpError("Image task error", 404, "Not Found", "task"))).toBe(false);
    expect(isEditUnsupportedError(new ImageHttpError("Image task error", 200, "edit not supported", "task"))).toBe(false);
  });

  it("leaves a genuine refusal alone", () => {
    expect(isEditUnsupportedError(http(400, "your prompt was rejected by the safety system"))).toBe(false);
    expect(isEditUnsupportedError(http(429, "rate limit exceeded"))).toBe(false);
    expect(isEditUnsupportedError(http(401, "invalid api key"))).toBe(false);
  });

  it("does not read an ordinary parameter error as a missing route", () => {
    // OpenAI's standard wording hits three of the old regexes at once, so a
    // fixable request error triggered a second full-price generation and the
    // author was handed a picture marked "degraded" instead of an explanation.
    expect(isEditUnsupportedError(http(400, JSON.stringify({
      error: {
        message: "Unsupported parameter: 'response_format' is not supported with this model.",
        type: "invalid_request_error",
        param: "response_format",
        code: "unsupported_parameter",
      },
    })))).toBe(false);
    // …and the same in plain text, from a relay that returns no error object.
    expect(isEditUnsupportedError(http(400, "Unsupported parameter: 'mask' is not supported."))).toBe(false);
  });

  it("never treats the model's own words as evidence about the route", () => {
    // NoImageError embeds up to 200 characters of whatever the model said.
    expect(isEditUnsupportedError(new NoImageError("I don't support image editing"))).toBe(false);
    // Nor does an error from somewhere else entirely.
    expect(isEditUnsupportedError(new Error("editing is not supported"))).toBe(false);
  });
});


describe("manual image family on relay aliases", () => {
  it("sends Nano Banana 2 through Chat with structured Google parameters", async () => {
    const calls = mockJson({ choices: [{ message: { images: [{ b64_json: PNG_B64 }] } }] });
    const conn = imageConnOf({ modelId: "relay-art-premium", caps: { dialect: "nanobanana-2" } }, {
      baseUrl: OPENAI.baseUrl, apiStandard: "openai_compat",
    }, "k");
    await generateImage(conn, { prompt: "a cat", aspect: "9:16", imageSize: "2K" });
    expect(calls[0].url).toContain("/chat/completions");
    expect(calls[0].body.model).toBe("relay-art-premium");
    expect(calls[0].body.extra_body).toEqual({ google: { image_config: { aspect_ratio: "9:16", image_size: "2K" } } });
  });
  it("keeps an explicit native Gemini endpoint for a renamed Nano Banana model", async () => {
    const calls = mockJson({ candidates: [{ content: { parts: [{ inlineData: { data: PNG_B64 } }] } }] });
    const conn = imageConnOf({ modelId: "relay-art", caps: { dialect: "nanobanana-2", route: "gemini" } }, {
      baseUrl: GEMINI.baseUrl, apiStandard: "openai_compat",
    }, "k");
    await generateImage(conn, { prompt: "a cat", imageSize: "512" });
    expect(calls[0].url).toContain("/models/relay-art:generateContent");
    expect(calls[0].body.generationConfig).toMatchObject({ imageConfig: { imageSize: "512" } });
  });
});
