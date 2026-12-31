/**
 * `aiTaskStore.runTask` — its multi-draft output and its instruction assembly.
 *
 * A run produces one or more drafts by firing one completion per draft over a
 * shared, once-assembled context. The behaviour worth pinning is what inspection
 * can't confirm: that N really means N requests, that the drafts are isolated
 * from each other's failures, that one abort stops all of them, that the tasks
 * which must not fan out can't be made to, and that a task's prompt is built
 * from its definition (plus any prompt template overriding it).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Chunk =
  | { text: string }
  | { done: true; inputTokens: number; outputTokens: number };

interface StreamArgs {
  accounting?: import("../../lib/ai/streamUsage").StreamAccounting;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  contextSize?: number;
  collectUsageSettlement?: (pending: Promise<void>) => void;
  messages: unknown;
  signal: AbortSignal;
  onChunk: (chunk: Chunk) => void;
}

const h = vi.hoisted(() => ({
  /** The author's requested draft count, as appStore would report it. */
  draftCount: 1,
  stateGroups: false,
  pinDir: "/proj/lore/Aria",
  manuscript: "document body",
  prepareStates: vi.fn(async (_opts: unknown) => ({ text: "now: gown", facetKeys: new Set(), degraded: false, omitted: false })),
  /** Every streamCompletion call, in fire order. */
  streams: [] as Pick<StreamArgs, "signal" | "accounting" | "modelId" | "baseUrl" | "apiKey" | "contextSize">[],
  /** Per-call-index behaviour; default is "emit some text and finish". */
  behaviour: null as null | ((index: number, args: StreamArgs) => Promise<void>),
  persisted: [] as { inTokens: number; cachedTokens: number; outTokens: number }[],
  runAgent: vi.fn(async (_opts: unknown) => ({ inputTokens: 7, outputTokens: 3, cachedTokens: 0 })),
  agentOutput: "agent text",
}));

vi.mock("../../lib/ai", () => ({
  streamCompletion: async (args: StreamArgs) => {
    const index = h.streams.length;
    const { signal, accounting, modelId, baseUrl, apiKey, contextSize } = args;
    h.streams.push({ signal, accounting, modelId, baseUrl, apiKey, contextSize });
    if (h.behaviour) return h.behaviour(index, args);
    args.onChunk({ text: `draft-${index}` });
    args.onChunk({ done: true, inputTokens: 10, outputTokens: 5 });
  },
}));

// The agentic path is only here to prove it stays single-draft.
vi.mock("../../lib/agent/runtime", () => ({
  runAgent: async (opts: { onOutputText: (t: string) => void }) => {
    // Cumulative snapshot, as the real runtime sends.
    opts.onOutputText(h.agentOutput);
    return h.runAgent(opts);
  },
}));
// presets is deliberately NOT mocked: it is pure data plus `presetForTools`'s
// switch, and the mapping from a task's declared tools to a preset is part of
// what these tests are checking.
// Partial: the real registry is in this store's graph now (aiTaskStore budgets
// the run with lib/agent/toolCost, which measures the tool schemas), and the
// registry reads LORE_PLAN_ACTIONS out of this module to build a tool's enum.
vi.mock("../../lib/agent/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/agent/plan")>()),
  createPlanGate: () => ({}),
}));

// Context assembly is someone else's test; here it just has to be cheap and
// identical for every draft.
vi.mock("../../lib/context/rag", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/context/rag")>()),
  assembleContext: vi.fn(async () => ({ loreReport: { entries: [] } })),
  bundleToMessages: vi.fn(() => [{ role: "user", content: "prompt" }]),
  profileSystemPrompt: () => "system",
  resolveAppendAnchor: () => 0,
}));
// Partial: appStore imports this module's CONTEXT_UTILIZATION_* constants, so
// only the planning functions are stubbed out.
vi.mock("../../lib/context/budget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/context/budget")>()),
  fixedContextChars: () => 0,
  measureCharsPerToken: () => 3,
  reflowMemoryBudget: () => 0,
  planContextBudget: () => ({
    loreChars: h.stateGroups ? 500 : 0, memoryChars: 0, bookPriorChars: 0, recentWindowChars: 100,
    charsPerToken: 3, dynamic: false,
    inputCeilingTokens: 1000, messageCeilingTokens: 1000, toolSchemaTokens: 0,
  }),
}));
// Partial: runTask also pulls projectRelativePath from here to name the current
// file for tool-using tasks, and that helper is pure.
vi.mock("../../lib/context/memory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/context/memory")>()),
  loadMemory: vi.fn(async () => null),
}));
vi.mock("../../lib/context/bookContext", () => ({
  BOOK_PREV_TAIL_CHARS: 0,
  buildBookContext: vi.fn(async () => null),
}));

// Echoing translator, so the instruction assertions below can name the *key* a
// task resolved rather than restating a prompt's prose (which would make every
// prompt edit a test failure).
vi.mock("../../i18n", () => ({ default: { t: (key: string) => key } }));

