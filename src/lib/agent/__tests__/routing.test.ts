import { describe, expect, it, vi } from "vitest";

const channel = vi.hoisted(() => ({ terminal: true }));
vi.mock("../../distribution", () => ({ terminalAvailable: () => channel.terminal, distributionAllows: () => true }));

/**
 * The PPTX Beta switch, flipped by hand. It reads a preference, and in a node
 * test there is no localStorage behind one — mocking the accessor keeps the
 * gate itself under test instead of the preference store.
 */
const beta = { on: false };
vi.mock("../../pptx/flag", () => ({ isPptxExportEnabled: () => beta.on }));

/** Same, for the Word-export Beta. */
const docxBeta = { on: false };
vi.mock("../../docx/flag", () => ({ isDocxExportEnabled: () => docxBeta.on }));

/** Same, for the Excel-export Beta. */
const xlsxBeta = { on: false };
vi.mock("../../xlsx/flag", () => ({ isXlsxExportEnabled: () => xlsxBeta.on }));

/** Same, for the translation Beta. */
const translateBeta = { on: false };
vi.mock("../../translate/flag", () => ({ isTranslateEnabled: () => translateBeta.on }));

/** Same, for the transcription Beta. */
const asrBeta = { on: false };
vi.mock("../../asr/flag", () => ({ isAsrEnabled: () => asrBeta.on }));

/** Same, for the 助手工具包模式 (orchestrator) Beta. */
const orchestratorBeta = { on: false };
vi.mock("../packFlag", () => ({
  isOrchestratorEnabled: () => orchestratorBeta.on,
}));

/** Same, for the 命令行 Beta — plus whether we are inside Tauri at all. */
const mcp = { on: false, servers: [] as { enabled: boolean }[] };
vi.mock("../../mcp/config", () => ({ isMcpEnabled: () => mcp.on, readMcpServers: () => mcp.servers }));
const cliBeta = { on: false };
vi.mock("../../cli/flag", () => ({ isCliEnabled: () => cliBeta.on }));
const googleSlides = { on: false, authorized: false };
vi.mock("../../googleSlides", () => ({
  isGoogleSlidesEnabled: () => googleSlides.on,
  isGoogleSlidesAuthorized: () => googleSlides.authorized,
}));
const platform = { tauri: true };
vi.mock("../../platform", () => ({
  get IS_TAURI() { return platform.tauri; },
  IS_WINDOWS: false,
  IS_MAC: false,
}));

import { routePlannedTools, routeTools } from "../routing";
import type { TaskWorkspaceHandle } from "../taskWorkspace";

/** Bindings that satisfy every kind's precondition — routing is what's under test. */
const MODELS = [
  { id: "m-search", providerId: "p", modelId: "s", name: "S", type: "text",
    priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true, serverTools: ["web_search"] },
  { id: "m-vision", providerId: "p", modelId: "v", name: "V", type: "multimodal",
    priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true },
  { id: "m-long", providerId: "p", modelId: "l", name: "L", type: "text",
    priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true },
  { id: "m-image", providerId: "p", modelId: "i", name: "I", type: "image",
    priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true },
  { id: "m-sakura", providerId: "p", modelId: "sakura", name: "Sakura", type: "text",
    priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true, translateFormat: "sakura" },
  { id: "m-asr", providerId: "p", modelId: "qwen-audio-3.0-asr-flash-filetrans", name: "ASR", type: "asr",
    priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true, asrFormat: "dashscope-filetrans" },
] as never;

/** Stand-in handle: routeTools only tests it for presence. */
const WS: TaskWorkspaceHandle = { taskId: null, ensure: async () => ({ taskId: "t", dir: "/d" }) };
import { AGENT_ASSIST_PRESET } from "../presets";
import { ROLEPLAY_PRESET, subAgentsFor } from "../../roleplay/presets";
import { withSessionOverrides, type SubAgentConfig, type SubAgentKind } from "../subagentModel";

