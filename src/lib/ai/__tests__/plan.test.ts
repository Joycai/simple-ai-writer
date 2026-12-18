/**
 * The request plan (docs/api/capability-resolution-lld.md §3.8, P5): every
 * decision about what a request carries, made once.
 *
 * Held here: planning is a pure function of its input; an adapter handed the
 * plan `streamCompletion` made sends byte for byte what it sends planning for
 * itself (the consistency test and the live probes call adapters directly);
 * and a forced tool choice that goes out as `auto` says which of the three
 * reasons it was.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamAnthropic } from "../anthropic";
import { __resetLearned, noteLearned } from "../capability/learned";
import { planRequest, type PlanInput } from "../capability/plan";
import { modelValue } from "../capability/values";
import { streamGemini } from "../gemini";
import { streamGeminiInteractions } from "../geminiInteractions";
import { streamDashscope } from "../dashscope";
import { streamOpenAI } from "../openai";
import { PLATFORM_IDS, platformEndpoints } from "../platforms";
import { streamResponses } from "../responses";
import { standardOf } from "../routes";
import type { ProtocolFamily, StreamOptions, ToolDefinition } from "../types";

const ADAPTERS: Record<ProtocolFamily, (o: StreamOptions) => Promise<void>> = {
  openai: streamOpenAI, responses: streamResponses, anthropic: streamAnthropic, gemini: streamGemini,
  gemini_interactions: streamGeminiInteractions, dashscope: streamDashscope,
};

const TOOL: ToolDefinition = {
  type: "function",
  function: { name: "pick", description: "Pick one.", parameters: { type: "object", properties: {} } },
};

/** Declarations that exercise every plan field, on ids some table singles out. */
const DECLARED: Partial<PlanInput> = {
  temperature: 0.4, reasoningEffort: "off", thinkingBudget: 2000, maxOutput: 9000, textVerbosity: "low",
  vlHighResolution: true, serverTools: ["web_search", "web_extractor", "code_interpreter"],
  tools: [TOOL], toolChoice: "required",
};
const MODEL_IDS = ["qwen3.5-plus", "openai/gpt-6-astra", "claude-sonnet-5", "grok-4-fast-non-reasoning", "glm-5.3"];

async function bodyOf(family: ProtocolFamily, opts: StreamOptions): Promise<string> {
  let body = "";
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    body = String(init.body);
    throw new Error("captured");
  }));
  await ADAPTERS[family](opts).catch(() => {});
  return body;
}

afterEach(() => {
  vi.unstubAllGlobals();
  __resetLearned();
});

