import { afterEach, describe, expect, it, vi } from "vitest";
import { listModels, saveModel, type Model, type Provider } from "../../../../lib/ai/configDb";
import { connOptions } from "../../../../lib/ai/conn";
import { streamCompletion } from "../../../../lib/ai";
import { providerFor, routeProvider, switchModelRoute, type RouteProfile } from "../../../../lib/ai/routes";
import {
  calibrateForm, calibrateParkedRoutes, calibratePdfInput, modelMediaCalibration,
  parkDrawerRoute, planModelCalibration, profileForDrawerRoute, routesForDrawerSave,
  routeFormFields, selectDrawerPreset, type CalibrationFields,
} from "../modelDrawerCalibration";

const channel: Provider = {
  id: "p", name: "Relay", baseUrl: "https://relay.example/v1beta",
  apiStandard: "gemini_compat", platform: "newapi", createdAt: 1,
  endpoints: [
    { family: "gemini", official: false },
    { family: "gemini_interactions", official: false },
  ],
};
const gemini = routeProvider(channel, "gemini")!;
const interactions = routeProvider(channel, "gemini_interactions")!;
const blank: CalibrationFields = {
  type: "text", contextSize: "", maxOutput: "", thinkingCategory: "auto",
  reasoningEffort: "default", thinkingBudget: "",
};

afterEach(() => vi.unstubAllGlobals());

describe("manual model media calibration", () => {
  it.each(["openai", "responses"] as const)("prefills Seed 2.1 Pro media on %s", (family) => {
    expect(modelMediaCalibration("volcengine-plan", "doubao-seed-2.1-pro", family))
      .toEqual({ type: "multimodal", pdfInput: true });
    expect(modelMediaCalibration("volcengine-plan", "doubao-seed-2.1-pro", "anthropic"))
      .toEqual({ type: undefined, pdfInput: undefined });
  });
  it.each(["openai", "responses"] as const)("uses Kimi Plan's measured %s route for manual additions", (family) => {
    expect(modelMediaCalibration("volcengine-plan", "kimi-k3.1-pro", family))
      .toEqual({ type: "multimodal", pdfInput: true });
  });

  it("retains platform-wide Doubao media defaults", () => {
    expect(modelMediaCalibration("volcengine-plan", "doubao-seed-2.0-lite", "responses"))
      .toEqual({ type: "multimodal", pdfInput: true });
  });

  it("does not promote the unmeasured Anthropic route or pay-as-you-go platform", () => {
    expect(modelMediaCalibration("volcengine-plan", "kimi-k3.1-pro", "anthropic"))
      .toEqual({ type: undefined, pdfInput: undefined });
    expect(modelMediaCalibration("volcengine", "kimi-k3.1-pro", "responses"))
      .toEqual({ type: undefined, pdfInput: undefined });
  });
});