const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
  search: { kind: "search", modelId: null, enabled: false },
  vision: { kind: "vision", modelId: null, enabled: false },
  longread: { kind: "longread", modelId: null, enabled: false },
  pdf: { kind: "pdf", modelId: null, enabled: false },
  imagegen: { kind: "imagegen", modelId: null, enabled: false },
  translate: { kind: "translate", modelId: null, enabled: false },
  writer: { kind: "writer", modelId: null, enabled: false },
  retrieval: { kind: "retrieval", modelId: null, enabled: false },
  asr: { kind: "asr", modelId: null, enabled: false },
};

describe("routeTools", () => {
  /**
   * The preset as it routes with nothing enabled: no drawing arm, no image
   * tools, and neither Beta export (a Beta feature is off until the author
   * says so — and off means the tool is absent, not refused).
   */
  const BASELINE_TOOLS = AGENT_ASSIST_PRESET.tools.filter(
    (t) => !["generate_image", "edit_image", "redraw_lore_image"].includes(t)
      && t !== "export_pptx"
      && t !== "export_docx"
      && t !== "export_xlsx"
      && t !== "read_doc_format",
  );

  it("keeps everything except the image tools when no subagents are active", () => {
    // The image tools are the imagegen subagent's — with no usable binding the
    // main model (which cannot draw) would only ever collect an error from them.
    const res = routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS);
    expect(res.tools).toEqual(BASELINE_TOOLS);
    expect(res.serverTools).toBe("final-round-off");
  });

  it("withholds the web server tools from the main agent when search subagent is active", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      search: { kind: "search", modelId: "m-search", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    // The web only: the code interpreter is nothing the search subagent can
    // do for the main model, so it stays.
    expect(res.serverTools).toBe("no-web");
    expect(res.tools).toContain("delegate");
    // Search only — the delegate description must not offer page reading.
    expect(res.searchReadsPages).toBe(false);
  });

  it("reports page reading only when the live search model declares web_extractor", () => {
    const reader = [
      ...(MODELS as unknown as object[]),
      { id: "m-reader", providerId: "p", modelId: "r", name: "R", type: "text",
        priceIn: 0, priceCachedIn: 0, priceOut: 0, enabled: true, serverTools: ["web_search", "web_extractor"] },
    ] as never;
    const on = { ...allDisabled, search: { kind: "search" as const, modelId: "m-reader", enabled: true } };
    // DashScope's host: page reading is DashScope's tool (lib/ai/platforms.ts).
    const provider = (apiStandard: string, baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1") =>
      [{ id: "p", name: "P", baseUrl, apiStandard }] as never;
    expect(routeTools(AGENT_ASSIST_PRESET, on, WS, reader, { providers: provider("openai_compat") }).searchReadsPages)
      .toBe(true);
    // The row still says web_extractor, but the provider was switched to a
    // wire the adapter drops it on — the run must not be promised pages.
    expect(routeTools(AGENT_ASSIST_PRESET, on, WS, reader, { providers: provider("anthropic_compat") }).searchReadsPages)
      .toBe(false);
    expect(routeTools(AGENT_ASSIST_PRESET, on, WS, reader, { providers: provider("openai_responses") }).searchReadsPages)
      .toBe(false);
    // Same standard on a relay: nothing spells extraction there — nor search,
    // so the search subagent isn't live and the main model keeps its tools.
    const relay = routeTools(AGENT_ASSIST_PRESET, on, WS, reader, { providers: provider("openai_compat", "https://relay.example/v1") });
    expect(relay.searchReadsPages).toBe(false);
    expect(relay.tools).not.toContain("delegate");
    // Provider row gone: unknown wire, no promise.
    expect(routeTools(AGENT_ASSIST_PRESET, on, WS, reader, { providers: [] }).searchReadsPages).toBe(false);
    // No provider list at all is the pricing path: the row decides, which can
    // only over-count the description.
    expect(routeTools(AGENT_ASSIST_PRESET, on, WS, reader).searchReadsPages).toBe(true);
    // Bound but switched off: not live, so nothing to read pages through.
    const off = { ...on, search: { ...on.search, enabled: false } };
    expect(routeTools(AGENT_ASSIST_PRESET, off, WS, reader, { providers: provider("openai_compat") }).searchReadsPages)
      .toBe(false);
  });

  it("strips read_image and read_lore_image from main agent when vision subagent is active", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      vision: { kind: "vision", modelId: "m-vision", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).not.toContain("read_image");
    expect(res.tools).not.toContain("read_lore_image");
    expect(res.tools).toContain("delegate");
  });

  it("does not add delegate tool if hasWorkspace is false", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      search: { kind: "search", modelId: "m-search", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, undefined, MODELS);
    expect(res.tools).not.toContain("delegate");
  });
  // ── "Enabled" is not "usable" ────────────────────────────────────────────

  it("ignores a search subagent whose model cannot browse", () => {
    // Acting on the flag alone took the MAIN model's browsing away
    // (serverTools: "off") and handed back a subagent that refuses — strictly
    // worse than leaving the switch alone.
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      search: { kind: "search", modelId: "m-long", enabled: true },  // no web_search
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.serverTools).toBe("final-round-off");
    expect(res.tools).not.toContain("delegate");
  });

  it("ignores a vision subagent bound to a text-only model", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      vision: { kind: "vision", modelId: "m-long", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).toContain("read_image");
    expect(res.tools).not.toContain("delegate");
  });

  it("ignores a subagent whose bound model was deleted", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      longread: { kind: "longread", modelId: "gone", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).not.toContain("delegate");
  });

  // ── Image generation ─────────────────────────────────────────────────────

  it("hands the image tools to a usable imagegen subagent", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      imagegen: { kind: "imagegen", modelId: "m-image", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).toContain("generate_image");
    expect(res.tools).toContain("edit_image");
    // Both editors, or neither: they are one capability split across two names
    // so the model can tell a gallery picture from a file.
    expect(res.tools).toContain("redraw_lore_image");
  });

  it("does not add delegate for imagegen alone — it has no conversational sub-run", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      imagegen: { kind: "imagegen", modelId: "m-image", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).not.toContain("delegate");
  });

  it("ignores an imagegen subagent bound to a text model", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      imagegen: { kind: "imagegen", modelId: "m-long", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).not.toContain("generate_image");
  });

  it("keeps drawing and seeing independent — vision strips reads, not draws", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      vision: { kind: "vision", modelId: "m-vision", enabled: true },
      imagegen: { kind: "imagegen", modelId: "m-image", enabled: true },
    };
    const res = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(res.tools).not.toContain("read_image");
    expect(res.tools).toContain("generate_image");
  });

  // ── Session chips ────────────────────────────────────────────────────────

  it("a chip switched off this conversation takes the routing with it", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      search: { kind: "search", modelId: "m-search", enabled: true },
      vision: { kind: "vision", modelId: "m-vision", enabled: true },
    };
    const on = routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS);
    expect(on.serverTools).toBe("no-web");
    expect(on.tools).not.toContain("read_image");

    // Disabling search must hand browsing back to the main model; disabling
    // vision must hand the image tools back. This is the whole point of the
    // chips — the composer and the delegate resolver read the same value.
    const off = routeTools(
      AGENT_ASSIST_PRESET,
      withSessionOverrides(subs, ["search", "vision"]),
      WS,
      MODELS,
    );
    expect(off.serverTools).toBe("final-round-off");
    expect(off.tools).toContain("read_image");
    expect(off.tools).not.toContain("delegate");
  });

  it("session overrides only subtract — a chip cannot enable what Settings did not", () => {
    const restored = withSessionOverrides(allDisabled, []);
    expect(routeTools(AGENT_ASSIST_PRESET, restored, WS, MODELS).tools)
      .toEqual(BASELINE_TOOLS);
    // And an override for a kind that was never on is a no-op, not a toggle-on.
    const stillOff = withSessionOverrides(allDisabled, ["search"]);
    expect(stillOff.search.enabled).toBe(false);
  });

  it("an imagegen chip switched off takes the image tools with it", () => {
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      imagegen: { kind: "imagegen", modelId: "m-image", enabled: true },
    };
    const off = routeTools(
      AGENT_ASSIST_PRESET,
      withSessionOverrides(subs, ["imagegen"]),
      WS,
      MODELS,
    );
    expect(off.tools).not.toContain("generate_image");
    expect(off.tools).not.toContain("edit_image");
    expect(off.tools).not.toContain("redraw_lore_image");
  });

  // ── Planned routing (estimation before the run) ──────────────────────────

  it("routePlannedTools predicts delegate without needing a handle", () => {
    // The chat surface creates its workspace at run start, so an estimate
    // taken while idle must match what routeTools produces once it exists.
    const subs: Record<SubAgentKind, SubAgentConfig> = {
      ...allDisabled,
      search: { kind: "search", modelId: "m-search", enabled: true },
    };
    const planned = routePlannedTools(AGENT_ASSIST_PRESET, subs, MODELS);
    expect(planned.tools).toContain("delegate");
    expect(planned).toEqual(routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS));
  });

  it("routePlannedTools matches run-time routing with nothing enabled too", () => {
    expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS))
      .toEqual(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS));
  });
});