vi.mock("../../lib/keyStore", () => ({ loadApiKey: vi.fn(async (_providerId: string) => "key") }));
vi.mock("../../lib/ai/modelHealth", () => ({ recordRunOutcome: vi.fn() }));
// 一次请求记两处（lib/ai/usageRow）：项目库与 appDataDir 的总账。这里只
// 收集项目那一处——两处写的是同一行，重复断言不会多守住什么。
vi.mock("../../lib/project", () => ({
  getDb: vi.fn(async () => ({
    execute: vi.fn(async (_sql: string, params: unknown[]) => {
      h.persisted.push({
        inTokens: params[2] as number,
        cachedTokens: params[3] as number,
        outTokens: params[4] as number,
      });
    }),
  })),
  getGlobalDb: vi.fn(async () => ({ execute: vi.fn(async () => {}) })),
}));
vi.mock("../agentStore", () => ({
  useAgentStore: {
    getState: () => ({ rejectAll: vi.fn(), requestApproval: vi.fn(), requestPlanApproval: vi.fn() }),
  },
}));
vi.mock("../../lib/context/stateGroups", () => ({ prepareStateGroups: h.prepareStates }));
vi.mock("../openDocument", () => ({
  getWritingFocus: () => ({ text: h.manuscript, filePath: "/proj/writing/a.md", settled: true }),
}));
vi.mock("../loreStore", () => ({
  runLoreRefresh: () => vi.fn(),
  useLoreStore: { getState: () => ({ scope: ["elsewhere"], index: h.stateGroups ? { people: [{ dirPath: h.pinDir, stateGroups: [{ id: "outfit" }], facets: [{ file: "Look#1.md" }] }] } : {} }) },
}));
vi.mock("../projectStore", () => ({
  useProjectStore: {
    getState: () => ({ projectPath: "/proj", fileTree: [] }),
    // aiTaskStore subscribes at module load to drop a stale selection when the
    // focused file changes; not under test here, so the unsubscribe is a no-op.
    subscribe: () => () => {},
  },
  // The agentic ToolContext asks for one of these; a bare stub is enough since
  // no test here reorganises the knowledge base.
  loreOrganizer: () => ({
    collections: [],
    createCollection: async () => {},
    renameCollection: async () => {},
    deleteCollection: async () => {},
    file: async () => {},
    createCategory: async () => "",
  }),
}));
// Real task definitions, since runTask now resolves the task through the profile
// and branches on its `tools`/`continuation` rather than on its id.
vi.mock("../../lib/profile/active", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/profile/active")>()),
  docModel: () => ({ ordered: true, priorContext: true, memory: true }),
}));
// Mocked wholesale rather than stubbed around: appStore reads `localStorage` and
// writes `document` at module load, and the test environment is node. Only the
// setting the run consults is needed here — MAX_DRAFTS comes from lib/ai/drafts,
// so there is no duplicated constant to drift.
vi.mock("../appStore", () => ({
  useAppStore: {
    getState: () => ({
      draftCount: h.draftCount,
      loreBudgetTokens: 600,
      contextUtilization: 0.8,
    }),
  },
}));

import { resolveTaskInstruction } from "../../lib/context/taskInstruction";
import { useAiTaskStore } from "../aiTaskStore";
import { assembleContext, resolveEditRange } from "../../lib/context/rag";
import { loadApiKey } from "../../lib/keyStore";
import { recordRunOutcome } from "../../lib/ai/modelHealth";
import { loadMemory } from "../../lib/context/memory";
import type { AgentRuntimeOptions } from "../../lib/agent/runtime";
import { isParallelSafeTool } from "../../lib/agent/registry";
import { MAX_DRAFTS, draftCountFor, supportsParallelWriting, totalUsage, type Draft } from "../../lib/ai/drafts";
import { DEFAULT_TASKS, type TaskDef } from "../../lib/profile/model";
import { useAiStore } from "../aiStore";

// 价格现在来自模型绑定的计费组，解析结果挂在 `Model.fee` 上（lib/ai/configDb
// 的 `attachFees`）；旧的 price_* 列不再被任何算钱的路径读。
const MODEL = {
  id: "m1", providerId: "p1", modelId: "gpt-x", name: "GPT-X",
  contextSize: 8000, priceIn: 1, priceCachedIn: 0, priceOut: 2, type: "text", prefix: "", enabled: true,
  feeGroupId: "fg1",
  fee: {
    billingMode: "token" as const,
    inputPrice: 1, cachePrice: 0, outputPrice: 2,
    requestPrice: 0, outputUnit: "image" as const, outputRates: [],
    inputUnitPrice: 0, inputFreeUnits: 0,
  },
};
const PROVIDER = { id: "p1", name: "P", baseUrl: "https://api.test/v1", apiStandard: "openai" };

beforeEach(() => {
  h.streams.length = 0;
  h.persisted.length = 0;
  h.behaviour = null;
  vi.clearAllMocks();
  useAiStore.setState({
    models: [MODEL as never], providers: [PROVIDER as never], prompts: [],
    activeModelId: "m1", activePromptId: null,
  });
  h.draftCount = 1;
  h.stateGroups = false;
  h.pinDir = "/proj/lore/Aria";
  h.manuscript = "document body";
  useAiTaskStore.setState({
    drafts: [], activeDraftId: null, error: null, isRunning: false, isSettingUp: false,
    selection: "", selectionRange: null, selectionSource: null, selectionSourceText: null,
    agentLog: [], abortController: null,
    outputContinueTarget: null, adoptedDraftId: null,
  });
});

const drafts = (): Draft[] => useAiTaskStore.getState().drafts;

const taskById = (id: string): TaskDef => {
  const found = DEFAULT_TASKS.find((t) => t.id === id);
  if (!found) throw new Error(`no built-in task "${id}"`);
  return found;
};

