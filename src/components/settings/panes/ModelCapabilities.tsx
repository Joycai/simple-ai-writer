import type { Provider } from "../../../lib/ai/configDb";
import type { Wire } from "../../../lib/ai/platforms";
import { useTranslation } from "react-i18next";
import { type ProtocolFamily } from "../../../lib/ai/types";
import { distributionAllows } from "../../../lib/distribution";
import { SERVER_TOOL_IDS, type ServerToolId } from "../../../lib/ai/serverTools";
import { hasAnyServerTool, hasCapability, type CapabilityId } from "../../../lib/ai/capabilities";
import { capabilityModelOf, type RelayUpstreamChoice } from "../../../lib/ai/relayUpstream";
import { routeProvider } from "../../../lib/ai/routes";
import { jsonModeCeiling, structuredOutputModesFor, type StructuredOutputMode } from "../../../lib/ai/jsonMode";
import { canSeeImages, TRANSLATE_FORMATS } from "../../../lib/ai/configDb";
import { MAX_VIDEO_FPS, MIN_VIDEO_FPS } from "../../../lib/ai/videoInput";
import { DashChip, Field, Fold, Section, Subhead, ToggleField } from "./ModelDrawerBits";
import s from "./ModelDrawer.module.css";
import { CapabilityMatrix } from "./CapabilityMatrix";
import { type ModelSectionControls } from "./modelSectionKeys";

/** A matrix row's name — the same words as the control it stands for. */
const MATRIX_ROW_KEY: Partial<Record<CapabilityId, string>> = {
  pdfInput: "aiConfig.models.pdfInputLabel",
  vlHighResolution: "aiConfig.models.vlHiResLabel",
  videoInput: "aiConfig.models.videoInputLabel",
  videoFps: "aiConfig.models.videoFpsLabel",
  structuredOutput: "aiConfig.models.soLabel",
  jsonSchema: "aiConfig.models.soJsonSchema",
  textVerbosity: "aiConfig.models.verbosityLabel",
};

/**
 * A server tool's hint where the wire changes what it says — the spelling, the
 * conditions, the billing. Per family, looked up rather than branched on: the
 * tool is the same permission on every route, only its sentence differs.
 */
const SEARCH_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.serverToolsHintOpenai",
  responses: "aiConfig.models.serverToolsHintResponses",
  gemini: "aiConfig.models.serverToolsHintGemini",
  gemini_interactions: "aiConfig.models.serverToolsHintGeminiInteractions",
  anthropic: "aiConfig.models.serverToolsHint",
  // The same `enable_search`, inside the native `parameters`.
  dashscope: "aiConfig.models.serverToolsHintDashscope",
};
const EXTRACT_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.serverToolsHintExtractor",
  responses: "aiConfig.models.serverToolsHintExtractor",
  gemini: "aiConfig.models.serverToolsHintExtractorGemini",
  gemini_interactions: "aiConfig.models.serverToolsHintExtractorGeminiInteractions",
  anthropic: "aiConfig.models.serverToolsHintExtractor",
  dashscope: "aiConfig.models.serverToolsHintExtractor",
};
const CODE_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.serverToolsHintCodeInterpreter",
  responses: "aiConfig.models.serverToolsHintCodeInterpreterResponses",
  gemini: "aiConfig.models.serverToolsHintCodeInterpreterGemini",
  gemini_interactions: "aiConfig.models.serverToolsHintCodeInterpreterGeminiInteractions",
  anthropic: "aiConfig.models.serverToolsHintCodeInterpreter",
  dashscope: "aiConfig.models.serverToolsHintCodeInterpreter",
};
const SO_HINT_KEY: Record<ProtocolFamily, string> = {
  openai: "aiConfig.models.briefSoOpenai",
  responses: "aiConfig.models.briefSoOpenai",
  dashscope: "aiConfig.models.briefSoOpenai",
  anthropic: "aiConfig.models.briefSoAnthropic",
  gemini: "aiConfig.models.briefSoGemini",
  gemini_interactions: "aiConfig.models.briefSoGeminiInteractions",
};