describe("the PPTX export Beta gate", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };

  it("withholds export_pptx entirely while the switch is off", () => {
    // Absent rather than refused: a tool the model can see but that always
    // answers "not enabled" reads as the assistant being broken, and costs a
    // round to find out. Same rule the image tools follow.
    beta.on = false;
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).not.toContain("export_pptx");
  });

  it("offers it once the author turns it on", () => {
    beta.on = true;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).toContain("export_pptx");
      // The estimator has to predict the same toolset, or the context meter
      // disagrees with the request that follows it.
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS).tools).toContain("export_pptx");
    } finally {
      beta.on = false;
    }
  });

  it("withholds both Word tools entirely while its own switch is off", () => {
    // read_doc_format goes too: on its own it can only answer about formats
    // nobody can export, which reads as the assistant being broken.
    docxBeta.on = false;
    const tools = routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools;
    expect(tools).not.toContain("export_docx");
    expect(tools).not.toContain("read_doc_format");
  });

  it("offers export_docx once the author turns it on", () => {
    docxBeta.on = true;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).toContain("export_docx");
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).toContain("read_doc_format");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS).tools).toContain("export_docx");
    } finally {
      docxBeta.on = false;
    }
  });

  it("withholds export_xlsx entirely while its own switch is off", () => {
    xlsxBeta.on = false;
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).not.toContain("export_xlsx");
  });

  it("offers export_xlsx once the author turns it on", () => {
    xlsxBeta.on = true;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).toContain("export_xlsx");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS).tools).toContain("export_xlsx");
    } finally {
      xlsxBeta.on = false;
    }
  });

  it("the three Beta exports are independent switches", () => {
    // One Beta turning on must not drag the others in: they are separate
    // features, and an author who wants slides has asked for neither Word nor
    // Excel.
    beta.on = true;
    try {
      const tools = routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools;
      expect(tools).toContain("export_pptx");
      expect(tools).not.toContain("export_docx");
      expect(tools).not.toContain("export_xlsx");
    } finally {
      beta.on = false;
    }
  });
});