describe("draftCountFor", () => {
  it("clamps to the supported range", () => {
    const polish = taskById("polish");
    expect(draftCountFor(polish, 1)).toBe(1);
    expect(draftCountFor(polish, 3)).toBe(3);
    expect(draftCountFor(polish, 99)).toBe(MAX_DRAFTS);
    expect(draftCountFor(polish, 0)).toBe(1);
    expect(draftCountFor(polish, -2)).toBe(1);
    expect(draftCountFor(polish, 2.7)).toBe(2);
    expect(draftCountFor(polish, NaN)).toBe(1);
  });

  it("pins any tool-using task to a single draft", () => {
    // The rule is about tools, not about which tasks happen to have them: a
    // shared execution log can't hold N interleaved runs, and a write-capable
    // toolset additionally can't have N runs touching one lore folder.
    for (const n of [1, 3, MAX_DRAFTS]) {
      expect(draftCountFor(taskById("agent"), n)).toBe(1);
      expect(draftCountFor(taskById("continue"), n)).toBe(1);
    }
    // ...and a hypothetical read-tool task nobody has written yet.
    const custom: TaskDef = { id: "encounter", tools: "read", target: "detached", instructionKey: "x" };
    expect(draftCountFor(custom, MAX_DRAFTS)).toBe(1);
  });
});

describe("totalUsage", () => {
  const withUsage = (inTokens: number, outTokens: number, cost: number): Draft => ({
    id: "x", index: 1, text: "", error: null, done: true, truncated: false,
    usage: { inputTokens: inTokens, outputTokens: outTokens, cost },
  });

  it("sums across drafts and ignores the ones with no usage yet", () => {
    expect(totalUsage([])).toBeNull();
    expect(totalUsage([{ ...withUsage(0, 0, 0), usage: null }])).toBeNull();
    const sum = totalUsage([withUsage(10, 5, 0.1), withUsage(20, 7, 0.25)])!;
    expect(sum.inputTokens).toBe(30);
    expect(sum.outputTokens).toBe(12);
    expect(sum.cost).toBeCloseTo(0.35, 10); // float addition — don't pin the bits
  });
});

describe("runTask — single draft", () => {
  it("makes one request and one draft", async () => {
    await useAiTaskStore.getState().runTask("polish");
    expect(h.streams).toHaveLength(1);
    expect(drafts()).toHaveLength(1);
    expect(drafts()[0].text).toBe("draft-0");
    expect(drafts()[0].done).toBe(true);
    expect(drafts()[0].usage).toEqual({ inputTokens: 10, outputTokens: 5, cost: 0.00002 });
    expect(useAiTaskStore.getState().activeDraftId).toBe(drafts()[0].id);
  });

  it("keeps the agentic path on one draft even when more are requested", async () => {
    h.draftCount = MAX_DRAFTS;
    await useAiTaskStore.getState().runTask("continue");
    expect(h.streams).toHaveLength(0); // agentic path, not streamCompletion
    expect(h.runAgent).toHaveBeenCalledTimes(1);
    expect(drafts()).toHaveLength(1);
    expect(drafts()[0].text).toBe("agent text");
  });
});

