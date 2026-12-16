import { afterEach, describe, expect, it, vi } from "vitest";
import { carryScope, projectCarry } from "../carryScope";
import { streamCompletion, type StreamMessage } from "../index";

const origin = { baseUrl: "https://one.example/v1", apiKey: "secret-one", standard: "openai_responses_compat" as const, modelId: "same-name" };
const rawItems = [{ type: "reasoning", id: "rs_1", encrypted_content: "opaque-secret" },
  { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" }];
afterEach(() => vi.unstubAllGlobals());

describe("opaque history origin", () => {
  it("survives serialization, normalizes trailing slashes, and stores no credential", async () => {
    const scope = await carryScope(origin);
    expect(scope).toMatch(/^[a-f0-9]{64}$/);
    expect(await carryScope({ ...origin, baseUrl: origin.baseUrl + "/" })).toBe(scope);
    const history: StreamMessage[] = [{ role: "assistant", content: "answer", _carryScope: scope,
      _responseItems: { modelId: origin.modelId, items: rawItems } }];
    expect(projectCarry(JSON.parse(JSON.stringify(history)), scope)).toEqual(history);
  });

  for (const change of [{ baseUrl: "https://two.example/v1" }, { apiKey: "secret-two" },
    { modelId: "another-model" }, { standard: "openai_compat" as const },
    { platform: "orcarouter" as const }, { relayUpstream: "none" as const },
    { vertexAccountId: "sa-2" }]) {
    it(`separates ${Object.keys(change)[0]}`, async () => {
      expect(await carryScope({ ...origin, ...change })).not.toBe(await carryScope(origin));
    });
  }

  for (const standard of ["openai_compat", "openai_responses_compat", "gemini_compat", "gemini_interactions_compat", "anthropic_compat"] as const) {
    for (const changed of [false, true, "legacy"] as const) {
      it(`${standard}: ${changed === false ? "preserves same route" : "rebuilds foreign/legacy history"}`, async () => {
        const conn = { ...origin, standard };
        const message: StreamMessage = {
          role: "assistant", content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }],
          _carryScope: changed === "legacy" ? undefined : await carryScope(conn),
          _responseItems: { modelId: conn.modelId, items: rawItems },
          _geminiModelParts: [{ functionCall: { name: "read_file", args: {} }, thoughtSignature: "opaque-secret" }],
          _interactionSteps: {
            modelId: conn.modelId,
            steps: [
              { type: "thought", signature: "opaque-secret", summary: [{ type: "text", text: "thought" }] },
              { type: "function_call", id: "c1", name: "read_file", arguments: {} },
            ],
          },
          _thinkingBlocks: { modelId: conn.modelId, blocks: [{ type: "thinking", thinking: "thought", signature: "opaque-secret" }] },
          _reasoning: { field: "reasoning_content", text: "thought", encrypted: { modelId: conn.modelId, value: "opaque-secret" } },
        };
        const before = JSON.stringify(message);
        let body: unknown;
        const terminal = standard === "openai_compat" ? "data: [DONE]\n\n"
          : 'data: ' + JSON.stringify(standard === "gemini_compat" ? { candidates: [{ finishReason: "STOP" }] }
            : standard === "gemini_interactions_compat" ? { event_type: "interaction.completed", interaction: { status: "completed" } }
            : standard === "anthropic_compat" ? { type: "message_stop" } : { type: "response.completed", response: {} }) + '\n\n';
        vi.stubGlobal("fetch", vi.fn(async () => new Response(terminal)));
        await streamCompletion({ ...conn, ...(changed === true ? { baseUrl: "https://two.example/v1", apiKey: "secret-two" } : {}),
          messages: [{ role: "user", content: "read" }, message, { role: "tool", tool_call_id: "c1", content: "file text" }],
          _onRequestBody: (b) => { body = b; }, onChunk: () => {},
        });
        expect(JSON.stringify(body).includes("opaque-secret")).toBe(changed === false);
        expect(JSON.stringify(body)).toContain("file text");
        expect(JSON.stringify(body)).not.toContain("_carryScope");
        if (standard === "gemini_compat" && changed !== false) expect(JSON.stringify(body)).toContain("skip_thought_signature_validator");
        expect(JSON.stringify(message)).toBe(before);
      });
    }
  }
});