describe("the translation gate", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };
  const bound: Record<SubAgentKind, SubAgentConfig> = {
    ...allDisabled,
    translate: { kind: "translate", modelId: "m-sakura", enabled: true },
  };

  const withBeta = (on: boolean, run: () => void) => {
    translateBeta.on = on;
    try { run(); } finally { translateBeta.on = false; }
  };

  it("needs BOTH the Beta switch and a binding — neither alone offers the tool", () => {
    withBeta(false, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS).tools).not.toContain("translate");
    });
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).not.toContain("translate");
    });
  });

  it("offers it when both are in place", () => {
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS).tools).toContain("translate");
      // The estimator must predict the same toolset, or the context meter
      // disagrees with the request that follows it.
      expect(routePlannedTools(AGENT_ASSIST_PRESET, bound, MODELS).tools).toContain("translate");
    });
  });

  it("ignores a binding to an ordinary model", () => {
    // The failure this prevents is silent: a general model handed Sakura's
    // fixed template answers something plausible, so nothing errors and the
    // author reads a worse translation as the feature working.
    withBeta(true, () => {
      const subs: Record<SubAgentKind, SubAgentConfig> = {
        ...allDisabled,
        translate: { kind: "translate", modelId: "m-long", enabled: true },
      };
      expect(routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS).tools).not.toContain("translate");
    });
  });

  it("never adds delegate for translate alone — it holds no conversation", () => {
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS).tools).not.toContain("delegate");
    });
  });

  it("needs no task workspace — nothing is written to one", () => {
    // Unlike `delegate`, whose findings have to land in a note somewhere.
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, bound, undefined, MODELS).tools).toContain("translate");
    });
  });
});