describe("drawer model calibration", () => {
  it("fills new Gemini models and clears earlier automatic fields for an unknown ID", () => {
    const known = planModelCalibration({ modelId: " gemini-4-carbon ", provider: gemini, previous: {} })!;
    const seeded = calibrateForm(blank, known, {});
    expect(seeded).toMatchObject({ type: "multimodal", contextSize: "1M", maxOutput: "64K", thinkingCategory: "gemini3" });
    const unknown = planModelCalibration({ modelId: "author-local", provider: gemini, previous: known.next })!;
    expect(calibrateForm(seeded, unknown, {})).toEqual(blank);
    expect(calibratePdfInput(true, unknown, true)).toBe(true);
  });

  it("protects manually cleared fields during automatic calibration and resets them on explicit preset selection", () => {
    const handEdited: CalibrationFields = { ...blank, thinkingCategory: "off", reasoningEffort: "off", thinkingBudget: "128" };
    const edited = { type: true, contextSize: true, maxOutput: true, thinkingCategory: true };
    const auto = planModelCalibration({ modelId: "gemini-4-carbon", provider: gemini, previous: {} })!;
    expect(calibrateForm(handEdited, auto, edited)).toEqual(handEdited);
    const manual = planModelCalibration({
      modelId: "gemini-4-carbon", provider: gemini, previous: auto.next, manual: true,
    })!;
    expect(calibrateForm(handEdited, manual, edited)).toMatchObject({
      ...calibrateForm(blank, auto, {}), reasoningEffort: "default", thinkingBudget: "",
    });
  });

  it("does not overwrite an existing row or prefill its model limits when its ID changes", () => {
    const stored: CalibrationFields = { ...blank, type: "vision", maxOutput: "12K", thinkingCategory: "off", reasoningEffort: "off" };
    const previous = { id: "gemini-4-neon" };
    expect(planModelCalibration({ modelId: "GEMINI-4-NEON", provider: gemini, previous, existing: true })).toBeUndefined();
    const plan = planModelCalibration({ modelId: "gemini-4-carbon", provider: gemini, previous, existing: true })!;
    expect(calibrateForm(stored, plan, {})).toEqual(stored);
    expect(calibratePdfInput(false, plan)).toBe(false);
  });

  it("keeps a relay prefix and author name while selecting the same preset and recognizes image models", () => {
    const relay = { prefixes: [{ prefix: "[Relay]", upstream: "anti" as const }] };
    const selected = selectDrawerPreset("gemini-4-carbon", "[Relay]gemini-4-carbon", relay)!;
    expect([selected.modelId, selected.nameFor("Author name")]).toEqual(["[Relay]gemini-4-carbon", "Author name"]);
    const plan = planModelCalibration({ modelId: "gemini-nano-banana-3", provider: gemini, previous: {} })!;
    expect(calibrateForm(blank, plan, {})).toMatchObject({ type: "image", maxOutput: "32K" });
    expect(plan.preset?.imageThinking).toEqual(["minimal", "medium", "high"]);
  });

  it("keeps prior settings in a parked route across an ID edit and restores them on return", () => {
    const now: RouteProfile = { maxOutput: 2048, temperature: 0, thinkingCategory: "off", reasoningEffort: "off" };
    const other = { maxOutput: 4096, thinkingCategory: "gemini-interactions", thinkingBudget: 1234 } satisfies RouteProfile;
    const removed = { maxOutput: 512, reasoningEffort: "high" } satisfies RouteProfile;
    const parked = parkDrawerRoute({ gemini_interactions: other, anthropic: removed }, "gemini", "gemini_interactions", now);
    expect(profileForDrawerRoute(parked, gemini)).toEqual(now);
    expect(routeFormFields(profileForDrawerRoute(parked, gemini))).toMatchObject({
      maxOutput: "2K", temperature: "0", thinkingCategory: "off", reasoningEffort: "off",
    });
    const plan = planModelCalibration({ modelId: "gemini-4-carbon", provider: interactions, previous: { id: "custom" }, existing: true })!;
    const calibrated = calibrateParkedRoutes(parked, channel, "gemini-4-carbon", plan, {});
    expect(calibrated).toEqual({ gemini: now, anthropic: removed });
    expect(routesForDrawerSave(["gemini", "gemini_interactions"], "gemini_interactions", calibrated)).toEqual({ gemini: now });
    expect(parkDrawerRoute(calibrated, "gemini_interactions", "gemini", other))
      .toEqual({ gemini_interactions: other, anthropic: removed });
  });

  it("protects a new model's parked manual edits even if they equal the old preset", () => {
    const first = planModelCalibration({ modelId: "gemini-4-carbon", provider: gemini, previous: {} })!;
    const profile = profileForDrawerRoute({}, gemini, first.preset);
    const parked = parkDrawerRoute({}, "gemini", "gemini_interactions", profile);
    const unknown = planModelCalibration({ modelId: "author-local", provider: interactions, previous: first.next })!;
    expect(calibrateParkedRoutes(parked, channel, "author-local", unknown, {
      gemini: { maxOutput: true, thinkingCategory: true },
    })).toEqual({ gemini: profile });
    expect(calibrateParkedRoutes(parked, channel, "author-local", unknown, {})).toEqual({
      gemini: { maxOutput: undefined, thinkingCategory: undefined },
    });
  });

  it("uses family-specific preset categories and keeps their parameters on the wire after saving and reading", async () => {
    const id = "gemini-4-carbon";
    const plan = planModelCalibration({ modelId: id, provider: gemini, previous: {} })!;
    const first = profileForDrawerRoute({}, gemini, plan.preset);
    const other = profileForDrawerRoute({}, interactions, plan.preset);
    expect(first.thinkingCategory).toBe("gemini3");
    expect(other.thinkingCategory).toBe("gemini-interactions");
    const active = { ...other, reasoningEffort: "high" as const, maxOutput: 2048, temperature: 0.7 };
    const parked = parkDrawerRoute({}, "gemini", "gemini_interactions", { ...first, reasoningEffort: "low" });
    const model: Model = {
      id: "m", providerId: channel.id, modelId: id, name: id, type: "multimodal", enabled: true,
      priceIn: 0, priceCachedIn: 0, priceOut: 0,
      ...active, activeRoute: "gemini_interactions", routes: routesForDrawerSave(["gemini", "gemini_interactions"], "gemini_interactions", parked),
    };
    let row: Record<string, unknown>;
    const db = {
      async execute(sql: string, values: unknown[]) {
        const cols = /\(([^)]*)\)\s*VALUES/i.exec(sql)![1].split(",").map((name) => name.trim());
        row = Object.fromEntries(cols.map((name, i) => [name, values[i]]));
      },
      async select(sql: string) {
        return sql.includes("FROM models") ? [row] : [];
      },
    } as never;
    await saveModel(db, model);
    const [saved] = await listModels(db);
    expect(saved).toMatchObject({ ...active, routes: { gemini: { ...first, reasoningEffort: "low" } } });
    const fetch = vi.fn(async (url: string, _init: RequestInit) => new Response(url.endsWith("/interactions")
      ? 'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n'
      : 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n'));
    vi.stubGlobal("fetch", fetch);
    const send = (model: Model) => streamCompletion({
      ...connOptions({ model, provider: providerFor(model, [channel])!, apiKey: "key" }),
      messages: [{ role: "user", content: "Hello" }], onChunk: () => {},
    });
    await send(model);
    await send(saved);
    await send(switchModelRoute(model, channel, "gemini"));
    await send(switchModelRoute(saved, channel, "gemini"));
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).toMatchObject({
      model: id, store: false, generation_config: { max_output_tokens: 2048, thinking_level: "high" },
    });
    expect(bodies[1].generation_config).not.toHaveProperty("temperature");
    expect(bodies[3]).toEqual(bodies[2]);
    expect(bodies[3]).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } } });
  });
});