describe("runTask — parallel writing", () => {
  const store = useAiTaskStore;
  const comparison = { parallelModelIds: ["m1", "m2"] } as const;

  beforeEach(() => {
    useAiStore.setState({
      models: [
        MODEL as never,
        { ...MODEL, id: "m2", providerId: "p2", modelId: "other", contextSize: 20000 } as never,
      ],
      providers: [
        PROVIDER as never,
        { ...PROVIDER, id: "p2", name: "Other", baseUrl: "https://other.test/v1" } as never,
      ],
      activeModelId: "group:default",
    });
    store.getState().setSelection("body", { from: 9, to: 13 });
  });

  it("derives eligibility from capabilities and keeps write/batch/detached tasks out", () => {
    expect(supportsParallelWriting(taskById("continue"))).toBe(true);
    expect(supportsParallelWriting(taskById("rewrite"))).toBe(true);
    expect(supportsParallelWriting(taskById("polish"))).toBe(true);
    expect(supportsParallelWriting(taskById("summary"))).toBe(false);
    expect(supportsParallelWriting({ ...taskById("continue"), tools: "write" })).toBe(false);
    expect(supportsParallelWriting({ ...taskById("rewrite"), batch: true })).toBe(false);
  });

  it("runs each concrete model concurrently with its own connection, usage and one adoption", async () => {
    h.draftCount = MAX_DRAFTS;
    vi.mocked(loadApiKey).mockImplementationOnce(async (provider) => `key-${provider}`)
      .mockImplementationOnce(async (provider) => `key-${provider}`);
    const releases = new Map<string, () => void>();
    h.behaviour = async (_index, args) => {
      await new Promise<void>((resolve) => { releases.set(args.modelId, resolve); });
      args.onChunk({ text: args.modelId });
      args.onChunk({ done: true, inputTokens: 10, outputTokens: 5 });
    };
    const run = store.getState().runTask("rewrite", undefined, undefined, undefined, {
      parallelModelIds: ["m1", "m2", "m1"],
    });
    await vi.waitFor(() => expect(releases.size).toBe(2));
    expect(h.streams.map(({ modelId, baseUrl, apiKey, contextSize, accounting }) =>
      [modelId, baseUrl, apiKey, contextSize, accounting?.model.id])).toEqual([
      ["gpt-x", "https://api.test/v1", "key-p1", 8000, "m1"],
      ["other", "https://other.test/v1", "key-p2", 20000, "m2"],
    ]);
    expect(drafts().map((draft) => draft.parallelModel?.name)).toEqual(["GPT-X · P", "GPT-X · Other"]);
    expect(useAiStore.getState().activeModelId).toBe("group:default");

    releases.get("other")!();
    await vi.waitFor(() => expect(drafts()[1].done).toBe(true));
    store.getState().setActiveDraft(drafts()[1].id);
    store.getState().markDraftAdopted(drafts()[1].id);
    expect(store.getState().isRunning).toBe(true);
    expect(store.getState().adoptedDraftId).toBe(drafts()[1].id);
    expect(store.getState().outputEditTarget).toEqual({ selection: "body", range: { from: 9, to: 13 } });
    releases.get("gpt-x")!();
    await run;
    expect(drafts().map((draft) => draft.text)).toEqual(["gpt-x", "other"]);
    expect(totalUsage(drafts())).toEqual({ inputTokens: 20, outputTokens: 10, cost: 0.00004 });
    expect(store.getState().activeDraftId).toBe(drafts()[1].id);
    store.getState().markDraftAdopted(drafts()[0].id);
    expect(store.getState().adoptedDraftId).toBe(drafts()[1].id);
  });

  it("keeps failed and empty results independent of a completed model", async () => {
    h.behaviour = async (_index, args) => {
      if (args.modelId === "other") throw new Error("provider rejected this model");
      args.onChunk({ text: "usable" });
      args.onChunk({ done: true, inputTokens: 4, outputTokens: 1 });
    };
    await store.getState().runTask("polish", undefined, undefined, undefined, comparison);
    expect(store.getState().error).toBeNull();
    expect(drafts()[0]).toMatchObject({ done: true, text: "usable", error: null });
    expect(drafts()[1]).toMatchObject({ done: true, error: expect.stringContaining("provider rejected") });
    store.getState().markDraftAdopted(drafts()[1].id);
    expect(store.getState().adoptedDraftId).toBeNull();

    h.behaviour = async (_index, args) => { args.onChunk({ done: true, inputTokens: 4, outputTokens: 0 }); };
    await store.getState().runTask("polish", undefined, undefined, undefined, comparison);
    expect(drafts().every((draft) => draft.error === "ai.panel.parallelEmptyResult")).toBe(true);
    expect(store.getState().error).toBe("ai.panel.parallelEmptyResult");
  });

  it("retains partial text but cannot adopt a stream that closes before completion", async () => {
    h.behaviour = async (_index, args) => { args.onChunk({ text: "partial" }); };
    await store.getState().runTask("rewrite", undefined, undefined, undefined, comparison);
    expect(drafts()[0]).toMatchObject({ done: true, text: "partial", error: "ai.panel.parallelInterrupted" });
    store.getState().markDraftAdopted(drafts()[0].id);
    expect(store.getState().adoptedDraftId).toBeNull();
  });

  it("keeps a terminal chunk provisional if the transport rejects afterward", async () => {
    h.behaviour = async (_index, args) => {
      args.onChunk({ text: "provisional" });
      args.onChunk({ done: true, inputTokens: 4, outputTokens: 1 });
      expect(drafts().some((draft) => draft.done && !draft.error)).toBe(false);
      throw new Error("transport failed after its terminal chunk");
    };
    await store.getState().runTask("rewrite", undefined, undefined, undefined, comparison);
    expect(drafts().every((draft) => draft.error?.includes("transport failed after its terminal chunk"))).toBe(true);
  });

  it("keeps continuation tools, log streams and the original manuscript isolated", async () => {
    const launches: AgentRuntimeOptions[] = [];
    let releaseSecondKey: (key: string) => void = () => {};
    vi.mocked(loadApiKey).mockImplementationOnce(async () => "one").mockImplementationOnce(() =>
      new Promise<string>((resolve) => { releaseSecondKey = resolve; }),
    );
    const finish = async (input: unknown) => {
      const options = input as AgentRuntimeOptions;
      launches.push(options);
      options.onOutputText(`${options.modelId} prose`);
      options.onEvent({ kind: "turn-resumed", round: 1, leg: options.modelId === "gpt-x" ? 1 : 2, final: true, at: 1 });
      return { inputTokens: 10, outputTokens: 5, cachedTokens: 0 };
    };
    h.runAgent.mockImplementationOnce(finish).mockImplementationOnce(finish);
    const run = store.getState().runTask("continue", undefined, undefined, undefined, {
      ...comparison, parallelContinueMode: "expand",
    });
    await vi.waitFor(() => expect(drafts()[0].done).toBe(true));
    store.getState().markDraftAdopted(drafts()[0].id);
    h.manuscript = "document body\n\ngpt-x prose";
    store.getState().setSelection("prose", null);
    releaseSecondKey("two");
    await run;
    expect(launches.map((options) => options.toolContext.writingFileSnapshot)).toEqual([
      { path: "/proj/writing/a.md", text: "document body" },
      { path: "/proj/writing/a.md", text: "document body" },
    ]);
    expect(vi.mocked(assembleContext).mock.calls.map((args) => [args[2], args[5]?.appendAnchor])).toEqual([
      ["document body", 13], ["document body", 13],
    ]);
    expect(store.getState().outputContinueTarget).toEqual({ mode: "expand", selection: "body", range: { from: 9, to: 13 } });
    expect(launches.every((options) => options.preset.tools.includes("read_file")
      && options.preset.tools.every(isParallelSafeTool)
      && !options.preset.tools.includes("ask_author")
      && options.toolContext.requestApproval === undefined)).toBe(true);
    expect(await launches[0].onRoundLimit?.(7)).toEqual({ action: "finish" });
    expect(drafts().map((draft) => draft.agentLog?.flatMap((event) => event.kind === "turn-resumed" ? [event.leg] : []))).toEqual([[1], [2]]);
    store.getState().setActiveDraft(drafts()[1].id);
    expect(store.getState().agentLog).toEqual(drafts()[1].agentLog);
  });

  it("cancels during credential lookup without dispatching or recording a success", async () => {
    let releaseKey: (key: string) => void = () => {};
    vi.mocked(loadApiKey).mockImplementationOnce(() => new Promise<string>((resolve) => { releaseKey = resolve; }));
    const run = store.getState().runTask("rewrite", undefined, undefined, undefined, { parallelModelIds: ["m1"] });
    await vi.waitFor(() => expect(loadApiKey).toHaveBeenCalled());
    store.getState().abort();
    expect(store.getState().isRunning).toBe(false);
    expect(drafts()[0]).toMatchObject({ done: true, stopped: true, error: null });
    releaseKey("late");
    await run;
    expect(h.streams).toHaveLength(0);
    expect(recordRunOutcome).not.toHaveBeenCalled();
  });

  it("stops only pending candidates and leaves their partial text available for inspection", async () => {
    h.behaviour = async (_index, args) => {
      if (args.modelId === "gpt-x") {
        args.onChunk({ text: "finished" });
        args.onChunk({ done: true, inputTokens: 4, outputTokens: 1 });
        return;
      }
      args.onChunk({ text: "pending" });
      await new Promise<void>((resolve) => args.signal.addEventListener("abort", () => resolve(), { once: true }));
      args.signal.throwIfAborted();
    };
    const run = store.getState().runTask("rewrite", undefined, undefined, undefined, comparison);
    await vi.waitFor(() => {
      expect(h.streams).toHaveLength(2);
      expect(drafts()[0].done).toBe(true);
    });
    store.getState().abort();
    await run;
    expect(drafts().map(({ text, stopped }) => [text, !!stopped])).toEqual([
      ["finished", false], ["pending", true],
    ]);
    expect(recordRunOutcome).not.toHaveBeenCalledWith("m2", null);
    store.getState().markDraftAdopted(drafts()[0].id);
    expect(store.getState().adoptedDraftId).toBe(drafts()[0].id);
  });

  it.each(["rewrite", "continue"])("keeps a completed %s candidate when stopped during its ledger settlement", async (kind) => {
    let finishWrite: () => void = () => {};
    const pending = new Promise<void>((resolve) => { finishWrite = resolve; });
    const record = (opts: { collectUsageSettlement?: (promise: Promise<void>) => void }) => {
      expect(opts.collectUsageSettlement).toBeTypeOf("function");
      opts.collectUsageSettlement?.(pending);
    };
    if (kind === "rewrite") {
      h.behaviour = async (_index, args) => {
        args.onChunk({ text: "settled prose" });
        args.onChunk({ done: true, inputTokens: 4, outputTokens: 1 });
        record(args);
      };
    } else {
      h.runAgent.mockImplementationOnce(async (input) => {
        const options = input as AgentRuntimeOptions;
        options.onOutputText("settled prose");
        record(options);
        return { inputTokens: 4, outputTokens: 1, cachedTokens: 0 };
      });
    }

    let finalized = false;
    const run = store.getState().runTask(kind, undefined, undefined, undefined, {
      parallelModelIds: ["m1"],
    }).then(() => { finalized = true; });
    try {
      await vi.waitFor(() => expect(drafts()[0]).toMatchObject({ done: true, text: "settled prose", error: null }));
      expect(finalized).toBe(false);
      store.getState().abort();
      expect(drafts()[0].stopped).toBeUndefined();
      expect(recordRunOutcome).toHaveBeenCalledWith("m1", null);
      store.getState().markDraftAdopted(drafts()[0].id);
      expect(store.getState().adoptedDraftId).toBe(drafts()[0].id);
    } finally {
      finishWrite();
      await run;
    }
  });

  it.each(["xxxxxxxsame - same", "same - replaced"])(
    "rejects before sending when text changed after selecting one of two matches (%s)",
    async (latest) => {
      h.manuscript = "same - same";
      store.getState().setSelection("same", { from: 7, to: 11 });
      h.manuscript = latest;
      await store.getState().runTask("rewrite", undefined, undefined, undefined, comparison);
      expect(store.getState().error).toBe("ai.panel.parallelTargetUnavailable");
      await store.getState().runTask("continue", undefined, undefined, undefined, {
        ...comparison, parallelContinueMode: "expand",
      });
      expect(store.getState().error).toBe("ai.panel.parallelTargetUnavailable");
      expect(h.streams).toHaveLength(0);
      expect(h.runAgent).not.toHaveBeenCalled();
    },
  );

  it("relocates one exact committed passage and clears its source proof with the selection", async () => {
    // The committed selection in beforeEach came from "document body".
    h.manuscript = "edited document body";
    await store.getState().runTask("rewrite", undefined, undefined, undefined, comparison);
    expect(h.streams).toHaveLength(2);
    expect(store.getState().outputEditTarget).toEqual({ selection: "body", range: { from: 16, to: 20 } });
    store.getState().clearSelectionFrom("marker");
    expect(store.getState().selectionSourceText).toBe("document body");
    store.getState().clearSelectionFrom("commit");
    expect(store.getState().selectionSourceText).toBeNull();
  });

  it("preflights the exact target and prevents a normal run's setup from being overtaken", async () => {
    store.getState().setSelection("missing", null);
    await store.getState().runTask("continue", undefined, undefined, undefined, { ...comparison, parallelContinueMode: "expand" });
    expect(store.getState().error).toBe("ai.panel.parallelTargetUnavailable");
    expect(h.runAgent).not.toHaveBeenCalled();

    useAiStore.setState({ activeModelId: "m1" });
    store.getState().setSelection("body", { from: 9, to: 13 });
    let releaseMemory: (memory: null) => void = () => {};
    vi.mocked(loadMemory).mockImplementationOnce(() => new Promise<null>((resolve) => { releaseMemory = resolve; }));
    const first = store.getState().runTask("rewrite");
    expect(store.getState().isSettingUp).toBe(true);
    expect(store.getState().isRunning).toBe(false);
    await store.getState().runTask("rewrite", undefined, undefined, undefined, comparison);
    releaseMemory(null);
    await first;
    expect(h.streams).toHaveLength(1);
    expect(drafts()[0].parallelModel).toBeUndefined();
    expect(store.getState().isSettingUp).toBe(false);
  });
});