/**
 * The writer is the one subagent that changes no tool at all — it changes how
 * the run *ends*. So the whole of its routing is one field, and every way of
 * getting that field wrong is a switch that silently does nothing.
 */
describe("routeTools — writer handoff", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };
  const bound: Record<SubAgentKind, SubAgentConfig> = {
    ...allDisabled,
    writer: { kind: "writer", modelId: "m-long", enabled: true },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };

  it("keeps the preset's own ending when the surface has not opted in", () => {
    // Roleplay and the AiPanel run presets that never asked for this, and one
    // of them shares its preset object with the chat assistant.
    const res = routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS);
    expect(res.finishPolicy).toBe(AGENT_ASSIST_PRESET.finishPolicy);
  });

  it("keeps it when the surface opted in but nothing is bound", () => {
    const res = routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { handoff: true });
    expect(res.finishPolicy).toBe("force-text");
  });

  it("hands off when the surface opted in and a usable writer is bound", () => {
    const res = routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS, { handoff: true });
    expect(res.finishPolicy).toBe("handoff");
  });

  it("ignores a binding to a model that cannot write prose", () => {
    // Enabled-but-unusable is the failure `subAgentModel` exists to catch, and
    // here it would leave the run with no ending anyone can produce.
    for (const modelId of ["m-image", "m-sakura"]) {
      const subs: Record<SubAgentKind, SubAgentConfig> = {
        ...allDisabled,
        writer: { kind: "writer", modelId, enabled: true },
        retrieval: { kind: "retrieval", modelId: null, enabled: false },
        asr: { kind: "asr", modelId: null, enabled: false },
      };
      expect(routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS, { handoff: true }).finishPolicy)
        .toBe("force-text");
    }
  });

  it("changes nothing about the toolset", () => {
    const off = routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { handoff: true });
    const on = routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS, { handoff: true });
    expect(on.tools).toEqual(off.tools);
    expect(on.serverTools).toBe(off.serverTools);
  });

  it("is switched off for this conversation by the session chip, like every other kind", () => {
    const subs = withSessionOverrides(bound, ["writer"]);
    expect(routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS, { handoff: true }).finishPolicy)
      .toBe("force-text");
  });

  it("needs no task workspace — the writer writes no notes", () => {
    expect(routeTools(AGENT_ASSIST_PRESET, bound, undefined, MODELS, { handoff: true }).finishPolicy)
      .toBe("handoff");
  });
});

/**
 * ask_author rides on whether the surface can render the question card — a
 * per-surface opt-in like `handoff`, appended like `translate`. Off must mean
 * ABSENT: a batch run blocked on an invisible card would hang the whole sweep.
 */
describe("routeTools — ask_author", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };

  it("is absent unless the surface says it can render the question card", () => {
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools)
      .not.toContain("ask_author");
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { askAuthor: false }).tools)
      .not.toContain("ask_author");
  });

  it("is appended when the surface opts in — in the planning view too", () => {
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { askAuthor: true }).tools)
      .toContain("ask_author");
    expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS, { askAuthor: true }).tools)
      .toContain("ask_author");
  });
});

/**
 * run_pack needs THREE yeses: the dev flag (tool-pack-plan slice 2 ships it
 * dark), the surface's opt-in (only chat threads selfConn + the approval
 * channels through ToolContext), and a workspace (the pack's material bus).
 * Any single no must mean absent — same argument as every Beta above.
 */