describe("planRequest", () => {
  const officialGpt = {
    baseUrl: "https://api.openai.com/v1", apiKey: "test",
    messages: [{ role: "user", content: "Test" }], onChunk: () => {},
    temperature: 0.3, topP: 0.8,
  } satisfies Partial<StreamOptions>;

  it.each(["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"])(
    "%s requires Responses for functions and still supports Chat Completions without tools",
    async (modelId) => {
      const chat = { ...officialGpt, modelId, standard: "openai" as const, tools: [TOOL] };
      expect(planRequest(chat).functionCalling).toBe(false);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(streamOpenAI(chat)).rejects.toThrow(/Responses/);
      expect(fetch).not.toHaveBeenCalled();

      const text = JSON.parse(await bodyOf("openai", { ...chat, tools: undefined }));
      expect(text).not.toHaveProperty("temperature");
      expect(text).not.toHaveProperty("top_p");

      const responses = { ...chat, standard: "openai_responses" as const, reasoningEffort: "high" as const };
      const body = JSON.parse(await bodyOf("responses", responses));
      expect(body.tools[0]).toMatchObject({ name: "pick", type: "function" });
      expect(body.reasoning.effort).toBe("high");
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("top_p");
    },
  );

  it.each(["gpt-6-luna", "gpt-6.1-terra"])(
    "sends reasoning none with %s Chat tools even when the saved control is disabled",
    async (modelId) => {
      const opts: StreamOptions = {
        ...officialGpt, standard: "openai", modelId, thinkingCategory: "off", tools: [TOOL],
      };
      const body = JSON.parse(await bodyOf("openai", opts));
      expect(body).toMatchObject({ reasoning_effort: "none", temperature: 0.3, top_p: 0.8 });
      expect(body.tools).toHaveLength(1);
    },
  );

  it.each(["gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"])(
    "sends sampling for %s direct Responses only with reasoning off",
    async (modelId) => {
      const opts = { ...officialGpt, modelId, standard: "openai_responses" as const };
      const off = JSON.parse(await bodyOf("responses", { ...opts, reasoningEffort: "off" }));
      expect(off).toMatchObject({ reasoning: { effort: "none" }, temperature: 0.3, top_p: 0.8 });
      for (const reasoningEffort of [undefined, "low"] as const) {
        const thinking = JSON.parse(await bodyOf("responses", { ...opts, reasoningEffort }));
        expect(thinking).not.toHaveProperty("temperature");
        expect(thinking).not.toHaveProperty("top_p");
      }
    },
  );

  it.each(["gpt-5.6", "gpt-5.6-luna", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"])(
    "maps saved max for %s to xhigh on direct Chat and keeps max on Responses",
    (modelId) => {
      const opts = { ...officialGpt, modelId, reasoningEffort: "max" as const };
      expect(planRequest({ ...opts, standard: "openai" }).thinking.effort).toBe("xhigh");
      expect(planRequest({ ...opts, standard: "openai_responses" }).thinking.effort).toBe("max");
    },
  );

  it("uses GPT-6.2 limits and coerces saved Off or Minimal on direct Responses", async () => {
    const opts: StreamOptions = { ...officialGpt, standard: "openai_responses", modelId: "gpt-6.2-sol" };
    const route = { standard: opts.standard, platform: "openai" as const };
    expect(modelValue("contextSize", opts, route)?.value).toBe(1_050_000);
    expect(modelValue("maxOutput", opts, route)?.value).toBe(128_000);
    for (const reasoningEffort of ["off", "minimal"] as const) {
      const body = JSON.parse(await bodyOf("responses", { ...opts, reasoningEffort }));
      expect(body.reasoning.effort).toBe("low");
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("top_p");
    }
    expect(planRequest({ ...opts, baseUrl: "https://relay.invalid/v1", standard: "openai_compat", tools: [TOOL] }))
      .toMatchObject({ functionCalling: true, temperature: 0.3, topP: 0.8 });
  });

  it.each(["openai", "responses"] as const)("shapes Seed 2.1 Pro on %s without Kimi restrictions", async (family) => {
    const opts: StreamOptions = {
      standard: family === "openai" ? "openai_compat" : "openai_responses_compat",
      platform: "volcengine-plan", baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "test", modelId: "doubao-seed-2.1-pro", modelType: "multimodal", pdfInput: true,
      temperature: 0.2, reasoningEffort: "off", tools: [TOOL], toolChoice: "required",
      messages: [{ role: "user", content: "Test" }], onChunk: () => {},
    };
    const body = JSON.parse(await bodyOf(family, opts));
    expect(body.temperature).toBe(0.2);
    expect(body.tool_choice).toBe("auto");
    if (family === "openai") {
      expect(body.thinking).toEqual({ type: "disabled" });
      expect(body).not.toHaveProperty("reasoning_effort");
    } else expect(body.reasoning.effort).toBe("none");
    expect(planRequest(opts).media).toMatchObject({ image: true, pdf: true });
    const medium = JSON.parse(await bodyOf(family, { ...opts, reasoningEffort: "medium" }));
    expect(family === "openai" ? medium.reasoning_effort : medium.reasoning.effort).toBe("medium");
  });
  it.each(["openai", "responses"] as const)("shapes the measured Kimi Plan %s route", async (family) => {
    const opts: StreamOptions = {
      standard: family === "openai" ? "openai_compat" : "openai_responses_compat",
      platform: "volcengine-plan", baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "test", modelId: "kimi-k3.1-pro", modelType: "multimodal", pdfInput: true,
      temperature: 0.2, reasoningEffort: "off", tools: [TOOL], toolChoice: "required",
      messages: [{ role: "user", content: "Test" }], onChunk: () => {},
    };
    const body = JSON.parse(await bodyOf(family, opts));
    expect(body).not.toHaveProperty("temperature");
    expect(body.tool_choice).toBe(family === "openai" ? "required" : "auto");
    expect(planRequest(opts).toolChoice?.downgradedBy).toBe(family === "openai" ? undefined : "cell");
    expect(family === "openai" ? body.reasoning_effort : body.reasoning.effort).toBe("low");
    expect(planRequest(opts).media).toMatchObject({ image: true, pdf: true });
    const minimal = JSON.parse(await bodyOf(family, { ...opts, reasoningEffort: "minimal" }));
    expect(family === "openai" ? minimal.reasoning_effort : minimal.reasoning.effort).toBe("low");
  });
  it("is a function of its input alone", () => {
    const input: PlanInput = { standard: "openai_compat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", modelId: "qwen3.5-plus", ...DECLARED };
    const frozen = JSON.stringify(input);
    expect(JSON.stringify(planRequest(input))).toBe(JSON.stringify(planRequest(input)));
    expect(JSON.stringify(input)).toBe(frozen);
  });

  it("is what every adapter spells, handed in or planned for itself", async () => {
    const differ: string[] = [];
    for (const platform of PLATFORM_IDS) for (const endpoint of platformEndpoints(platform)) {
      const standard = standardOf({ family: endpoint.family, official: !!endpoint.official });
      for (const modelId of MODEL_IDS) {
        const opts: StreamOptions = {
          baseUrl: "https://plan.invalid/v1", apiKey: "k", platform, standard, modelId, ...DECLARED,
          messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }], onChunk: () => {},
        };
        const planned = await bodyOf(endpoint.family, { ...opts, _plan: planRequest(opts) });
        if (planned !== (await bodyOf(endpoint.family, opts))) differ.push(`${platform}/${standard}/${modelId}`);
      }
    }
    expect(differ).toEqual([]);
  });

  /**
   * The adapters decide nothing: handed a plan that sends none of what the
   * options declare, they send none of it. An adapter that still read one
   * field off the options would put it back here.
   */
  it("is the only thing an adapter reads its decisions from", async () => {
    const leaks: string[] = [];
    for (const platform of PLATFORM_IDS) for (const endpoint of platformEndpoints(platform)) {
      const standard = standardOf({ family: endpoint.family, official: !!endpoint.official });
      const opts: StreamOptions = {
        baseUrl: "https://plan.invalid/v1", apiKey: "k", platform, standard, modelId: "qwen3.5-plus", ...DECLARED,
        messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }], onChunk: () => {},
      };
      const nothing = {
        ...planRequest(opts),
        temperature: undefined, textVerbosity: undefined, vlHighResolution: false, promptCache: false,
        serverTools: [], responsesInclude: [], toolChoice: { requested: "required" as const, sent: "auto" as const },
      };
      const body = await bodyOf(endpoint.family, { ...opts, _plan: nothing });
      const found = [
        /"temperature"/, /verbosity/, /vl_high_resolution_images/, /cache_control/, /"include":/,
        /web_search|googleSearch|urlContext|codeExecution|code_interpreter|enable_search/, /"required"|"any"|"ANY"/,
      ].filter((re) => re.test(body));
      if (found.length) leaks.push(`${platform}/${standard}: ${found.join(" ")}`);
    }
    expect(leaks).toEqual([]);
  });
});