it("lets an already accepted batch cancel an item during setup before dispatch", async () => {
  let releaseMemory: (memory: null) => void = () => {};
  vi.mocked(loadMemory).mockImplementationOnce(() => new Promise<null>((resolve) => { releaseMemory = resolve; }));
  let shouldStart = true;
  const run = useAiTaskStore.getState().runTask("rewrite", undefined, undefined, undefined, {
    fromBatch: true,
    onBatchReady: () => shouldStart,
  });
  expect(useAiTaskStore.getState().isSettingUp).toBe(true);
  shouldStart = false;
  releaseMemory(null);
  await run;
  expect(h.streams).toHaveLength(0);
  expect(loadApiKey).not.toHaveBeenCalled();
  expect(useAiTaskStore.getState().isSettingUp).toBe(false);
});

describe("runTask — rewrite result target", () => {
  it("keeps the original replacement target after panel unmount and live selection changes", async () => {
    const store = useAiTaskStore;
    store.getState().setSelection("body", { from: 9, to: 13 });
    // Change the live target while output is streaming, as when returning to
    // the editor with Generate closed. The result still belongs to 'body'.
    h.behaviour = async (_index, args) => {
      store.getState().setSelection("document", { from: 0, to: 8 });
      args.onChunk({ text: "replacement" });
      args.onChunk({ done: true, inputTokens: 10, outputTokens: 5 });
    };
    await store.getState().runTask("rewrite");
    const target = store.getState().outputEditTarget!;
    expect(target).toEqual({ selection: "body", range: { from: 9, to: 13 } });
    store.getState().clearSelectionFrom("commit");
    const content = "document body";
    const range = resolveEditRange(content, target.selection, target.range, "commit")!;
    expect(content.slice(0, range.from) + drafts()[0].text + content.slice(range.to))
      .toBe("document replacement");
    // Snapshot offsets can relocate after unrelated typing, without relying
    // on a mounted editor marker or the panel's current task.
    expect(resolveEditRange("new " + content, target.selection, target.range, "commit"))
      .toEqual({ from: 13, to: 17 });
    store.getState().clearOutput();
    expect(store.getState().outputEditTarget).toBeNull();
  });

  it("does not carry a rewrite target into a subsequent append run", async () => {
    useAiTaskStore.getState().setSelection("body", { from: 9, to: 13 });
    await useAiTaskStore.getState().runTask("rewrite");
    await useAiTaskStore.getState().runTask("continue");
    expect(useAiTaskStore.getState().outputEditTarget).toBeNull();
  });
});