describe("routeTools — run_pack", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };

  it("is absent while the Beta is off, even for an opted-in surface", () => {
    orchestratorBeta.on = false;
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { packs: true }).tools)
      .not.toContain("run_pack");
  });

  it("is absent for a surface that did not opt in, even with the Beta on", () => {
    orchestratorBeta.on = true;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools)
        .not.toContain("run_pack");
    } finally {
      orchestratorBeta.on = false;
    }
  });

  it("is absent without a workspace — a pack has no material bus to run on", () => {
    orchestratorBeta.on = true;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, undefined, MODELS, { packs: true }).tools)
        .not.toContain("run_pack");
    } finally {
      orchestratorBeta.on = false;
    }
  });

  it("is appended when Beta + opt-in + workspace all hold — planning view too", () => {
    // The thin tier's ONLY write path: an orchestrator run without run_pack
    // could read and never act.
    orchestratorBeta.on = true;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { packs: true }).tools)
        .toContain("run_pack");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS, { packs: true }).tools)
        .toContain("run_pack");
    } finally {
      orchestratorBeta.on = false;
    }
  });
});

/**
 * The roleplay character's allowlist, end to end through `routeTools`.
 *
 * Its own unit test lives beside the preset; this one is here because the leak
 * it guards against was a property of THIS function — `DELEGATE_KINDS.some(live)`
 * is four-of-a-kind, so a longread subagent the author turned on for the chat
 * assistant handed a roleplay character `delegate`, whose longread sub-preset is
 * `read_file` / `search_text` / `list_files`: the one thing that preset's own
 * comment says a character must never do, one level of indirection down.
 */
describe("routeTools for a roleplay character", () => {
  const off: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };
  const routeCharacter = (subs: Record<SubAgentKind, SubAgentConfig>) =>
    routeTools(ROLEPLAY_PRESET, subAgentsFor("character", subs), WS, MODELS);

  it("gets no delegate from a longread or search subagent", () => {
    const res = routeCharacter({
      ...off,
      longread: { kind: "longread", modelId: "m-long", enabled: true },
      search: { kind: "search", modelId: "m-search", enabled: true },
    });
    expect(res.tools).not.toContain("delegate");
    // The main model keeps its own browsing: nothing took it over.
    expect(res.serverTools).toBe("off");
  });

  /**
   * Vision is the one kind on the allowlist, and this is why it is there:
   * 02-design §8 — vision live strips `read_image`, so without `delegate` the
   * character's ability to look at a picture would vanish rather than move.
   */
  it("still gets delegate from vision — the whole reason the allowlist has one entry", () => {
    const res = routeCharacter({
      ...off,
      vision: { kind: "vision", modelId: "m-vision", enabled: true },
    });
    expect(res.tools).toContain("delegate");
    expect(res.tools).not.toContain("read_image");
  });

  it("is never handed the translate tool", () => {
    translateBeta.on = true;
    try {
      const res = routeCharacter({
        ...off,
        translate: { kind: "translate", modelId: "m-sakura", enabled: true },
      });
      expect(res.tools).not.toContain("translate");
    } finally {
      translateBeta.on = false;
    }
  });

  // The narrator is the control: reading and researching is its job.
  it("leaves the narrator's own delegate alone", () => {
    const subs = {
      ...off,
      longread: { kind: "longread" as const, modelId: "m-long", enabled: true },
    };
    const res = routeTools(ROLEPLAY_PRESET, subAgentsFor("narrator", subs), WS, MODELS);
    expect(res.tools).toContain("delegate");
  });
});

/**
 * 「谁来读图」只判一次——摘掉 `read_image` 的同一处，也把答案交出去。消费者是
 * `ToolContext.visionDelegate`：一份**清单**要说出真正走得通的那条路，而
 * `multimodal` 在识图子代理开着时，是错的那个模型的属性。
 */