describe("a forced tool choice sent as auto", () => {
  const forced = (o: Partial<PlanInput> & Pick<PlanInput, "standard" | "modelId">) =>
    planRequest({ baseUrl: "https://x.invalid", tools: [TOOL], toolChoice: "required", ...o }).toolChoice;

  it("names the category's dialect", () => {
    expect(forced({ standard: "anthropic_compat", platform: "minimax", modelId: "MiniMax-M3", thinkingCategory: "minimax" }))
      .toEqual({ requested: "required", sent: "auto", downgradedBy: "category" });
  });

  it("names the table's cell", () => {
    expect(forced({ standard: "openai_compat", platform: "zhipu", modelId: "glm-5.3" }))
      .toEqual({ requested: "required", sent: "auto", downgradedBy: "cell" });
  });

  it("names the endpoint's own 400, learned", () => {
    const ds = { standard: "openai_compat" as const, baseUrl: "https://api.deepseek.example", modelId: "deepseek-v4-flash" };
    expect(forced(ds)?.sent).toBe("required");
    noteLearned(ds, "forcedToolChoice", false);
    expect(forced(ds)).toEqual({ requested: "required", sent: "auto", downgradedBy: "learned" });
  });

  it("is absent without function tools, and passes an unforced choice through", () => {
    expect(planRequest({ standard: "openai", baseUrl: "", modelId: "gpt-5" }).toolChoice).toBeUndefined();
    expect(forced({ standard: "openai", modelId: "gpt-5", toolChoice: "none" })).toEqual({ requested: "none", sent: "none" });
  });

  it("downgrades forced tool_choice on Claude 5.5 models (including relay canonical ids) while keeping 5.0 and 4.6", async () => {
    const named = { type: "function" as const, function: { name: "pick" } };
    for (const modelId of [
      "claude-opus-5-5",
      "claude-opus-5.5",
      "anthropic/claude-opus-5-5",
      "claude-opus-5-5-20261101",
      "claude-sonnet-5-5",
    ]) {
      expect(forced({ standard: "anthropic", modelId })).toEqual({ requested: "required", sent: "auto", downgradedBy: "cell" });
      expect(forced({ standard: "anthropic", modelId, toolChoice: named })).toEqual({ requested: named, sent: "auto", downgradedBy: "cell" });
    }
    expect(forced({
      standard: "anthropic_compat",
      platform: "newapi",
      modelId: "[CC量]claude-opus-5-5",
      canonicalModelId: "claude-opus-5-5",
    })).toEqual({ requested: "required", sent: "auto", downgradedBy: "cell" });
    for (const standard of ["anthropic_compat", "openai_compat"] as const) {
      expect(forced({
        standard,
        platform: "newapi",
        modelId: "[Bedrock]claude-opus-5-5",
        canonicalModelId: "claude-opus-5-5",
        relayUpstream: "bedrock",
      })).toEqual({ requested: "required", sent: "auto", downgradedBy: "cell" });
    }

    const body = JSON.parse(await bodyOf("anthropic", {
      standard: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "test",
      modelId: "claude-opus-5-5",
      tools: [TOOL],
      toolChoice: "required",
      messages: [{ role: "user", content: "Test" }],
      onChunk: () => {},
    }));
    expect(body.tool_choice).toEqual({ type: "auto" });

    for (const modelId of ["claude-opus-5", "claude-opus-4-6"]) {
      expect(forced({ standard: "anthropic", modelId })).toEqual({ requested: "required", sent: "required" });
    }
  });
});

