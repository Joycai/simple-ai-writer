/**
 * The 「将发送」 line and the list-row marks. What is guarded: the summary is
 * derived from the adapters' own body functions, so a declared field shows up
 * spelled as the wire spells it, and an undeclared model shows nothing at all.
 */
import { afterEach, describe, expect, it } from "vitest";
import { __resetLearned, noteLearned } from "../capability/learned";
import { declarationMarks, isMeasured, wireSummary, type WireInput } from "../modelSummary";

afterEach(() => __resetLearned());

const base: WireInput = { type: "text", modelId: "some-model" };

const keys = (items: { key: string }[]) => items.map((i) => i.key);

describe("wireSummary: video fps", () => {
  const vl: WireInput = { type: "vision", modelId: "qwen3-vl-plus", structuredOutput: "off" };

  it("lists video_url.fps, scoped to messages with a clip, only when declared on Chat Completions", () => {
    expect(wireSummary({ ...vl, videoInput: true, videoFps: 0.5 }, "openai_compat")).toEqual([
      { key: "video_url.fps", value: "0.5", scope: "video" },
    ]);
    // No fps declared = nothing on the part = the endpoint default.
    expect(wireSummary({ ...vl, videoInput: true }, "openai_compat")).toEqual([]);
    // A leftover fps without the declaration sends nothing.
    expect(wireSummary({ ...vl, videoFps: 0.5 }, "openai_compat")).toEqual([]);
    expect(wireSummary({ ...vl, videoInput: true, videoFps: 0.5 }, "openai_responses_compat")).toEqual([]);
  });

  it("drops fps on a platform that reads the clip but ignores the field (智谱)", () => {
    const m = { ...vl, videoInput: true, videoFps: 0.5 };
    expect(wireSummary(m, "openai_compat", "https://open.bigmodel.cn/api/paas/v4")).toEqual([]);
    expect(wireSummary(m, "openai_compat", "https://dashscope.aliyuncs.com/compatible-mode/v1")).toEqual([
      { key: "video_url.fps", value: "0.5", scope: "video" },
    ]);
  });
});