describe("routeTools.visionDelegate", () => {
  const off: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };

  it("is false with no vision subagent", () => {
    expect(routeTools(AGENT_ASSIST_PRESET, off, WS, MODELS).visionDelegate).toBe(false);
  });

  it("is true exactly when the image tools were stripped", () => {
    const res = routeTools(AGENT_ASSIST_PRESET, {
      ...off,
      vision: { kind: "vision", modelId: "m-vision", enabled: true },
    }, WS, MODELS);
    expect(res.visionDelegate).toBe(true);
    expect(res.tools).not.toContain("read_lore_image");
  });

  // 开着但绑的模型读不了图 —— 工具没被摘，就不该说有人接手了。
  it("is false for an enabled vision subagent bound to a text-only model", () => {
    const res = routeTools(AGENT_ASSIST_PRESET, {
      ...off,
      vision: { kind: "vision", modelId: "m-long", enabled: true },
    }, WS, MODELS);
    expect(res.visionDelegate).toBe(false);
    expect(res.tools).toContain("read_lore_image");
  });
});

/**
 * `transcribe_audio` is appended on translate's rule — a Beta flag AND a bound
 * `asr` model — and, like translate, the raw preset never lists it, so the
 * routed set is the only place a test can see it (routing.ts).
 */
describe("routeTools — transcribe_audio (audio transcription Beta)", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };
  const bound: Record<SubAgentKind, SubAgentConfig> = {
    ...allDisabled,
    asr: { kind: "asr", modelId: "m-asr", enabled: true },
  };
  const withBeta = (on: boolean, run: () => void) => {
    asrBeta.on = on;
    try { run(); } finally { asrBeta.on = false; }
  };

  it("needs BOTH the Beta switch and a binding", () => {
    withBeta(false, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS).tools).not.toContain("transcribe_audio");
    });
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).not.toContain("transcribe_audio");
    });
  });

  it("offers it when both are in place, to the planner too", () => {
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS).tools).toContain("transcribe_audio");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, bound, MODELS).tools).toContain("transcribe_audio");
    });
  });

  it("ignores a binding to an ordinary model, and never adds delegate for asr alone", () => {
    withBeta(true, () => {
      const subs: Record<SubAgentKind, SubAgentConfig> = {
        ...allDisabled,
        asr: { kind: "asr", modelId: "m-long", enabled: true },
      };
      expect(routeTools(AGENT_ASSIST_PRESET, subs, WS, MODELS).tools).not.toContain("transcribe_audio");
      expect(routeTools(AGENT_ASSIST_PRESET, bound, WS, MODELS).tools).not.toContain("delegate");
    });
  });
});

/**
 * run_command needs THREE yeses too (shell-command-plan §1 不变量 4–5): the
 * surface can render the approval card, the author turned the Beta on, and
 * there is a shell to run in — the browser dev server has none. Any single no
 * must mean absent; a tool that is visible and always refuses reads as broken.
 */
describe("routeTools — run_command", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };
  const withBeta = (on: boolean, run: () => void) => {
    cliBeta.on = on;
    try { run(); } finally { cliBeta.on = false; }
  };

  it("is absent while the Beta is off, even for an opted-in surface", () => {
    withBeta(false, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { commands: true }).tools)
        .not.toContain("run_command");
    });
  });

  it("is absent for a surface that did not opt in, even with the Beta on", () => {
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).not.toContain("run_command");
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { commands: false }).tools)
        .not.toContain("run_command");
    });
  });

  it("is absent outside Tauri — the browser has no shell", () => {
    platform.tauri = false;
    try {
      withBeta(true, () => {
        expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { commands: true }).tools)
          .not.toContain("run_command");
      });
    } finally {
      platform.tauri = true;
    }
  });

  it("is appended when all three hold — in the planning view too, and without a workspace", () => {
    withBeta(true, () => {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { commands: true }).tools)
        .toContain("run_command");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS, { commands: true }).tools)
        .toContain("run_command");
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, undefined, MODELS, { commands: true }).tools)
        .toContain("run_command");
    });
  });

  it("never reaches the roleplay preset — no surface there opts in", () => {
    withBeta(true, () => {
      expect(routeTools(ROLEPLAY_PRESET, subAgentsFor("character", allDisabled), WS, MODELS).tools)
        .not.toContain("run_command");
    });
  });
});