describe("the JSON shaping", () => {
  afterEach(() => __resetLearned());
  const SCHEMA = { name: "pick", parameters: { type: "object", properties: {} } };
  const qwen = { standard: "openai_compat" as const, platform: "dashscope" as const, baseUrl: "https://relay/v1", modelId: "qwen3.8-max" };

  it("is planned only when the request asks for JSON", () => {
    expect(planRequest(qwen).json).toBeUndefined();
    expect(planRequest({ ...qwen, structured: { schema: SCHEMA } }).json?.mode).toBe("json_schema");
  });

  it("sits below the tier without a schema to enforce, and under what the endpoint refused", () => {
    const noSchema = planRequest({ ...qwen, structured: {} });
    expect(noSchema.structured).toBe("json_schema");
    expect(noSchema.json?.mode).toBe("json_object");
    noteLearned(qwen, "structuredOutput", "off");
    expect(planRequest({ ...qwen, structured: { schema: SCHEMA } }).json?.mode).toBe("off");
  });

  it("reads the messages for the json precondition", () => {
    const unknown = { ...qwen, modelId: "some-unknown-model", structured: {} };
    expect(planRequest({ ...unknown, messages: [{ role: "user", content: "Answer in JSON." }] }).json?.cue).toBeUndefined();
    expect(planRequest({ ...unknown, messages: [{ role: "user", content: "Answer." }] }).json?.cue).toBeDefined();
  });
});