describe("wireSummary", () => {
  it("shows Argon's actual generation budget and omits its ignored temperature", () => {
    const summary = wireSummary({ ...base, modelId: "gemini-4-argon", maxOutput: 262144, temperature: 0.4 }, "gemini");
    expect(summary).toContainEqual({ key: "generationConfig.maxOutputTokens", value: "262144" });
    expect(summary.some((item) => item.key === "temperature")).toBe(false);
  });

  it("shows an undeclared model's one real field — the JSON mode structured tasks get by default", () => {
    // Auto resolves to the family's JSON mode (lib/ai/jsonMode.ts), and that
    // *is* sent on structured tasks — so the line says so rather than showing
    // the reassuring emptiness the author might expect. Anthropic has no such
    // field; what its adapter always sends instead is the adaptive `thinking`
    // block of the family's default category, and the `max_tokens` the
    // Messages API requires — the adapter's default when the row has no cap
    // (capability-resolution-lld.md B10: the line used to omit it).
    expect(wireSummary(base, "openai")).toEqual([
      { key: "response_format", value: "json_object", scope: "structured" },
    ]);
    expect(wireSummary(base, "gemini")).toEqual([
      { key: "generationConfig.responseMimeType", value: "application/json", scope: "structured" },
    ]);
    expect(wireSummary(base, "anthropic")).toEqual([
      { key: "thinking.type", value: "adaptive" },
      { key: "max_tokens", value: "32768" },
    ]);
    // The Responses family's own spelling of the same knob.
    expect(wireSummary(base, "openai_responses")).toEqual([
      { key: "text.format", value: "json_object", scope: "structured" },
    ]);
    expect(wireSummary({ ...base, modelId: "gpt-5.5" }, "openai_responses")).toEqual([
      { key: "text.format", value: "json_schema", scope: "structured" },
    ]);
  });

  // Anthropic's only tier is the schema; once an endpoint refuses it the
  // request carries the cue alone, and the line must not claim a json_object
  // the family has no field for.
  it("shows Anthropic's schema tier, and nothing once it is refused", () => {
    const claude: WireInput = { ...base, modelId: "claude-sonnet-5" };
    const url = "https://api.anthropic.com";
    expect(wireSummary(claude, "anthropic", url)).toContainEqual({ key: "output_config.format", value: "json_schema", scope: "structured" });
    noteLearned({ standard: "anthropic", baseUrl: url, modelId: "claude-sonnet-5" }, "structuredOutput", "json_object");
    expect(keys(wireSummary(claude, "anthropic", url))).not.toContain("output_config.format");
  });

  it("spells a Qwen thinking model the way the OpenAI adapter does", () => {
    const items = wireSummary({
      ...base,
      modelId: "qwen3.8-max",
      thinkingCategory: "qwen-budget",
      reasoningEffort: "high",
      thinkingBudget: 8000,
      temperature: 0,
      serverTools: ["web_search"],
    }, "openai_compat", undefined, "dashscope");
    expect(items).toEqual(expect.arrayContaining([
      { key: "enable_thinking", value: "true" },
      { key: "thinking_budget", value: "8000" },
      { key: "temperature", value: "0" },
      { key: "enable_search", value: "true" },
      // Auto, lifted to json_schema by the model id — structured tasks only.
      { key: "response_format", value: "json_schema", scope: "structured" },
    ]));
  });

  it("spells web page reading per wire — agent_max on Chat, tools on Responses compat", () => {
    const m = { ...base, serverTools: ["web_search", "web_extractor"] as const };
    expect(wireSummary({ ...m, serverTools: [...m.serverTools] }, "openai_compat", undefined, "dashscope")).toEqual(expect.arrayContaining([
      { key: "enable_search", value: "true" },
      { key: "search_options.search_strategy", value: "agent_max" },
    ]));
    expect(wireSummary({ ...m, serverTools: [...m.serverTools] }, "openai_responses_compat", undefined, "dashscope")).toEqual(expect.arrayContaining([
      { key: "tools", value: "web_search,web_extractor" },
    ]));
    // Image searches are Responses-only: listed there, absent from Chat's fields.
    const all = { ...base, serverTools: ["web_search", "web_extractor", "web_search_image", "image_search"] as WireInput["serverTools"] };
    expect(wireSummary(all, "openai_responses_compat", undefined, "dashscope")).toEqual(expect.arrayContaining([
      { key: "tools", value: "web_search,web_extractor,web_search_image,image_search" },
    ]));
    expect(JSON.stringify(wireSummary(all, "openai_compat", undefined, "dashscope"))).not.toMatch(/image/);
    // The Anthropic wire has no spelling for extraction here — only search shows.
    expect(wireSummary({ ...m, serverTools: [...m.serverTools] }, "anthropic_compat")).toEqual(expect.arrayContaining([
      { key: "tools", value: "web_search" },
    ]));
  });

  it("spells Gemini's built-in tools by their own names", () => {
    const g: WireInput = { ...base, serverTools: ["web_search", "web_extractor", "code_interpreter"] };
    expect(wireSummary(g, "gemini_compat", "https://api.orcarouter.ai/v1beta")).toEqual(expect.arrayContaining([
      { key: "tools", value: "googleSearch,urlContext,codeExecution" },
    ]));
    // Official endpoint: search only (unmeasured, sent); the other two are OrcaRouter's cells.
    expect(wireSummary(g, "gemini")).toEqual(expect.arrayContaining([{ key: "tools", value: "googleSearch" }]));
  });

  it("spells the code interpreter per wire, only for a model id that runs it", () => {
    const ci: WireInput = { ...base, modelId: "qwen3.5-plus", serverTools: ["code_interpreter"] };
    expect(wireSummary(ci, "openai_compat", undefined, "dashscope")).toEqual(expect.arrayContaining([
      { key: "enable_code_interpreter", value: "true" },
    ]));
    expect(wireSummary(ci, "openai_responses_compat", undefined, "dashscope")).toEqual(expect.arrayContaining([
      { key: "tools", value: "code_interpreter" },
    ]));
    // qwen3.8 runs it on Responses only.
    const q38: WireInput = { ...ci, modelId: "qwen3.8-flash" };
    expect(JSON.stringify(wireSummary(q38, "openai_compat", undefined, "dashscope"))).not.toMatch(/code_interpreter/);
    expect(wireSummary(q38, "openai_responses_compat", undefined, "dashscope")).toEqual(expect.arrayContaining([
      { key: "tools", value: "code_interpreter" },
    ]));
    // The same declaration on DeepSeek's endpoint: nothing to send, and the
    // summary must not claim otherwise.
    expect(JSON.stringify(wireSummary(ci, "openai_compat", "https://api.deepseek.com"))).not.toMatch(/code_interpreter|enable_/);
  });

  it("spells verbosity by protocol and limits Chat support to known direct models", () => {
    const m = { ...base, textVerbosity: "low" as const, structuredOutput: "off" as const };
    expect(wireSummary(m, "openai_responses")).toEqual([{ key: "text.verbosity", value: "low" }]);
    expect(wireSummary(m, "openai_responses_compat")).toEqual([{ key: "text.verbosity", value: "low" }]);
    expect(wireSummary(m, "openai")).toEqual([]);
    const gpt = { ...m, modelId: "gpt-6.2-sol" };
    expect(wireSummary(gpt, "openai")).toEqual([{ key: "verbosity", value: "low" }]);
    expect(wireSummary(gpt, "openai_compat", "https://relay.invalid/v1")).toEqual([]);
  });

  it("lists the structured-output mode the row resolves to, and drops it when off", () => {
    expect(wireSummary({ ...base, structuredOutput: "json_object" }, "openai")).toEqual([
      { key: "response_format", value: "json_object", scope: "structured" },
    ]);
    expect(wireSummary({ ...base, structuredOutput: "off" }, "openai")).toEqual([]);
    expect(wireSummary({ ...base, structuredOutput: "off" }, "gemini")).toEqual([]);
    expect(wireSummary({ ...base, structuredOutput: "json_object" }, "gemini")).toEqual([
      { key: "generationConfig.responseMimeType", value: "application/json", scope: "structured" },
    ]);
    expect(wireSummary({ ...base, modelId: "gemini-3-pro" }, "gemini")).toEqual([
      { key: "generationConfig.responseJsonSchema", value: "strict", scope: "structured" },
    ]);
  });

  it("reports the mode the endpoint will actually get once it has refused a stronger one", () => {
    const t = { standard: "openai_compat" as const, baseUrl: "https://relay/v1", modelId: "qwen3.8-max" };
    expect(wireSummary({ ...base, modelId: t.modelId }, t.standard, t.baseUrl, "dashscope"))
      .toContainEqual({ key: "response_format", value: "json_schema", scope: "structured" });
    noteLearned(t, "structuredOutput", "json_object");
    expect(wireSummary({ ...base, modelId: t.modelId }, t.standard, t.baseUrl, "dashscope"))
      .toContainEqual({ key: "response_format", value: "json_object", scope: "structured" });
    // Another endpoint serving the same model id is unaffected.
    expect(wireSummary({ ...base, modelId: t.modelId }, t.standard, "https://other/v1", "dashscope"))
      .toContainEqual({ key: "response_format", value: "json_schema", scope: "structured" });
  });

  it("shows the Anthropic thinking body and max_tokens, never response_format", () => {
    const items = wireSummary({
      ...base,
      thinkingCategory: "claude-adaptive",
      reasoningEffort: "high",
      maxOutput: 16_000,
      structuredOutput: "json_schema",
    }, "anthropic");
    expect(keys(items)).toEqual(expect.arrayContaining(["thinking.type", "output_config.effort", "max_tokens"]));
    expect(keys(items)).not.toContain("response_format");
    // The adapter's `display: summarized` is paired with the type and says nothing on its own.
    expect(keys(items)).not.toContain("thinking.display");
  });

  it("marks an unset extended budget as the adapter's default rather than inventing a number", () => {
    const items = wireSummary({ ...base, thinkingCategory: "claude-budget" }, "anthropic");
    expect(items).toContainEqual({ key: "thinking.budget_tokens", value: "…" });
  });

  it("drops a temperature the category's adapter would not send", () => {
    // Anthropic clamps/drops temperature while thinking is on (claude-adaptive).
    const items = wireSummary({ ...base, thinkingCategory: "claude-adaptive", temperature: 0.5 }, "anthropic");
    expect(keys(items)).not.toContain("temperature");
  });

  it("names the preamble without quoting it", () => {
    expect(wireSummary({ ...base, prefix: "你是一位编辑" }, "openai")).toContainEqual({
      key: "system", value: "", scope: "prefix",
    });
  });

  it("describes an image model by its client-side route, not a chat body", () => {
    const items = wireSummary({
      type: "image", modelId: "gemini-3-flash-image",
      thinkingCategory: "openai-generic", reasoningEffort: "high",
      caps: { edit: true, route: "gemini", dialect: "nanobanana", sizes: ["1024x1024", "1536x1024"] },
    }, "gemini");
    expect(items).toEqual([
      { key: "route", value: "gemini" },
      { key: "dialect", value: "nanobanana" },
      { key: "size", value: "1024x1024 +1" },
    ]);
  });
});

describe("declarationMarks", () => {
  it("marks only explicit declarations, in a fixed order", () => {
    expect(declarationMarks({
      type: "text", thinkingCategory: "qwen-budget", serverTools: ["web_search"], pdfInput: true, translateFormat: "sakura",
    })).toEqual(["think", "web", "pdf", "translate"]);
    // Auto thinking is not a declaration.
    expect(declarationMarks({ type: "text", reasoningEffort: "high" } as never)).toEqual([]);
    // The code interpreter alone is not "web".
    expect(declarationMarks({ type: "text", serverTools: ["code_interpreter"] })).toEqual(["code"]);
  });

  it("gives image and video models no marks", () => {
    expect(declarationMarks({ type: "image", thinkingCategory: "qwen-budget" })).toEqual([]);
    expect(declarationMarks({ type: "video", pdfInput: true })).toEqual([]);
    expect(declarationMarks({ type: "vision", videoInput: true })).toEqual(["video"]);
  });
});

describe("isMeasured", () => {
  it("is true only while the stored value is still the probe's", () => {
    expect(isMeasured(131_072, 131_072)).toBe(true);
    expect(isMeasured(128_000, 131_072)).toBe(false);
    expect(isMeasured(131_072, undefined)).toBe(false);
  });
});