it("legacy DeepSeek tool history keeps plain reasoning but never legacy ciphertext", async () => {
  const messages: StreamMessage[] = [{ role: "user", content: "task" }, {
    role: "assistant", content: null,
    tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
    _reasoning: { field: "reasoning_content", text: "original reasoning", encrypted: { modelId: "deepseek-v4-flash", value: "opaque" } },
  }, { role: "tool", tool_call_id: "c", content: "result" }];
  const saved = JSON.stringify(messages);
  let body: Record<string, unknown> = {};
  vi.stubGlobal("fetch", vi.fn(async () => new Response("data: [DONE]\n\n")));
  await streamCompletion({ baseUrl: "https://api.deepseek.com", apiKey: "test", standard: "openai_compat", modelId: "deepseek-v4-flash",
    messages, tools: [{ type: "function", function: { name: "f", description: "f", parameters: { type: "object", properties: {} } } }],
    _onRequestBody: b => { body = b as Record<string, unknown>; }, onChunk: () => {},
  });
  const wire = body.messages as Record<string, unknown>[];
  expect(wire[1].reasoning_content).toBe("original reasoning");
  expect(wire[1]).not.toHaveProperty("encrypted_content");
  expect(wire[2]).toMatchObject({ role: "tool", tool_call_id: "c" });
  expect(JSON.stringify(messages)).toBe(saved);
});

it("removes only empty projected turns, preserving same-origin carriers, media, calls and stored history", () => {
  const empty: StreamMessage = { role: "assistant", content: "", _carryScope: "source",
    _responseItems: { modelId: "m", items: [{ type: "reasoning", encrypted_content: "opaque" }] } };
  const media: StreamMessage = { role: "assistant", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] };
  const tool: StreamMessage = { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }] };
  const result: StreamMessage = { role: "tool", tool_call_id: "c", content: "" };
  const history = [empty, media, tool, result];
  const saved = JSON.stringify(history);
  expect(projectCarry(history, "foreign")).toEqual([media, tool, result]);
  expect(projectCarry(history, "source")[0]).toBe(empty);
  expect(JSON.stringify(history)).toBe(saved);
});

it.each([undefined, "responses-origin"])("switching a reasoning-only Responses turn to Anthropic omits empty text (scope %s)", async (_carryScope) => {
  let body: Record<string, unknown> = {};
  vi.stubGlobal("fetch", vi.fn(async () => new Response('data: {"type":"message_stop"}\n\n')));
  const messages: StreamMessage[] = [{ role: "user", content: "task" }, { role: "assistant", content: "", _carryScope,
    _responseItems: { modelId: "gpt-5.5", items: [{ type: "reasoning", encrypted_content: "opaque" }] } },
    { role: "user", content: "continue" }];
  const saved = JSON.stringify(messages);
  await streamCompletion({ baseUrl: "https://api.anthropic.com", apiKey: "test", standard: "anthropic", modelId: "claude-sonnet-4-5",
    messages, _onRequestBody: b => { body = b as Record<string, unknown>; }, onChunk: () => {},
  });
  const wire = body.messages as { role: string; content: { type: string; text: string }[] }[];
  expect(wire).toEqual([{ role: "user", content: [{ type: "text", text: "task" }, { type: "text", text: "continue" }] }]);
  expect(JSON.stringify(messages)).toBe(saved);
});

it.each(["unchanged", "key", "endpoint", "both"] as const)("restored scoped tool history preserves plain reasoning after changing %s", async (change) => {
  const conn = { baseUrl: "https://api.deepseek.com", apiKey: "old-key", standard: "openai_compat" as const, modelId: "deepseek-v4-flash" };
  const scope = await carryScope(conn);
  const original: StreamMessage[] = [{ role: "user", content: "task" }, {
    role: "assistant", content: null, _carryScope: scope,
    tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
    _reasoning: { field: "reasoning_content", text: "original reasoning", encrypted: { modelId: conn.modelId, value: "opaque" } },
  }, { role: "tool", tool_call_id: "c", content: "result" }, { role: "user", content: "continue" }];
  const saved = JSON.stringify(original);
  const messages: StreamMessage[] = JSON.parse(saved);
  let body: Record<string, unknown> = {};
  vi.stubGlobal("fetch", vi.fn(async () => new Response("data: [DONE]\n\n")));
  await streamCompletion({ ...conn,
    ...(change === "key" || change === "both" ? { apiKey: "new-key" } : {}),
    ...(change === "endpoint" || change === "both" ? { baseUrl: "https://relay.example/v1" } : {}),
    messages, tools: [{ type: "function", function: { name: "f", description: "f", parameters: { type: "object", properties: {} } } }],
    _onRequestBody: b => { body = b as Record<string, unknown>; }, onChunk: () => {},
  });
  const wire = body.messages as Record<string, unknown>[];
  expect(wire[1]).toMatchObject({ reasoning_content: "original reasoning", tool_calls: [{ id: "c" }] });
  expect(wire[1].encrypted_content).toBe(change === "unchanged" ? "opaque" : undefined);
  expect(wire[2]).toEqual({ role: "tool", tool_call_id: "c", content: "result" });
  expect(JSON.stringify(messages)).toBe(saved);
  expect(projectCarry(messages, scope)).toEqual(original);
});