describe("runTask — sourceFilePath", () => {
  it("records the file the run's context was assembled from", async () => {
    await useAiTaskStore.getState().runTask("polish");
    // The mocked getWritingFocus() always names this file — see the
    // ../../stores/openDocument mock above.
    expect(useAiTaskStore.getState().sourceFilePath).toBe("/proj/writing/a.md");
  });

  it("clears on clearOutput, so a later mismatch check can't compare against a stale run", () => {
    useAiTaskStore.setState({ sourceFilePath: "/proj/writing/a.md" });
    useAiTaskStore.getState().clearOutput();
    expect(useAiTaskStore.getState().sourceFilePath).toBeNull();
  });
});

describe("runTask — stale run guards", () => {
  it("a superseded run's late event and completion don't corrupt the new run's state", async () => {
    // abort() resets isRunning/abortController synchronously without waiting
    // for the aborted run's own promise to unwind — so a new run can start,
    // and finish, before the old one's tool loop even notices the signal.
    let resolveStaleRun: (v: { inputTokens: number; outputTokens: number; cachedTokens: number }) => void =
      () => {};
    let staleOnEvent: ((event: unknown) => void) | undefined;
    let markStarted: () => void = () => {};
    // Resolves once run A has actually reached runAgent — by then its own
    // isRunning/abortController are already set, so abort() below is a real
    // abort of an in-flight run rather than firing before it even started.
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    h.runAgent.mockImplementationOnce((opts: unknown) => {
      staleOnEvent = (opts as { onEvent: (e: unknown) => void }).onEvent;
      markStarted();
      return new Promise((resolve) => { resolveStaleRun = resolve; });
    });

    const staleRun = useAiTaskStore.getState().runTask("continue"); // agentic — run A
    await started;

    useAiTaskStore.getState().abort();
    expect(useAiTaskStore.getState().isRunning).toBe(false);

    // Run B: a different (toolless) task, unrelated to run A.
    await useAiTaskStore.getState().runTask("polish");
    const logAfterB = useAiTaskStore.getState().agentLog;
    const draftIdAfterB = useAiTaskStore.getState().activeDraftId;
    expect(logAfterB.length).toBeGreaterThan(0);

    // Run A's tool loop only now notices the abort and reports a late event,
    // then finally resolves — well after run B has already finished.
    staleOnEvent?.({
      kind: "tool-step",
      step: { round: 1, toolCallId: "stale", name: "x", argumentSummary: "{}", status: "done" },
      at: Date.now(),
    });
    resolveStaleRun({ inputTokens: 99, outputTokens: 99, cachedTokens: 0 });
    await staleRun;

    // Run B's log and active draft must be untouched by run A's late arrival.
    expect(useAiTaskStore.getState().agentLog).toEqual(logAfterB);
    expect(useAiTaskStore.getState().activeDraftId).toBe(draftIdAfterB);
  });
});