export const SO_LABEL_KEY: Record<StructuredOutputMode, string> = {
  off: "aiConfig.models.soOff",
  json_object: "aiConfig.models.soJsonObject",
  json_schema: "aiConfig.models.soJsonSchema",
};

interface ModelCapabilitiesProps {
  controls: ModelSectionControls;
  labels: {
    capsNames: string[];
  };
  model: {
    family: ProtocolFamily | undefined;
    provider: Provider | undefined;
    curWire: Wire | undefined;
    capModel: ReturnType<typeof capabilityModelOf>;
    upstreamChoice: RelayUpstreamChoice;
  };
  routes: {
    channel: Provider | undefined;
    multiRoute: boolean;
    channelRoutes: ProtocolFamily[];
    routeWire: (f: ProtocolFamily) => Wire | undefined;
    route: ProtocolFamily | undefined;
  };
  features: {
    soWire: boolean;
    soAutoLifted: boolean;
    soChoices: StructuredOutputMode[];
    translateWire: boolean;
  };
  tools: {
    serverTools: ServerToolId[];
    toolWire: Wire | undefined;
    shownServerTools: ServerToolId[];
    offersServerTool: (id: ServerToolId) => boolean;
    upstreamRefuses: (w: Wire | undefined, id: CapabilityId) => string | undefined;
    platformName: string;
    unmeasuredToolHint: (id: ServerToolId) => string;
    setServerTools: React.Dispatch<React.SetStateAction<ServerToolId[]>>;
    notSentHint: (id: CapabilityId, m: Parameters<typeof hasCapability>[2]) => string;
  };
  inputs: {
    pdfInput: boolean;
    vlHighResolution: boolean;
    videoInput: boolean;
    videoFpsText: string;
    mediaEdited: React.RefObject<{ type: boolean; pdf: boolean; }>;
    setPdfInput: React.Dispatch<React.SetStateAction<boolean>>;
    setVlHighResolution: React.Dispatch<React.SetStateAction<boolean>>;
    setVideoInput: React.Dispatch<React.SetStateAction<boolean>>;
    setVideoFpsText: React.Dispatch<React.SetStateAction<string>>;
  };
  available: {
    pdfWire: boolean;
    vlHiResWire: boolean;
    videoWire: boolean;
    videoFpsWire: boolean;
  };
}

