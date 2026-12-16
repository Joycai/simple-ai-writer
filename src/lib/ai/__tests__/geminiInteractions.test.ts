import { afterEach, describe, expect, it, vi } from "vitest";
import { streamCompletion } from "../index";
import { toInteractionsInput } from "../geminiInteractions";
import { defaultSafetySettings } from "../safety";
import { geminiInteractionsServerTools } from "../serverTools";
import type { StreamChunk, StreamMessage } from "../types";

const BASE = "https://generativelanguage.googleapis.com/v1beta";

function sseResponse(...events: Record<string, unknown>[]): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(payload, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => vi.unstubAllGlobals());

describe("toInteractionsInput", () => {
  it("extracts system_instruction and converts user, model, and tool messages into stateless steps", () => {
    const messages: StreamMessage[] = [
      { role: "system", content: "System A" },
      { role: "system", content: "System B" },
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } },
          { type: "file", file: { filename: "doc.pdf", file_data: "data:application/pdf;base64,BBBB" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.md"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "hello" },
      { role: "assistant", content: "Done." },
    ];

    const { systemInstruction, input } = toInteractionsInput(messages, "gemini-3-flash-preview");
    expect(systemInstruction).toBe("System A\n\nSystem B");
    expect(input).toEqual([
      {
        type: "user_input",
        content: [
          { type: "text", text: "Look at this" },
          { type: "image", mime_type: "image/png", data: "AAAA", resolution: "high" },
          { type: "document", mime_type: "application/pdf", data: "BBBB" },
        ],
      },
      { type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a.md" } },
      { type: "function_result", call_id: "call_1", name: "read_file", result: [{ type: "text", text: "hello" }] },
      { type: "model_output", content: [{ type: "text", text: "Done." }] },
    ]);
  });

  it("re-emits _interactionSteps verbatim for the same model and rebuilds when modelId differs", () => {
    const carried = [
      { type: "thought", signature: "sig_1", summary: [{ type: "text", text: "plan" }] },
      { type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a.md" } },
    ];
    const messages: StreamMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.md"}' } }],
        _interactionSteps: { modelId: "gemini-3-flash-preview", steps: carried },
      },
    ];

    expect(toInteractionsInput(messages, "gemini-3-flash-preview").input[1]).toEqual(carried[0]);
    expect(toInteractionsInput(messages, "gemini-3-flash-preview").input[2]).toEqual(carried[1]);
    expect(toInteractionsInput(messages, "gemini-3.1-pro-preview").input.slice(1)).toEqual([
      { type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a.md" } },
    ]);
  });

  it("preserves assistant prose before function_call steps when rebuilding uncarried tool turns", () => {
    const messages = [
      { role: "user", content: "Check a.md" },
      {
        role: "assistant",
        content: "Let me check that file.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.md"}' } }],
      },
    ] as unknown as StreamMessage[];
    expect(toInteractionsInput(messages, "gemini-4-neon").input.slice(1)).toEqual([
      { type: "model_output", content: [{ type: "text", text: "Let me check that file." }] },
      { type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a.md" } },
    ]);
  });
});

describe("streamGeminiInteractions", () => {
  it("disables server session management (store: false) and shapes tools, thinking, safety, and response_format", async () => {
    let sentUrl = "";
    let sentHeaders: Record<string, string> = {};
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      sentUrl = url;
      sentHeaders = (init.headers ?? {}) as Record<string, string>;
      sentBody = JSON.parse(String(init.body));
      return sseResponse(
        { event_type: "step.start", index: 0, step: { type: "thought", summary: [{ type: "text", text: "Let me check. " }] } },
        { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "Almost ready." } } },
        { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig_abc" } },
        { event_type: "step.stop", index: 0 },
        { event_type: "step.start", index: 1, step: { type: "model_output", content: [{ type: "text", text: '{"ok":' }] } },
        { event_type: "step.delta", index: 1, delta: { type: "text", text: "true}" } },
        { event_type: "step.stop", index: 1 },
        {
          event_type: "interaction.completed",
          interaction: {
            id: "int_1",
            status: "completed",
            usage: {
              total_input_tokens: 100,
              total_tool_use_tokens: 20,
              total_output_tokens: 30,
              total_thought_tokens: 10,
              total_cached_tokens: 40,
            },
          },
        },
      );
    }));

    const chunks: StreamChunk[] = [];
    await streamCompletion({
      baseUrl: BASE,
      apiKey: "gem-key",
      standard: "gemini_interactions",
      platform: "google",
      modelId: "gemini-4-argon",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Return json" },
      ],
      tools: [
        { type: "function", function: { name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } } },
      ],
      toolChoice: { type: "function", function: { name: "lookup" } },
      thinkingCategory: "gemini-interactions",
      reasoningEffort: "xhigh",
      maxOutput: 2048,
      provenance: { maxOutput: "author" },
      temperature: 0.7,
      serverTools: ["web_search"],
      safetySettings: defaultSafetySettings(),
      structuredOutput: "json_schema",
      structured: {
        schema: {
          name: "Reply",
          parameters: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        },
      },
      onChunk: (c) => chunks.push(c),
    });

    expect(sentUrl).toBe(`${BASE}/interactions`);
    expect(sentHeaders["x-goog-api-key"]).toBe("gem-key");
    expect(sentBody.store).toBe(false);
    expect(sentBody.stream).toBe(true);
    expect(sentBody).not.toHaveProperty("previous_interaction_id");
    expect(sentBody).not.toHaveProperty("background");
    expect(sentBody.system_instruction).toBe("Be concise.");
    expect(sentBody.tools).toEqual([
      { type: "function", name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } },
      { type: "google_search" },
    ]);
    expect(sentBody.generation_config).toEqual({
      tool_choice: { allowed_tools: { mode: "any", tools: ["lookup"] } },
      thinking_level: "xhigh",
      thinking_summaries: "auto",
      max_output_tokens: 2048,
    });
    expect(sentBody.response_format).toEqual({
      type: "text",
      mime_type: "application/json",
      schema: expect.objectContaining({
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      }),
    });
    expect(Array.isArray(sentBody.safety_settings)).toBe(true);

    expect(chunks.filter((c) => "reasoning" in c).map((c) => c.reasoning).join("")).toBe("Let me check. Almost ready.");
    expect(chunks.filter((c) => "text" in c).map((c) => c.text).join("")).toBe('{"ok":true}');
    const done = chunks.find((c) => "done" in c);
    expect(done).toBeDefined();
    if (done && "done" in done) {
      expect(done.inputTokens).toBe(120);
      expect(done.outputTokens).toBe(40);
      expect(done.cachedTokens).toBe(40);
      expect(done._interactionSteps?.steps).toEqual([
        { type: "thought", signature: "sig_abc", summary: [{ type: "text", text: "Let me check. Almost ready." }] },
        { type: "model_output", content: [{ type: "text", text: '{"ok":true}' }] },
      ]);
    }
  });

  it("streams function calls and server tool events and carries raw steps into _interactionSteps", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(
      { event_type: "step.start", index: 0, step: { type: "google_search_call", id: "gs1", arguments: { queries: ["gemini"] } } },
      { event_type: "step.start", index: 1, step: { type: "google_search_result", call_id: "gs1", result: [{ title: "Docs", url: "https://example.com" }] } },
      { event_type: "step.start", index: 2, step: { type: "function_call", id: "fc1", name: "read_file" } },
      { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"path":' } },
      { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '"notes.md"}' } },
      { event_type: "step.stop", index: 2 },
      { event_type: "interaction.completed", interaction: { status: "requires_action", usage: { total_input_tokens: 10, total_output_tokens: 5 } } },
    )));

    const chunks: StreamChunk[] = [];
    await streamCompletion({
      baseUrl: BASE,
      apiKey: "gem-key",
      standard: "gemini_interactions_compat",
      modelId: "gemini-3-flash-preview",
      messages: [{ role: "user", content: "Read notes" }],
      onChunk: (c) => chunks.push(c),
    });

    const serverEvents = chunks.filter((c) => "serverTool" in c).map((c) => c.serverTool);
    expect(serverEvents).toHaveLength(2);
    expect(serverEvents[0]).toMatchObject({ phase: "call", name: "web_search", input: { queries: ["gemini"] } });
    expect(serverEvents[1]).toMatchObject({ phase: "result", name: "web_search" });

    const tcChunk = chunks.find((c) => "toolCalls" in c);
    expect(tcChunk).toBeDefined();
    if (tcChunk && "toolCalls" in tcChunk) {
      expect(tcChunk.toolCalls).toEqual([
        { index: 0, id: "fc1", name: "read_file", arguments: '{"path":"notes.md"}' },
      ]);
      expect(tcChunk._interactionSteps?.steps).toHaveLength(3);
    }
  });

  it("formats all supported server tools for Interactions API", () => {
    expect(geminiInteractionsServerTools(["web_search", "web_extractor", "code_interpreter"])).toEqual([
      { type: "google_search" },
      { type: "url_context" },
      { type: "code_execution" },
    ]);
  });

  it("resumes with continuation_token while keeping store: false when status is requires_continuation", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) {
        return sseResponse(
          { event_type: "step.start", index: 0, step: { type: "model_output", content: [{ type: "text", text: "Part 1 " }] } },
          { event_type: "step.stop", index: 0 },
          {
            event_type: "interaction.completed",
            interaction: {
              status: "requires_continuation",
              continuation_token: "tok_1",
              usage: { total_input_tokens: 50, total_output_tokens: 10 },
            },
          },
        );
      }
      return sseResponse(
        { event_type: "step.start", index: 0, step: { type: "model_output", content: [{ type: "text", text: "Part 2" }] } },
        { event_type: "step.stop", index: 0 },
        {
          event_type: "interaction.completed",
          interaction: { status: "completed", usage: { total_input_tokens: 60, total_output_tokens: 12 } },
        },
      );
    }));

    const chunks: StreamChunk[] = [];
    await streamCompletion({
      baseUrl: BASE,
      apiKey: "gem-key",
      standard: "gemini_interactions",
      modelId: "gemini-3-flash-preview",
      messages: [{ role: "user", content: "Long output" }],
      onChunk: (c) => chunks.push(c),
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[1].store).toBe(false);
    expect(bodies[1].continuation_token).toBe("tok_1");
    expect(bodies[1]).not.toHaveProperty("previous_interaction_id");
    expect(chunks.filter((c) => "text" in c).map((c) => c.text).join("")).toBe("Part 1 Part 2");
    const done = chunks.find((c) => "done" in c);
    expect(done && "done" in done ? done.inputTokens : undefined).toBe(110);
    expect(done && "done" in done ? done.outputTokens : undefined).toBe(22);
    expect(done && "done" in done ? done.initialInputTokens : undefined).toBe(50);
  });

  it("throws ProviderHttpError on error SSE events", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(
      { event_type: "error", error: { code: "invalid_request", message: "bad input" } },
    )));

    await expect(
      streamCompletion({
        baseUrl: BASE,
        apiKey: "gem-key",
        standard: "gemini_interactions",
        modelId: "gemini-3-flash-preview",
        messages: [{ role: "user", content: "hi" }],
        onChunk: () => {},
      }),
    ).rejects.toThrow("Gemini Interactions: bad input");
  });

  it("extracts google_search citation URLs from text_annotation_delta without polluting model_output steps", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(
      { event_type: "step.start", index: 0, step: { id: "gs1", type: "google_search_call", signature: "" } },
      { event_type: "step.delta", index: 0, delta: { type: "google_search_call", arguments: { queries: ["rust release"] } } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { call_id: "gs1", type: "google_search_result", signature: "" } },
      { event_type: "step.delta", index: 1, delta: { type: "google_search_result", result: [{ search_suggestions: "<div/>" }], is_error: false } },
      { event_type: "step.stop", index: 1 },
      { event_type: "step.start", index: 2, step: { type: "model_output" } },
      { event_type: "step.delta", index: 2, delta: { type: "text", text: "Rust 1.100.1" } },
      {
        event_type: "step.delta",
        index: 2,
        delta: {
          type: "text_annotation_delta",
          annotations: [
            { type: "url_citation", url: "https://releases.rs", title: "releases.rs" },
            { type: "url_citation", url: "https://releases.rs", title: "releases.rs" },
            { type: "url_citation", url: "https://rust-lang.org", title: "rust-lang.org" },
          ],
        },
      },
      { event_type: "step.stop", index: 2 },
      { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 5 } } },
    )));

    const chunks: StreamChunk[] = [];
    await streamCompletion({
      baseUrl: BASE,
      apiKey: "gem-key",
      standard: "gemini_interactions",
      modelId: "gemini-4-neon",
      messages: [{ role: "user", content: "Search rust" }],
      onChunk: (c) => chunks.push(c),
    });

    const serverEvents = chunks.filter((c) => "serverTool" in c).map((c) => c.serverTool);
    expect(serverEvents).toHaveLength(2);
    expect(serverEvents[0]).toMatchObject({ phase: "call", name: "web_search", input: { queries: ["rust release"] } });
    expect(serverEvents[1]).toMatchObject({
      phase: "result",
      name: "web_search",
      results: [
        { title: "releases.rs", url: "https://releases.rs" },
        { title: "rust-lang.org", url: "https://rust-lang.org" },
      ],
    });
    const done = chunks.find((c) => "done" in c);
    expect(done && "done" in done ? done._interactionSteps?.steps : undefined).toEqual([
      expect.objectContaining({ id: "gs1", type: "google_search_call" }),
      expect.objectContaining({ call_id: "gs1", type: "google_search_result" }),
      { type: "model_output", content: [{ type: "text", text: "Rust 1.100.1" }] },
    ]);
  });

  it("ignores ghost empty google_search steps during url_context streaming", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(
      { event_type: "step.start", index: 0, step: { id: "uc1", type: "url_context_call", signature: "" } },
      { event_type: "step.delta", index: 0, delta: { type: "url_context_call", arguments: { urls: ["https://example.com"] } } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { call_id: "uc1", type: "url_context_result", signature: "" } },
      { event_type: "step.delta", index: 1, delta: { type: "url_context_result", result: [{ url: "https://example.com", status: "success" }], is_error: false } },
      { event_type: "step.stop", index: 1 },
      { event_type: "step.start", index: 2, step: { type: "model_output" } },
      { event_type: "step.delta", index: 2, delta: { type: "text", text: "Example Domain" } },
      { event_type: "step.start", index: 3, step: { id: "gs_ghost", type: "google_search_call", signature: "" } },
      { event_type: "step.delta", index: 3, delta: { type: "google_search_call" } },
      { event_type: "step.stop", index: 3 },
      { event_type: "step.start", index: 4, step: { call_id: "gs_ghost", type: "google_search_result", signature: "" } },
      { event_type: "step.delta", index: 4, delta: { type: "google_search_result", is_error: false } },
      { event_type: "step.delta", index: 2, delta: { type: "text_annotation_delta", annotations: [{ type: "url_citation", url: "https://example.com", title: "Example Domain" }] } },
      { event_type: "step.stop", index: 4 },
      { event_type: "step.stop", index: 2 },
      { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 5 } } },
    )));

    const chunks: StreamChunk[] = [];
    await streamCompletion({
      baseUrl: BASE,
      apiKey: "gem-key",
      standard: "gemini_interactions",
      modelId: "gemini-4-neon",
      messages: [{ role: "user", content: "Summarize example.com" }],
      onChunk: (c) => chunks.push(c),
    });

    const serverEvents = chunks.filter((c) => "serverTool" in c).map((c) => c.serverTool);
    expect(serverEvents).toEqual([
      expect.objectContaining({ phase: "call", name: "web_extractor", input: { urls: ["https://example.com"] } }),
      expect.objectContaining({ phase: "result", name: "web_extractor", results: [{ title: "https://example.com", url: "https://example.com" }] }),
    ]);
  });
});