describe("runTask — multiple drafts", () => {
  beforeEach(() => { h.draftCount = 3; });

  it("fires one request per draft and keeps their text apart", async () => {
    await useAiTaskStore.getState().runTask("polish");
    expect(h.streams).toHaveLength(3);
    expect(drafts().map((d) => d.text)).toEqual(["draft-0", "draft-1", "draft-2"]);
    expect(drafts().map((d) => d.index)).toEqual([1, 2, 3]);
    expect(drafts().every((d) => d.done)).toBe(true);
  });

  it("gives every draft a distinct id, and new ids on a second run", async () => {
    await useAiTaskStore.getState().runTask("polish");
    const first = drafts().map((d) => d.id);
    expect(new Set(first).size).toBe(3);
    await useAiTaskStore.getState().runTask("polish");
    // Reusing a key across runs would let React treat a new draft as the old one.
    expect(drafts().map((d) => d.id).some((id) => first.includes(id))).toBe(false);
  });

  it("shares one abort signal, so one abort stops every stream", async () => {
    h.behaviour = async (_i, args) => {
      args.onChunk({ text: "partial" });
      await new Promise((resolve) => args.signal.addEventListener("abort", resolve));
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    };
    const run = useAiTaskStore.getState().runTask("polish");
    await vi.waitFor(() => expect(h.streams).toHaveLength(3));
    const signals = h.streams.map((s) => s.signal);
    expect(new Set(signals).size).toBe(1);

    useAiTaskStore.getState().abort();
    await run;
    expect(signals.every((s) => s.aborted)).toBe(true);
    // An abort is not an error, and the partial text is kept.
    expect(useAiTaskStore.getState().error).toBeNull();
    expect(drafts().map((d) => d.text)).toEqual(["partial", "partial", "partial"]);
  });

  it("isolates one draft's failure from the others", async () => {
    h.behaviour = async (index, args) => {
      if (index === 1) throw new Error("content filtered");
      args.onChunk({ text: `draft-${index}` });
      args.onChunk({ done: true, inputTokens: 10, outputTokens: 5 });
    };
    await useAiTaskStore.getState().runTask("polish");

    expect(drafts()[0].text).toBe("draft-0");
    expect(drafts()[1].error).toContain("content filtered");
    expect(drafts()[1].done).toBe(true);
    expect(drafts()[2].text).toBe("draft-2");
    // A partial failure is not a run failure — the usable drafts still stand.
    expect(useAiTaskStore.getState().error).toBeNull();
    // ...and the pane opens on one that has something to show.
    expect(useAiTaskStore.getState().activeDraftId).toBe(drafts()[0].id);
  });

  it("fails the run only when every draft failed", async () => {
    h.behaviour = async () => { throw new Error("upstream down"); };
    await useAiTaskStore.getState().runTask("polish");
    expect(useAiTaskStore.getState().error).toContain("upstream down");
    expect(drafts().every((d) => d.error)).toBe(true);
  });

  it("delegates accounting to each draft stream without writing aggregate duplicates", async () => {
    await useAiTaskStore.getState().runTask("polish");
    // Each draft is a separately billed call; one summed row would misreport it.
    expect(h.persisted).toHaveLength(0);
    expect(h.streams).toHaveLength(3);
    expect(h.streams.every((r) => r.accounting?.task === "polish" && r.accounting.projectPath)).toBe(true);
    expect(totalUsage(drafts())).toMatchObject({ inputTokens: 30, outputTokens: 15 });
  });
});

// ── Instruction assembly ─────────────────────────────────────────────────────

/** The `taskInstruction` argument the run passed to assembleContext. */
async function instructionOf(taskId: string, ask?: string): Promise<string> {
  const rag = await import("../../lib/context/rag");
  const assemble = vi.mocked(rag.assembleContext);
  assemble.mockClear();
  await useAiTaskStore.getState().runTask(taskId, ask);
  expect(assemble).toHaveBeenCalled();
  return assemble.mock.calls[0][4];
}

/** The `extras` object the run passed to assembleContext. */
async function extrasOf(taskId: string, ask?: string) {
  const rag = await import("../../lib/context/rag");
  const assemble = vi.mocked(rag.assembleContext);
  assemble.mockClear();
  await useAiTaskStore.getState().runTask(taskId, ask);
  return assemble.mock.calls[0][5];
}

describe("runTask — selection snapshot", () => {
  it("uses the selection committed before setup started, not one changed mid-setup", async () => {
    // Setup awaits a keyring read, a memory load, and (for continue) a
    // book-context build before ever touching assembleContext — each is a
    // window where the author could commit a different selection (or clear
    // it) before the request they originally asked for actually goes out.
    useAiTaskStore.setState({ selection: "original", selectionRange: null });

    const keyStore = await import("../../lib/keyStore");
    vi.mocked(keyStore.loadApiKey).mockImplementationOnce(async () => {
      useAiTaskStore.setState({ selection: "changed mid-setup", selectionRange: null });
      return "key";
    });

    const rag = await import("../../lib/context/rag");
    const assemble = vi.mocked(rag.assembleContext);
    assemble.mockClear();
    await useAiTaskStore.getState().runTask("polish");

    expect(assemble).toHaveBeenCalled();
    expect(assemble.mock.calls[0][3]).toBe("original");
  });
});