export function ModelCapabilities({
  controls: { form, setForm, open, toggleSection, whyProps, inputCls, routeScope },
  labels: { capsNames },
  model: { family, provider, curWire, capModel, upstreamChoice },
  routes: { channel, multiRoute, channelRoutes, routeWire, route },
  features: { soWire, soAutoLifted, soChoices, translateWire },
  tools: { serverTools, toolWire, shownServerTools, offersServerTool, upstreamRefuses,
    platformName, unmeasuredToolHint, setServerTools, notSentHint },
  inputs: { pdfInput, vlHighResolution, videoInput, videoFpsText, mediaEdited, setPdfInput,
    setVlHighResolution, setVideoInput, setVideoFpsText },
  available: { pdfWire, vlHiResWire, videoWire, videoFpsWire },
}: ModelCapabilitiesProps) {
  const { t } = useTranslation();
  const soHint = family ? t(SO_HINT_KEY[family]) : t("aiConfig.models.briefSoOpenai");
  // What this endpoint has refused (the learned store, capability/learned.ts): a
  // measurement, so it outranks the resolved-config note — the author sees
  // what is actually being sent, and that their pick did not take.
  const soCeiling = provider
    ? jsonModeCeiling({ standard: provider.apiStandard, baseUrl: provider.baseUrl, modelId: form.modelId })
    : undefined;
  const soNote = soCeiling
    ? {
        note: t("aiConfig.models.noteSoCeiling", {
          refused: t(SO_LABEL_KEY[soCeiling === "off" ? "json_object" : "json_schema"]),
          // The tier actually sent: a json_object cap is the cue alone where
          // the family has no such tier.
          mode: t(SO_LABEL_KEY[structuredOutputModesFor(curWire!).includes(soCeiling) ? soCeiling : "off"]),
        }),
        noteTone: "faint" as const,
      }
    : form.structuredOutput !== "auto" || !soWire
      ? undefined
      : soAutoLifted
        ? { note: t("aiConfig.models.noteSoSchema"), noteTone: "ok" as const }
        : { note: t("aiConfig.models.noteSoJson"), noteTone: "muted" as const };

  // Every tool some route of this channel spells, or the model declares — the
  // matrix rows (屏 05). Columns are the channel's routes.
  const matrixTools = multiRoute
    ? SERVER_TOOL_IDS.filter((id) => serverTools.includes(id)
      || channelRoutes.some((f) => { const w = routeWire(f); return !!w && hasCapability(id, w); }))
    : [];
  // The other matrices (屏 05, generalised): a row per capability some route
  // of this channel has, or the model declares — so a declaration a route
  // can't say is visible there too. Single-route channels have nothing to
  // compare; the switches' own hints speak for the one route.
  const matrixRows = (ids: readonly CapabilityId[], declared: Partial<Record<CapabilityId, boolean>>) => multiRoute
    ? ids.filter((id) => declared[id]
      || channelRoutes.some((f) => { const w = routeWire(f); return !!w && hasCapability(id, w, { ...capModel, type: form.type }); }))
    : [];
  const matrixInput = matrixRows(["pdfInput", "vlHighResolution", "videoInput", "videoFps"], {
    pdfInput, vlHighResolution, videoInput, videoFps: videoInput && videoFpsText.trim() !== "",
  });
  const matrixOutput = matrixRows(["structuredOutput", "jsonSchema", "textVerbosity"], {
    structuredOutput: form.structuredOutput !== "auto", jsonSchema: form.structuredOutput === "json_schema",
    textVerbosity: form.textVerbosity !== "auto",
  });
  const matrixProps = (current: ProtocolFamily) => ({
    routes: channelRoutes, current, wireFor: routeWire, modelId: form.modelId, type: form.type, relayUpstream: upstreamChoice,
    baseUrlFor: (f: ProtocolFamily) => (channel ? routeProvider(channel, f)?.baseUrl : undefined),
  });
  return (
    <>
      <Section
        label={t("aiConfig.models.secCaps")}
        open={open.caps}
        onToggle={() => toggleSection("caps")}
        summary={capsNames.length ? capsNames.join(" · ") : t("aiConfig.models.secCapsUnset")}
        unset={capsNames.length === 0}
      >
        {/* Tools the endpoint runs itself — which ones is the provider's
            platform's call, per family (lib/ai/platforms.ts; DashScope's
            enable_search / Responses built-ins, the protocol-native
            web_search elsewhere), and off by default: it is
            a standing permission for the model to reach the open web on
            every request, which is the author's call to make rather than
            something a model quietly gains. Extraction is shown only where
            the wire can spell it, and is tied to search both ways — the
            endpoint refuses it alone (normalizeServerTools). */}
        {/* Four groups (设计稿 05c 屏 2d ③): what the endpoint runs · what
            goes in · what comes out · what narrows the model to one use.
            The standing-grant sentence is the tools group's head, said
            once instead of under every switch. */}
        <Fold open={(!!toolWire && hasAnyServerTool(toolWire)) || shownServerTools.length > 0 || matrixTools.length > 0}>
          <Subhead label={t("aiConfig.models.capsGroupTools")} hint={t("aiConfig.models.briefTools")} />
          {/* Offered ids, plus any switched on that this wire can't send
              (shownServerTools). The code interpreter is per model id
              (the code_interpreter cells in lib/ai/capabilities): an id
              measured refusing it gets no switch, one never measured gets
              the switch and says so. */}
          {shownServerTools.map((id) => (
            <ToggleField
              key={id}
              title={t("aiConfig.models.serverToolsToggle", { tool: t(`aiConfig.models.serverTool_${id}`) })}
              hint={!offersServerTool(id)
                // Three reasons, said apart: the relay's upstream drops
                // it, the platform has no spelling, or it has one this
                // model id doesn't run (the code interpreter's per-model gate).
                ? upstreamRefuses(toolWire, id) ?? t(toolWire && hasCapability(id, toolWire)
                  ? "aiConfig.models.serverToolNotForModel"
                  : "aiConfig.models.serverToolNotSent", { platform: platformName, model: form.modelId.trim() })
                : unmeasuredToolHint(id)}
              on={serverTools.includes(id)}
              onChange={(next) =>
                setServerTools((cur) => {
                  const rest = cur.filter((x) => x !== id);
                  if (next) return id === "web_extractor" ? [...rest.filter((x) => x !== "web_search"), "web_search", id] : [...rest, id];
                  return id === "web_search" ? rest.filter((x) => x !== "web_extractor") : rest;
                })
              }
              {...(id === "web_extractor"
                ? whyProps("extract", t(EXTRACT_HINT_KEY[family ?? "anthropic"]))
                : id === "web_search_image"
                  ? whyProps("imgText", t("aiConfig.models.serverToolsHintWebSearchImage"))
                  : id === "image_search"
                    ? whyProps("imgImage", t("aiConfig.models.serverToolsHintImageSearch"))
                    : id === "code_interpreter"
                      ? whyProps("code", t(CODE_HINT_KEY[family ?? "anthropic"]))
                      : whyProps("tools", t(SEARCH_HINT_KEY[family ?? "anthropic"])))}
            />
          ))}
          {/* 可用性矩阵 (屏 05): the switches above are the author's grant,
              the same on every route; whether a route can *say* each one is
              the platform's, per route. The current route's column is the
              one the switches' hints speak for. */}
          {route && (
            <CapabilityMatrix label={t("aiConfig.models.matrixLabel")} ids={matrixTools}
              rowLabel={(id) => t(`aiConfig.models.serverTool_${id}`)} {...matrixProps(route)} />
          )}
        </Fold>

        {/* Whole-PDF input (Chat Completions `file` / Responses `input_file`).
            Family-gated like the category chips above: Anthropic and Gemini
            have no mapping for the part here, so showing the switch there
            would promise a subagent that refuses at run time. */}
        <Fold open={pdfWire || vlHiResWire || pdfInput || (videoInput && canSeeImages(form))}>
          <Subhead label={t("aiConfig.models.capsGroupInput")} />
        </Fold>
        {/* Shown where the wire has a spelling, and also where it doesn't
            but the model declares it — the declaration is the model's and
            outlives a route switch, so it must stay visible (and able to be
            turned off), with the reason it isn't sent here. */}
        <Fold open={pdfWire || pdfInput}>
          <ToggleField
            title={t("aiConfig.models.pdfInputLabel")}
            hint={pdfWire
              ? t("aiConfig.models.briefPdf")
              : notSentHint("pdfInput", capModel)}
            on={pdfInput}
            onChange={(value) => { mediaEdited.current.pdf = true; setPdfInput(value); }}
            {...whyProps("pdf", t("aiConfig.models.pdfInputHint"))}
          />
        </Fold>

        {/* DashScope `vl_high_resolution_images` — only for a model that
            reads pictures, on the one family whose adapter sends it. */}
        <Fold open={vlHiResWire}>
          <ToggleField
            title={t("aiConfig.models.vlHiResLabel")}
            hint={t("aiConfig.models.briefVlHiRes")}
            on={vlHighResolution}
            onChange={setVlHighResolution}
            {...whyProps("vlHiRes", t("aiConfig.models.vlHiResHint"))}
          />
        </Fold>

        {/* Video clips as chat @-attachments — same gate as the hi-res
            switch. The fps field appears under it when on; empty = dashed
            = no `fps` on the part = the endpoint's own ≈2. */}
        <Fold open={videoWire || (videoInput && canSeeImages(form))}>
          <ToggleField
            title={t("aiConfig.models.videoInputLabel")}
            hint={videoWire ? t("aiConfig.models.briefVideo") : notSentHint("videoInput", { type: form.type })}
            on={videoInput}
            onChange={setVideoInput}
            {...whyProps("video", t("aiConfig.models.videoInputHint"))}
          />
        </Fold>
        <Fold open={videoFpsWire && videoInput}>
          <Field label={t("aiConfig.models.videoFpsLabel")} hint={t("aiConfig.models.briefVideoFps")}
            {...whyProps("videoFps", t("aiConfig.models.videoFpsHint"))}>
            <div className={s.numRow}>
              <input
                className={inputCls(videoFpsText.trim() === "", s.num)}
                type="number" min={MIN_VIDEO_FPS} max={MAX_VIDEO_FPS} step="0.5"
                placeholder={t("aiConfig.models.phNotSent")}
                value={videoFpsText}
                onChange={(e) => setVideoFpsText(e.target.value)}
                aria-label={t("aiConfig.models.videoFpsLabel")}
              />
            </div>
          </Field>
        </Fold>
        {route && (
          <CapabilityMatrix label={t("aiConfig.models.matrixLabelInput")} ids={matrixInput}
            rowLabel={(id) => t(MATRIX_ROW_KEY[id] ?? id)} {...matrixProps(route)} />
        )}

        {/* How this model is asked for JSON on a structured task
            (lib/ai/jsonMode.ts). Only the modes this family can honour are
            offered; on Anthropic that is 自动 · 关闭, and the hint says why
            rather than the row hiding. The note under 自动 shows what it
            resolves to, same as the thinking category's. */}
        <Subhead label={t("aiConfig.models.capsGroupOutput")} />
        <Field label={t("aiConfig.models.soLabel")} scope={routeScope} hint={soHint} {...soNote}
          {...whyProps("so", t("aiConfig.models.whySo"))}>
          <div className={s.chips}>
            <DashChip
              label={t("aiConfig.models.soAuto")}
              active={form.structuredOutput === "auto"}
              auto
              onClick={() => setForm({ ...form, structuredOutput: "auto" })}
            />
            {soChoices.map((m) => (
              <DashChip
                key={m}
                label={t(SO_LABEL_KEY[m])}
                active={form.structuredOutput === m}
                onClick={() => setForm({ ...form, structuredOutput: m })}
              />
            ))}
          </div>
        </Field>
        {route && (
          <CapabilityMatrix label={t("aiConfig.models.matrixLabelOutput")} ids={matrixOutput}
            rowLabel={(id) => t(MATRIX_ROW_KEY[id] ?? id)} {...matrixProps(route)} />
        )}

        {/* Dedicated translation models (Sakura). Family-gated for the same
            reason as the PDF switch — they are served by local
            OpenAI-compatible endpoints and nothing else — and Text-only
            (屏 2d ④): Sakura is a text model, and on a multimodal / vision
            row the declaration would also take it out of the vision
            subagent's candidates.

            This is the one control in this drawer that takes a capability
            *away*: a model declared here is a fixed 日→中 function that does
            not read instructions, so it stops being offered as the main
            model or as any other subagent's model. The warning has to say
            so — an author who ticks it and then cannot find their model in
            the chat picker would otherwise read that as a bug. */}
        <Fold open={translateWire && (distributionAllows("sakura") || !!form.translateFormat)}>
          <Subhead label={t("aiConfig.models.capsGroupDedicated")} hint={t("aiConfig.models.capsGroupDedicatedHint")} />
          <Field label={t("aiConfig.models.translateLabel")} hint={t("aiConfig.models.briefTranslate")}
            warn={form.translateFormat ? t("aiConfig.models.translateFormatHintOn") : undefined}>
            <div className={s.chips}>
              <DashChip
                label={t("aiConfig.models.translateFormatNone")}
                active={form.translateFormat === ""}
                auto
                onClick={() => setForm({ ...form, translateFormat: "" })}
              />
              {TRANSLATE_FORMATS.map((f) => (
                <DashChip
                  key={f}
                  label={t(`aiConfig.models.translateFormat_${f}`)}
                  active={form.translateFormat === f}
                  onClick={() => setForm({ ...form, translateFormat: f })}
                />
              ))}
            </div>
          </Field>
        </Fold>

      </Section>

    </>
  );
}
