import { afterEach, describe, expect, it, vi } from "vitest";
import { streamAnthropic } from "../anthropic";
import { streamOpenAI } from "../openai";
import { streamResponses } from "../responses";
import { drainReaderToEof, SSE_EOF_DRAIN_MS } from "../sseDrain";
import type { StreamChunk, StreamOptions } from "../types";

const encoder = new TextEncoder();

interface PullRecorder {
  closed: boolean;
  cancelled: boolean;
  pulls: number;
}

/**
 * Create a Response whose ReadableStream delivers `chunks` one per `pull()`.
 * Terminal SSE events arrive BEFORE `controller.close()`, mirroring real HTTP
 * chunked/HTTP2 framing where EOF arrives in a subsequent read.
 */
function stagedResponse(chunks: string[], holdOpenAfterChunks = false): { response: Response; state: PullRecorder } {
  const state: PullRecorder = { closed: false, cancelled: false, pulls: 0 };
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls++;
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]));
        return;
      }
      if (!holdOpenAfterChunks) {
        state.closed = true;
        controller.close();
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(stream, { status: 200 }), state };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const cases = [
  {
    name: "Anthropic",
    run: streamAnthropic,
    standard: "anthropic_compat" as const,
    chunks: [
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      // Trailing bytes (e.g., extra newline or keep-alive ping) arriving before TCP/chunked EOF.
      `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`,
    ],
  },
  {
    name: "OpenAI Chat",
    run: streamOpenAI,
    standard: "openai_compat" as const,
    chunks: [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "你好" } }] })}\n\n` +
        `data: [DONE]\n\n`,
      `\n`,
    ],
  },
  {
    name: "OpenAI Responses",
    run: streamResponses,
    standard: "openai_responses_compat" as const,
    chunks: [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "你好" })}\n\n` +
        `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
      `\n`,
    ],
  },
];

describe("SSE EOF drain and reader cleanup", () => {
  for (const c of cases) {
    it(`${c.name}: drains to natural EOF after terminal event without cancelling`, async () => {
      const staged = stagedResponse(c.chunks);
      vi.stubGlobal("fetch", vi.fn(async () => staged.response));
      const received: StreamChunk[] = [];
      const opts: StreamOptions = {
        baseUrl: "https://relay.example/v1",
        apiKey: "test-key",
        modelId: "test-model",
        standard: c.standard,
        messages: [{ role: "user", content: "hi" }],
        onChunk: (chunk) => received.push(chunk),
      };

      await c.run(opts);

      expect(staged.state.closed).toBe(true);
      expect(staged.state.cancelled).toBe(false);
      expect(received.filter((x) => "text" in x).map((x) => x.text)).toEqual(["你好"]);
      expect(received.filter((x) => "done" in x)).toHaveLength(1);
    });
  }

  it("ignores trailing content chunks after terminal sentinel and still reaches EOF", async () => {
    const staged = stagedResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "正" } }] })}\n\ndata: [DONE]\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "多余" } }] })}\n\n`,
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => staged.response));
    const received: StreamChunk[] = [];

    await streamOpenAI({
      baseUrl: "https://relay.example/v1",
      apiKey: "test-key",
      modelId: "test-model",
      standard: "openai_compat",
      messages: [{ role: "user", content: "hi" }],
      onChunk: (chunk) => received.push(chunk),
    });

    expect(staged.state.closed).toBe(true);
    expect(staged.state.cancelled).toBe(false);
    expect(received.filter((x) => "text" in x).map((x) => x.text)).toEqual(["正"]);
    expect(received.filter((x) => "done" in x)).toHaveLength(1);
  });

  it("times out cleanly when a stream stalls after message_stop and cancels on cleanup", async () => {
    vi.useFakeTimers();
    const staged = stagedResponse([
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ], true);
    vi.stubGlobal("fetch", vi.fn(async () => staged.response));
    const received: StreamChunk[] = [];

    const run = streamAnthropic({
      baseUrl: "https://relay.example/v1",
      apiKey: "test-key",
      modelId: "test-model",
      standard: "anthropic_compat",
      messages: [{ role: "user", content: "hi" }],
      onChunk: (chunk) => received.push(chunk),
    });

    await vi.advanceTimersByTimeAsync(SSE_EOF_DRAIN_MS + 50);
    await run;

    expect(staged.state.closed).toBe(false);
    expect(staged.state.cancelled).toBe(true);
    expect(received.filter((x) => "done" in x)).toHaveLength(1);
  });

  it("drainReaderToEof returns false without throwing on abort or short timeout", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {},
    });
    const reader = stream.getReader();
    const drained = await drainReaderToEof(reader, { timeoutMs: 20 });
    expect(drained).toBe(false);
    await reader.cancel();
    reader.releaseLock();

    const ctrl = new AbortController();
    ctrl.abort();
    const stream2 = new ReadableStream<Uint8Array>({ start() {} });
    const reader2 = stream2.getReader();
    expect(await drainReaderToEof(reader2, { signal: ctrl.signal })).toBe(false);
    await reader2.cancel();
    reader2.releaseLock();
  });

  it("cancels and releases the reader when Anthropic returns an in-band SSE error", async () => {
    const staged = stagedResponse([
      `data: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`,
    ], true);
    vi.stubGlobal("fetch", vi.fn(async () => staged.response));

    await expect(
      streamAnthropic({
        baseUrl: "https://relay.example/v1",
        apiKey: "test-key",
        modelId: "test-model",
        standard: "anthropic_compat",
        messages: [{ role: "user", content: "hi" }],
        onChunk: () => {},
      }),
    ).rejects.toThrow(/Overloaded/);

    expect(staged.state.cancelled).toBe(true);
  });
});