describe("runTask — current file", () => {
  it("names the current file for a tool-using task", async () => {
    // Without it, a task that browses the project can't tell which of the files
    // it lists is the one it was invoked on.
    expect(await extrasOf("continue")).toMatchObject({
      currentFilePath: "writing/a.md",
    });
  });

  it("omits it for a toolless task", async () => {
    // Such a task can't look at anything else, so the block is dead weight.
    expect((await extrasOf("polish"))?.currentFilePath).toBeUndefined();
  });
});

describe("runTask — instruction", () => {
  it.each(["agent", "polish", "custom"])("matches the forecast instruction at assembly for %s", async id => {
    const prompts = [{ id: "p", name: "override", scene: id, content: "prefix" }];
    useAiStore.setState({ prompts: prompts as never });
    const actual = await instructionOf(id, "ask");
    expect(actual).toBe(resolveTaskInstruction({
      task: taskById(id), prompts, documentText: h.manuscript, ask: "ask", workflow: "ai.instructions.workflows",
    }));
  });

  it("does not forecast a stale task into a request", async () => {
    await useAiTaskStore.getState().runTask("removed-pack.task");
    expect(assembleContext).not.toHaveBeenCalled();
    expect(useAiTaskStore.getState().error).toBe("ai.errors.taskNotFound");
  });
  it("uses the task's built-in instruction key", async () => {
    // i18n is mocked to echo keys, so this asserts *which* key was resolved.
    expect(await instructionOf("polish")).toBe("ai.instructions.polish");
  });

  it("treats a freeform task's built-in text as a prefix to the author's ask", async () => {
    // This is how a domain task gets its briefing without losing the request.
    // The workflow roster rides at the end of every full-toolset task (the
    // tier read_workflow ships with); i18n echoes the section's key here.
    expect(await instructionOf("agent", "整理设定")).toBe(
      "ai.instructions.agent\n\n整理设定\n\nai.instructions.workflows",
    );
  });

  it("sends only the ask when a freeform task has no built-in text", async () => {
    expect(await instructionOf("custom", "写点什么")).toBe("写点什么");
  });

  it("lets a prompt template override a non-freeform task's instruction", async () => {
    useAiStore.setState({
      prompts: [{ id: "p", name: "mine", scene: "polish", content: "MY POLISH PROMPT" }] as never,
    });
    expect(await instructionOf("polish")).toBe("MY POLISH PROMPT");
  });

  it("lets a prompt template override a freeform task's briefing, keeping the ask", async () => {
    // Freeform tasks used to skip the scene lookup entirely, which made a domain
    // task's prompt the one kind an author couldn't tune.
    useAiStore.setState({
      prompts: [{ id: "p", name: "mine", scene: "agent", content: "MY BRIEFING" }] as never,
    });
    // The override swaps the briefing; the workflow roster still applies — it
    // is tied to the tool tier, not to the briefing text.
    expect(await instructionOf("agent", "整理设定")).toBe(
      "MY BRIEFING\n\n整理设定\n\nai.instructions.workflows",
    );
  });
});

describe("state preflight at the actual writing position", () => {
  it("interprets a rewrite once for all drafts and separates the outgoing paragraph from established events", async () => {
    h.stateGroups = true;
    h.draftCount = 3;
    h.manuscript = "gown. puts on coat. exits.";
    useAiTaskStore.getState().setSelection("puts on coat.", { from: 6, to: 19 });
    await useAiTaskStore.getState().runTask("rewrite", undefined, undefined,
      { requirement: "she declines", stateBridgeChapter: null });
    expect(h.prepareStates).toHaveBeenCalledTimes(1);
    expect(h.prepareStates).toHaveBeenCalledWith(expect.objectContaining({
      acceptedText: "gown. ", instruction: "she declines", rewriteText: "puts on coat.", followingText: " exits.",
    }));
    expect(h.streams).toHaveLength(3);

    // Only the accepted editor contents feed the next run. Discarded candidates
    // never enter the prefix, and an undo restores the old source immediately.
    for (const text of ["gown. she declines. exits.", "gown. puts on coat. exits."]) {
      h.manuscript = text;
      await useAiTaskStore.getState().runTask("continue", undefined, undefined,
        { appendAnchor: text.length, stateBridgeChapter: null });
      expect(h.prepareStates).toHaveBeenLastCalledWith(expect.objectContaining({ acceptedText: text }));
    }
  });

  it.each([
    ["continue", "D:/Book#1/Aria#2", String.raw`d:\Book#1\ARIA#2`],
    ["rewrite", "//Host/Book#1/Aria#2", String.raw`\\host\Book#1\aria#2#LOOK#1.MD`],
  ])("carries a Windows pin outside the collection into %s state preflight", async (task, dir, pin) => {
    h.stateGroups = true;
    h.pinDir = dir;
    useAiTaskStore.getState().setSelection("document", { from: 0, to: 8 });
    await useAiTaskStore.getState().runTask(task, undefined, undefined, {
      manualLorePaths: [pin, dir + "#deleted.md"], stateBridgeChapter: null,
    });
    expect(h.prepareStates).toHaveBeenCalledWith(expect.objectContaining({
      explicitDirs: [dir], scope: ["elsewhere"],
    }));
    expect(h.streams.length + h.runAgent.mock.calls.length).toBeGreaterThan(0);
  });

  it("starts a standalone opening before the first character and skips general questions", async () => {
    h.stateGroups = true;
    await useAiTaskStore.getState().runTask("continue", undefined, undefined,
      { appendAnchor: 0, stateBridgeChapter: null });
    expect(h.prepareStates).toHaveBeenCalledWith(expect.objectContaining({ acceptedText: "" }));
    await useAiTaskStore.getState().runTask("custom", "discuss this dress");
    expect(h.prepareStates).toHaveBeenCalledTimes(1);
  });
});