describe("MCP surface routing", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };
  it("exposes only MCP configuration on an explicit desktop settings turn", () => {
    const options = { mcp: true, commands: true, packs: true, handoff: true, mcpSettings: true };
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, options)).toMatchObject({
      tools: ["manage_mcp_settings"], serverTools: "off", finishPolicy: "force-text",
    });
    expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS, options).tools).toEqual(["manage_mcp_settings"]);
    expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { mcp: true }).tools).not.toContain("manage_mcp_settings");
    platform.tauri = false;
    try {
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, options).tools).toEqual([]);
    } finally { platform.tauri = true; }
  });
  it("requires Beta, an enabled server, Tauri and an approval surface, and prices the same tools", () => {
    const tools = () => routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { mcp: true }).tools;
    try {
      expect(tools()).not.toContain("call_mcp_tool");
      mcp.on = true;
      expect(tools()).not.toContain("call_mcp_tool");
      mcp.servers = [{ enabled: false }];
      expect(tools()).not.toContain("call_mcp_tool");
      mcp.servers = [{ enabled: true }];
      expect(tools()).toContain("discover_mcp_tools");
      expect(tools()).toContain("call_mcp_tool");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS, { mcp: true }).tools).toEqual(tools());
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools).not.toContain("call_mcp_tool");
      platform.tauri = false;
      expect(tools()).not.toContain("call_mcp_tool");
    } finally { mcp.on = false; mcp.servers = []; platform.tauri = true; }
  });
});

it("store strips terminal even from an old preset and an enabled imported preference", () => {
  channel.terminal = false;
  cliBeta.on = true;
  platform.tauri = true;
  try {
    const old = { ...AGENT_ASSIST_PRESET, tools: [...AGENT_ASSIST_PRESET.tools, "run_command" as const] };
    const routed = routeTools(old, allDisabled, WS, MODELS, { commands: true });
    expect(routed.tools).not.toContain("run_command");
    expect(routed.tools).toContain("read_file");
    expect(routePlannedTools(old, allDisabled, MODELS, { commands: true }).tools).not.toContain("run_command");
  } finally { channel.terminal = true; cliBeta.on = false; }
});

describe("routeTools — Google Slides", () => {
  const allDisabled: Record<SubAgentKind, SubAgentConfig> = {
    search: { kind: "search", modelId: null, enabled: false },
    vision: { kind: "vision", modelId: null, enabled: false },
    longread: { kind: "longread", modelId: null, enabled: false },
    pdf: { kind: "pdf", modelId: null, enabled: false },
    imagegen: { kind: "imagegen", modelId: null, enabled: false },
    translate: { kind: "translate", modelId: null, enabled: false },
    writer: { kind: "writer", modelId: null, enabled: false },
    retrieval: { kind: "retrieval", modelId: null, enabled: false },
    asr: { kind: "asr", modelId: null, enabled: false },
  };

  it("requires Beta, authorization, Tauri, and an approval surface; mirrors in routePlannedTools", () => {
    const tools = () => routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS, { googleSlides: true }).tools;
    try {
      expect(tools()).not.toContain("google_slides_read");
      googleSlides.on = true;
      expect(tools()).not.toContain("google_slides_read");
      googleSlides.authorized = true;
      expect(tools()).toContain("google_slides_read");
      expect(tools()).toContain("google_slides_create");
      expect(tools()).toContain("google_slides_edit");
      expect(routePlannedTools(AGENT_ASSIST_PRESET, allDisabled, MODELS, { googleSlides: true }).tools)
        .toContain("google_slides_edit");
      expect(routeTools(AGENT_ASSIST_PRESET, allDisabled, WS, MODELS).tools)
        .not.toContain("google_slides_edit");
      platform.tauri = false;
      expect(tools()).not.toContain("google_slides_read");
    } finally {
      googleSlides.on = false;
      googleSlides.authorized = false;
      platform.tauri = true;
    }
  });
});
