import { inferImageFamily, resolvedImageCaps } from "../../../lib/ai/imageFamily";
/**
 * The model editor — 设计稿 05c · 模型编辑.
 *
 * One drawer serves three authors: the one on an official endpoint who fills an
 * id and a name and leaves; the one on a relay or a local server, for whom this
 * drawer exists (the endpoint tells the app nothing — capabilities, limits and
 * thinking parameters are what *they* know they bought); and the one configuring
 * an image model, whose form is a different one. Three rules reconcile them:
 *
 *   1. **Sections fold by "has a value"**, decided once when the drawer opens
 *      (a section the author is typing in must not snap shut when they clear a
 *      field). Identity never folds; 计费 also opens for a new model.
 *   2. **Dashed = nothing sent.** The invariant every relay depends on is that
 *      an unset field sends nothing, so "unset" has to look different from
 *      "set to 0": an empty input, a selected 自动 / 跟随默认 chip, an off
 *      toggle and a folded empty section all wear a dashed edge.
 *   3. **The hint stays one line; 「为什么」 unfolds the full text.** The full
 *      texts are the only documentation the relay author has, so none of them
 *      went away — they just stopped being the default height of the drawer.
 *
 * The 「将发送」 line above the buttons is built by `lib/ai/modelSummary` from
 * the adapters' own body functions, so it cannot drift from the request.
 */
import { parseTokenLimit, formatTokenLimit } from "./tokenLimit";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { semanticPrefs } from "../../../lib/context/semanticPrefs";
import { retrievalModelWarning } from "./retrievalModelWarning";
import { retrievalUrl } from "../../../lib/ai/retrieval";
import { RETRIEVAL_PATHS, validRetrievalPath, type RetrievalConfig } from "../../../lib/ai/retrievalConfig";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { learnedVersion, subscribeLearned } from "../../../lib/ai/capability/learned";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useAiStore } from "../../../stores/aiStore";
import { findModelPreset } from "../../../lib/ai/modelPresets";
import { modelRegistryVersion, subscribeModelRegistry } from "../../../lib/ai/modelCatalog";
import { useFeeLabelWords } from "./feeWords";
import { familyOf, type ImageRoute, type ProtocolFamily } from "../../../lib/ai/types";
import { distributionAllows } from "../../../lib/distribution";
import { analyzeComfyWorkflow, parseComfyWorkflow, type ComfyParseError } from "../../../lib/comfy/workflow";
import { readFile } from "../../../lib/fs/fileio";
import {
  categoriesForFamily,
  isOnOffCategory,
  THINKING_CATEGORIES,
  type ReasoningEffort,
  type ThinkingCategoryId,
} from "../../../lib/ai/reasoning";
import { effectiveServerTools, normalizeServerTools, SERVER_TOOL_IDS, type ServerToolId } from "../../../lib/ai/serverTools";
import { providerWire, usesVertexExpress, usesVertexServiceAccount } from "../../../lib/ai/platforms";
import { isNanoBanana3 } from "../../../lib/ai/vertexExpress";
import { vertexDeployment } from "../../../lib/ai/vertexServiceAccount";
import {
  canonicalModelId,
  capabilityVerdict,
  hasCapability,
  temperatureReaches as temperatureReachesWire,
  type CapabilityId,
  type Source,
} from "../../../lib/ai/capabilities";
import {
  capabilityModelOf,
  isRelayPlatform,
  resolveRelayUpstream,
  type RelayUpstreamChoice,
} from "../../../lib/ai/relayUpstream";
import {
  activeFamily,
  channelEndpoints,
  ROUTE_LONG,
  ROUTE_SHORT,
  routeProfileOf,
  routeProvider,
  type RouteProfile,
} from "../../../lib/ai/routes";
import {
  knownJsonSchemaModel,
  STRUCTURED_OUTPUT_MODES,
  structuredOutputModesFor,
  type StructuredOutputMode,
} from "../../../lib/ai/jsonMode";
import { valueFacts, wireSummary, type WireItem } from "../../../lib/ai/modelSummary";
import { sourceName } from "./valueNotes";
import { declNotSentNote } from "./declNotes";
import { MAX_CONTEXT_SIZE, MAX_OUTPUT_SIZE, MAX_TEMPERATURE, ASR_FORMATS, type AsrFormat } from "../../../lib/ai/configDb";
import { clampVideoFps } from "../../../lib/ai/videoInput";
import { asrIdMismatch } from "../../../lib/asr/formats";
import { type ImageDialect } from "../../../lib/ai/imageDialects";
import { Fold } from "./ModelDrawerBits";
import styles from "../settingsCommon.module.css";
import hub from "./ProvidersModels.module.css";
import s from "./ModelDrawer.module.css";
import { draftFromCaps, draftRoute, routeSeed, showsAsyncToggle, type ImageCapsDraft } from "./imageCapsDraft";
import {
  calibrateForm,
  calibrateParkedRoutes,
  calibratePdfInput,
  parkDrawerRoute,
  planModelCalibration,
  profileForDrawerRoute,
  routeFormFields,
  selectDrawerPreset,
  type ModelCalibration,
  type RouteEdits,
} from "./modelDrawerCalibration";
import { initialModelForm, toModelSave } from "./modelDrawerSave";
import { type SectionKey, initialOpen, SECTION_KEYS, type WhyKey, WHY_KEYS } from "./modelSectionKeys";
import { SO_LABEL_KEY, ModelCapabilities } from "./ModelCapabilities";
import { DIALECT_LABEL_KEY, ROUTE_LABEL_KEY, ModelMedia } from "./ModelMedia";
import { ModelRoutes } from "./ModelRoutes";
import { ModelIdentity } from "./ModelIdentity";
import { ModelLimits } from "./ModelLimits";
import { ModelSampling } from "./ModelSampling";

/** i18n key per workflow-import parse failure (lib/comfy/workflow.ts). */
const COMFY_ERR_KEYS: Record<ComfyParseError, string> = {
  "not-json": "aiConfig.models.comfyErrNotJson",
  "ui-format": "aiConfig.models.comfyErrUiFormat",
  "empty": "aiConfig.models.comfyErrEmpty",
  "not-api-format": "aiConfig.models.comfyErrNotApi",
};

interface Props {
  /** The group this drawer was opened from — a model cannot change hands. */
  providerId: string;
  /** null = add a new model under `providerId`. */
  modelId: string | null;
  /**
   * Seed a NEW row as a ComfyUI one — image type, comfyui route, straight to
   * the workflow import. Set by the provider drawer's hand-off; ignored when
   * editing, where the stored caps are the truth.
   */
  comfy?: boolean;
  onClose: () => void;
  projectPath: string | null;
  onConfirmationChange?: (open: boolean) => void;
}

export function ModelDrawer({ providerId, modelId, comfy, onClose, projectPath, onConfirmationChange }: Props) {
  const { t } = useTranslation();
  const { providers, models, modelGroups, feeGroups, addModel, updateModel, fetchAndImportModels } = useAiStore();
  const feeWords = useFeeLabelWords();
  // Re-render when the learned store changes — a probe run from this drawer
  // forgets what the endpoint refused, and the note and the matrix read it.
  useSyncExternalStore(subscribeLearned, learnedVersion);
  useSyncExternalStore(subscribeModelRegistry, modelRegistryVersion);
  const existing = modelId ? models.find((m) => m.id === modelId) : undefined;
  /**
   * 新建时预填渠道的默认计费组（`initialFeeGroupId`；编辑时不填）。只是预填：
   * 一旦写上，它就是这个模型自己的，改渠道默认不会追着改（`Provider.defaultFeeGroupId`）。
   */
  const defaultFeeGroupId = providers.find((p) => p.id === providerId)?.defaultFeeGroupId;
  /**
   * A second, cheaper source of the same seed: the provider already has a
   * ComfyUI model. An author adding their second workflow to the same instance
   * shouldn't have to re-find the route dropdown — and this needs no new state
   * anywhere (docs/feature/comfyui-plan.md §7.4).
   */
  const comfySeed = !existing
    && (comfy || models.some((m) => m.providerId === providerId && m.caps?.route === "comfyui"));
  // The channel, and the route this drawer is editing on (设计稿 05k 屏 04).
  // Everything below that asks a protocol question reads `provider` — the
  // channel as that route sees it (lib/ai/routes) — so the thinking chips,
  // the server tools, the structured-output modes and 「将发送」 all follow a
  // route switch without knowing routes exist.
  const channel = providers.find((p) => p.id === providerId);
  const vertexExpress = usesVertexExpress(channel?.platform);
  const vertexServiceAccount = usesVertexServiceAccount(channel?.platform);
  const vertexNanoUnavailable = vertexExpress || (!!channel && vertexServiceAccount && (
    vertexDeployment(channel.baseUrl)?.location !== "global" || !routeProvider(channel, "gemini")
  ));
  const channelRoutes: ProtocolFamily[] = channel ? channelEndpoints(channel).map((e) => e.family) : [];
  const [route, setRoute] = useState<ProtocolFamily | undefined>(() =>
    channel ? (existing ? activeFamily(existing, channel) : channelRoutes[0]) : undefined);
  const provider = channel ? routeProvider(channel, route) : undefined;
  const family = provider ? familyOf(provider.apiStandard) : undefined;
  // The other routes' fields, parked while this one is being edited
  // (Model.routes). Only the routes the channel still has are offered.
  const [parked, setParked] = useState<Partial<Record<ProtocolFamily, RouteProfile>>>(() => existing?.routes ?? {});
  // The route the author clicked, shown as a diff before the switch (屏 06).
  const [pendingRoute, setPendingRoute] = useState<ProtocolFamily | null>(null);
  const multiRoute = channelRoutes.length > 1;
  // The current route's wire. Whether a control exists is asked of the
  // capability table about this wire (lib/ai/capabilities.ts) — never of the
  // family here: a family check is how DashScope's private field once reached
  // 智谱. `family` below only picks spellings and wording.
  const curWire = provider ? providerWire(provider) : undefined;
  const can = (id: CapabilityId, m?: Parameters<typeof hasCapability>[2]) => !!curWire && hasCapability(id, curWire, m);
  // The thinking-parameter categories offered for this family (each a
  // per-vendor preset with its own legal effort menu); the drawer prepends the
  // fixed 自动 · 关闭 pair itself. Null when there is no provider yet.
  const categoryChoices: ThinkingCategoryId[] | null = family
    ? categoriesForFamily(family).filter((c) => c !== "off")
    : null;

  // The stored image section, as the draft the drawer edits.
  const stored = draftFromCaps(existing?.caps);
  const [retrieval, setRetrieval] = useState<RetrievalConfig>(existing?.retrieval ?? { format: "openai-embedding", path: RETRIEVAL_PATHS["openai-embedding"] });
  const [form, setForm] = useState(() => initialModelForm({ existing, comfySeed, comfyName: t("aiConfig.models.comfyDefaultName"), stored, defaultFeeGroupId }));
  // What the probe wrote, and when — kept out of `form` because it is
  // provenance, not something the author edits. The values stay when the
  // author overwrites the field, so the badge can say what was measured.
  const [probed, setProbed] = useState<{ at?: number; ctx?: number; out?: number }>({
    at: existing?.probedAt, ctx: existing?.probedContextSize, out: existing?.probedMaxOutput,
  });
  // Out of `form` for a different reason: the price row below casts `form` to
  // Record<string, string> to index its fields, which a boolean would break.
  const [imageOptions, setImageOptions] = useState(existing?.caps?.options ?? {});
  const [capsEditOverride, setCapsEdit] = useState<boolean | undefined>(existing?.caps?.edit);
  const capsEdit = capsEditOverride ?? resolvedImageCaps(form.modelId, { dialect: form.capsDialect || undefined })?.edit ?? stored.edit;
  // dashscope route only: the async submit-and-poll flow (wan text-to-image).
  const [capsAsync, setCapsAsync] = useState(stored.asyncTask);
  // comfyui route only: the imported API-format workflow JSON, verbatim.
  const [comfyWorkflow, setComfyWorkflow] = useState(stored.comfyWorkflow);
  // Import feedback — errors only; a healthy import renders its summary from
  // the workflow itself, so the two can never disagree.
  const [comfyError, setComfyError] = useState<string | null>(null);
  // Same reason — a list is not a string. Endpoint-run tools the author grants
  // this model (lib/ai/serverTools).
  const [serverTools, setServerTools] = useState<ServerToolId[]>(existing?.serverTools ?? []);
  // The relay upstream (lib/ai/relayUpstream): the model's own choice, absent
  // = follow the channel's prefix table. Only offered on a relay platform.
  const [relayUpstream, setRelayUpstream] = useState<RelayUpstreamChoice | undefined>(existing?.relayUpstream);
  const onRelay = isRelayPlatform(curWire?.platform);
  const followedUpstream = resolveRelayUpstream(curWire?.platform, form.modelId, undefined, channel?.upstreamPrefixes);
  const resolvedUpstream = resolveRelayUpstream(curWire?.platform, form.modelId, relayUpstream, channel?.upstreamPrefixes);
  // What every capability question below carries, and 「将发送」 with it.
  const upstreamChoice: RelayUpstreamChoice = resolvedUpstream.upstream ?? "none";
  const capModel = capabilityModelOf({ modelId: form.modelId.trim(), relayUpstream: upstreamChoice });
  // What the model catalog is asked about — the id less this relay's own prefix (connOptions does the same).
  const catalogId = canonicalModelId(form.modelId, onRelay ? { prefixes: channel?.upstreamPrefixes } : undefined);
  const parsedCtx = parseTokenLimit(form.contextSize, MAX_CONTEXT_SIZE) ?? 0;
  const parsedOut = parseTokenLimit(form.maxOutput, MAX_OUTPUT_SIZE) ?? 0;
  // The three value facts on this route (lib/ai/modelSummary.ts): the
  // author's, the tables' answer when a field is left empty, and what each
  // consumer does with the one in force — the notes under the fields, the
  // placeholders and the section summaries all read this one answer.
  const facts = provider
    ? valueFacts({
        modelId: form.modelId.trim(),
        thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
        contextSize: parsedCtx || undefined,
        maxOutput: parsedOut || undefined,
      }, provider.apiStandard, curWire?.platform, catalogId)
    : undefined;
  // The category the current selection resolves to (auto → the platform's
  // category for the id, else the family default — what the wire will send).
  // The source of truth for the effort dial, the budget field and temperature,
  // read off the form so flipping the picker updates all three before saving.
  const formCategory = facts?.thinkingCategory.inForce.value;
  const valueSource = (src: Source) => sourceName(t, src, curWire?.platform);
  const modelOwn = (v: { value: number; source: Source } | undefined) => (v && v.source !== "default" ? v.value : undefined);
  // With the upstream, as the adapters ask: behind some relay upstreams a
  // temperature is rewritten or refused, and the field would edit nothing.
  // With the effort too: a category whose off heeds it (`temperatureWhenOff`)
  // shows the field only while off is picked.
  const temperatureReaches = !curWire || (formCategory
    ? temperatureReachesWire(curWire, capModel, formCategory, form.reasoningEffort)
    : hasCapability("temperature", curWire, capModel));
  // The wires with a whole-file content part the adapters map
  // (openai.ts `file`, responses.ts `input_file`), plus an Anthropic
  // `document` block where a platform or the relay's upstream measured it
  // reaching the model. Asked with the upstream: a relay upstream that drops
  // the part gets no switch, one that reads it gets one on Anthropic too.
  const pdfWire = can("pdfInput", capModel);
  // A declaration not sent because the relay's upstream drops it: says so,
  // rather than blaming the route or the model id. Undefined otherwise.
  const upstreamRefuses = (w: typeof curWire, id: CapabilityId): string | undefined =>
    w && resolvedUpstream.upstream && capabilityVerdict(id, w, capModel).reason === "upstream"
      ? t("aiConfig.upstream.notSent", { upstream: t(`aiConfig.upstream.name.${resolvedUpstream.upstream}`) })
      : undefined;
  // The hint under a declaration this route won't send, by the verdict's
  // reason (panes/declNotes): no spelling on the route, the relay's upstream,
  // a platform measured refusing it, one nobody measured… each in its words.
  const notSentHint = (id: CapabilityId, m: Parameters<typeof hasCapability>[2]) => {
    const routeName = route ? ROUTE_LONG[route] : "";
    return curWire
      ? declNotSentNote(t, capabilityVerdict(id, curWire, m).reason, {
        route: routeName, platform: curWire.platform, modelId: form.modelId.trim(), upstream: resolvedUpstream.upstream,
      })
      : t("aiConfig.models.declNotOnRoute", { route: routeName });
  };
  // Whether this model takes whole PDFs as message content (lib/ai/configDb).
  const [pdfInput, setPdfInput] = useState(existing?.pdfInput ?? false);
  // DashScope high-resolution image reading (Model.vlHighResolution).
  const [vlHighResolution, setVlHighResolution] = useState(existing?.vlHighResolution ?? false);
  // Video clips as chat attachments (Model.videoInput / videoFps). The fps is
  // a string for the same reason temperature is: empty means "send nothing".
  const [videoInput, setVideoInput] = useState(existing?.videoInput ?? false);
  const [videoFpsText, setVideoFpsText] = useState(existing?.videoFps !== undefined ? String(existing.videoFps) : "");
  const [fetching, setFetching] = useState(false);
  const [fetchedList, setFetchedList] = useState<{ id: string; name: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ── Fold state (rule 1) and the 「为什么」 blocks (rule 3) ──────────────────
  const [open, setOpen] = useState<Record<SectionKey, boolean>>(() => initialOpen(existing, !existing, !!resolvedUpstream.upstream));
  const toggleSection = (k: SectionKey) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const expandAll = () => setOpen(Object.fromEntries(SECTION_KEYS.map((k) => [k, true])) as Record<SectionKey, boolean>);
  const [why, setWhy] = useState<Partial<Record<WhyKey, boolean>>>({});
  const [whyAll, setWhyAll] = useState(false);
  const whyOpen = (k: WhyKey): boolean => (whyAll ? why[k] !== false : why[k] === true);
  const toggleWhy = (k: WhyKey) => () => {
    if (whyAll) {
      // Leaving "all open" by closing one: the rest stay open explicitly.
      setWhyAll(false);
      setWhy(Object.fromEntries(WHY_KEYS.map((x) => [x, x !== k])) as Record<WhyKey, boolean>);
    } else {
      setWhy((w) => ({ ...w, [k]: !w[k] }));
    }
  };
  const toggleWhyAll = () => { setWhyAll((v) => !v); setWhy({}); };
  const whyProps = (k: WhyKey, text: string) => ({ why: text, whyOpen: whyOpen(k), onWhy: toggleWhy(k) });

  // An automatic match owns only untouched fields. It can replace its own
  // values when the id changes, including clearing them for an unknown id.
  const lastCalibration = useRef<ModelCalibration>({ id: existing?.modelId.trim().toLowerCase() });
  const mediaEdited = useRef({ type: false, pdf: false });
  const contextEdited = useRef(false);
  const routeEdits = useRef<RouteEdits>({});
  const markRouteEdit = (field: "maxOutput" | "thinkingCategory") => {
    if (family) routeEdits.current[family] = { ...routeEdits.current[family], [field]: true };
  };
  const relayLookup = onRelay ? { prefixes: channel?.upstreamPrefixes } : undefined;
  const presetFor = (id: string) => findModelPreset(id, relayLookup);
  const applyCalibration = (modelId: string, targetProvider = provider, manual = false) => {
    if (!targetProvider || !channel) return;
    const plan = planModelCalibration({
      modelId, provider: targetProvider, previous: lastCalibration.current,
      relay: relayLookup, existing: !!existing, comfySeed, manual,
    });
    if (!plan) return;
    if (plan.idChanged) {
      const edits = { ...routeEdits.current };
      setParked((all) => calibrateParkedRoutes(all, channel, modelId, plan, edits));
    }
    if (plan.idChanged || plan.prefill) {
      const edits = {
        ...routeEdits.current[plan.family],
        type: mediaEdited.current.type, contextSize: contextEdited.current,
      };
      setForm((fields) => calibrateForm(fields, plan, edits));
    }
    if (plan.prefill) {
      const pdfEdited = mediaEdited.current.pdf;
      setPdfInput((current) => calibratePdfInput(current, plan, pdfEdited));
      if (manual) {
        mediaEdited.current = { type: false, pdf: false };
        contextEdited.current = false;
        delete routeEdits.current[plan.family];
      }
      const { preset, next, routeChanged } = plan;
      if (preset && !routeChanged) {
        setOpen((previous) => ({
          ...previous, limits: !!next.contextSize || previous.limits, think: !!next.thinkingCategory || previous.think,
          image: preset.type === "image" || previous.image,
        }));
      }
    }
    lastCalibration.current = plan.next;
  };

  const applyModelPreset = (id: string) => {
    const selection = selectDrawerPreset(id, form.modelId, relayLookup);
    if (!selection) return;
    setForm((fields) => ({ ...fields, modelId: selection.modelId, name: selection.nameFor(fields.name) }));
    applyCalibration(selection.modelId, provider, true);
  };

  const handleFetch = async () => {
    setFetching(true);
    setError(null);
    try {
      setFetchedList(await fetchAndImportModels(providerId, route));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setFetching(false);
    }
  };

  const handleImportWorkflow = async () => {
    setComfyError(null);
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!picked || typeof picked !== "string") return;
      const text = await readFile(picked);
      const parsed = parseComfyWorkflow(text);
      if ("error" in parsed) {
        setComfyError(t(COMFY_ERR_KEYS[parsed.error]));
        return;
      }
      // Refused at import rather than at run time: a workflow the app cannot
      // put a prompt into would only fail later with a wordier error.
      if (!analyzeComfyWorkflow(parsed.graph).positive) {
        setComfyError(t("aiConfig.models.comfyNoPositive"));
        return;
      }
      setComfyWorkflow(text);
    } catch (e) {
      setComfyError(e instanceof Error ? e.message : String(e));
    }
  };

  /** What the stored workflow contains — recomputed from the JSON each render. */
  const comfySummary = (): string | null => {
    if (!comfyWorkflow) return null;
    const parsed = parseComfyWorkflow(comfyWorkflow);
    if ("error" in parsed) return t(COMFY_ERR_KEYS[parsed.error]);
    const a = analyzeComfyWorkflow(parsed.graph);
    return t("aiConfig.models.comfySummary", {
      nodes: a.nodeCount,
      via: a.positive
        ? t(a.positive.via === "title" ? "aiConfig.models.comfyViaTitle" : "aiConfig.models.comfyViaSampler")
        : "—",
      seeds: a.seedNodes.length,
      latent: a.latent ? "✓" : "—",
      negative: a.negative ? "✓" : "—",
      refs: a.loadImageNodes.length,
    });
  };

  // ── Derived facts the sections, the summaries and the wire line share ──────
  const isImageModel = form.type === "image";
  // A transcription-only row: 限额 / 思考 / 采样 fold to 「不适用」, 计费 becomes
  // one per-second cell, and 「将发送」 lists the file endpoint (设计稿 02f 屏 1b).
  // The type is the identity (configDb isAsrOnly); asrFormat only names the endpoint.
  const isAsrModel = form.type === "asr";
  const isRetrievalModel = form.type === "embedding" || form.type === "rerank";
  // The three vision capabilities, asked of the table with the model's type:
  // each exists only for a model that reads pictures. Hi-res and clip fps are
  // DashScope's private knobs — 智谱 takes both and ignores them — and fps also
  // requires the clip part itself (capabilities.ts `requires`). A `video_url`
  // part is Chat Completions only, on the platforms measured taking it
  // (lib/ai/videoInput, capability-gating-plan C4).
  // Visibility follows support on the model’s active route.
  const verbosityWire = can("textVerbosity", capModel);
  // The Sakura translation declaration: a text model on Chat Completions.
  const translateWire = can("translateFormat", { type: form.type });
  // Whether this wire has a JSON mode at all; with no channel yet every option is offered.
  const soWire = !curWire || hasCapability("structuredOutput", curWire, capModel);
  const vlHiResWire = can("vlHighResolution", { type: form.type });
  const videoWire = can("videoInput", { type: form.type });
  const videoFpsWire = can("videoFps", { type: form.type });
  const videoFps = videoFpsWire && videoInput ? clampVideoFps(videoFpsText) : undefined;
  const isComfy = isImageModel && form.capsRoute === "comfyui";
  // Empty stays empty (send nothing); anything parseable is clamped into
  // range. Written this way rather than `|| 0` because 0 is a value here.
  const parsedTemp = form.temperature.trim() === "" ? NaN : Number(form.temperature);
  const temperature = Number.isFinite(parsedTemp)
    ? Math.max(0, Math.min(MAX_TEMPERATURE, parsedTemp))
    : undefined;
  // Where the field shows at all, whether this endpoint reads 0 as unset.
  const zeroIsUnset = !!formCategory?.temperatureWhenOff?.zeroIsUnset;
  const thinkingBudget = (() => {
    if (formCategory?.shape !== "budget") return undefined;
    const n = Math.round(Number(form.thinkingBudget));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  })();
  // Server tools are asked of the provider's *platform* and family, not its
  // standard (lib/ai/platforms.ts): DeepSeek, a relay and DashScope all read
  // `openai_compat`, and only one of them has `enable_search`.
  const toolWire = curWire;
  const offersServerTool = (id: ServerToolId) =>
    !!toolWire && hasCapability(id, toolWire, capModel);
  // What is *stored*: the author's grant, whole — kept even where this wire
  // can't say an id (the switch stays on and says 不发送), because the grant is
  // the author's and a provider can move platform under it (plan §7 invariant
  // 4). A transcription row keeps none: its request is the file endpoint's.
  const declaredServerTools = form.type !== "asr" ? normalizeServerTools(serverTools) : undefined;
  // What is *sent*: the grant cut to this wire, in canonical form (extraction
  // only beside search). The summary line and 将发送 read this one.
  const grantedServerTools = toolWire ? effectiveServerTools(toolWire, declaredServerTools, form.modelId.trim(), upstreamChoice) : undefined;
  // Shown: every id the wire offers, plus any the author switched on that it
  // doesn't — so a grant that isn't sent is visible and can be turned off.
  const shownServerTools = SERVER_TOOL_IDS.filter((id) => offersServerTool(id) || serverTools.includes(id));
  const platformName = toolWire ? t(`aiConfig.platforms.${toolWire.platform}`) : "";
  // An offered switch the table is unsure of: the platform hasn't been
  // measured passing a protocol tool on, or it has the tool and this model id
  // was never tried with it (capability-gating-plan §8.7). Either way it is sent.
  const unmeasuredToolHint = (id: ServerToolId) => {
    const modelId = form.modelId.trim();
    const v = toolWire ? capabilityVerdict(id, toolWire, capModel) : undefined;
    if (v?.status !== "unknown") return "";
    return v.reason === "model-unlisted"
      ? t("aiConfig.models.serverToolModelUnmeasured", { platform: platformName, model: modelId })
      : t("aiConfig.models.serverToolUnmeasured", { platform: platformName });
  };
  const structuredOutput = form.structuredOutput === "auto" || form.type === "asr" ? undefined : form.structuredOutput;
  const showEffortDial = !!formCategory && (formCategory.shape === "levels" || isOnOffCategory(formCategory));
  const showBudget = formCategory?.shape === "budget" && !!formCategory.budget;

  // The structured-output options this wire can honour (lib/ai/jsonMode.ts).
  // 严格档看能力表的 `jsonSchema` 格：实测会静默无视它的平台（智谱）不给这个
  // 选项——发出去只会降一档，选了等于没选。已经存了的声明照样显示，免得选中项消失。
  const soStrictNo = !!curWire && !hasCapability("jsonSchema", curWire, capModel);
  const soChoices: StructuredOutputMode[] = !soWire
    ? ["off"]
    // Anthropic has no JSON-object tier (jsonMode.ts), so its row is 关闭 · Schema —
    // unless one is already stored (a provider moved families), which stays
    // visible like any other stored pick, and resolves to off.
    : STRUCTURED_OUTPUT_MODES.filter((m) => form.structuredOutput === m || (
      (!curWire || structuredOutputModesFor(curWire).includes(m)) && (m !== "json_schema" || !soStrictNo)
    ));
  // 与 jsonMode.ts 的自动档同一条规则：线路**实测**收严格档（格子是 yes，不是 unknown）
  // 且 id 在名单上才抬升。
  const soAutoLifted = !!curWire && capabilityVerdict("jsonSchema", curWire, capModel).status === "yes"
    && knownJsonSchemaModel(catalogId);

  const sizes = form.capsSizes.split(",").map((x) => x.trim()).filter(Boolean);
  // The image section as imageCapsDraft sees it. Every "which endpoint" question
  // below — the async switch, what a save keeps, what a change seeds — reads
  // the *effective* route through it, the answer the image client dispatches
  // on (docs/feature/image-route.md).
  const effectiveDialect = form.capsDialect || inferImageFamily(form.modelId);
  const vertexNanoBlocked = vertexNanoUnavailable && (isNanoBanana3(form.modelId) || (isImageModel && effectiveDialect === "nanobanana-3"));
  const vertexModelNote = vertexExpress ? t("aiConfig.providers.vertex.expressLimits") : t("aiConfig.providers.vertex.nanoGlobal");
  const imageDraft: ImageCapsDraft = {
    options: imageOptions,
    modelId: form.modelId,
    route: form.capsRoute as ImageRoute | "",
    dialect: form.capsDialect,
    edit: capsEdit,
    asyncTask: capsAsync,
    sizes,
    comfyWorkflow,
    ...form.imageOutput,
  };
  const asyncShown = showsAsyncToggle(provider?.apiStandard, imageDraft);
  const imageRoute = draftRoute(provider?.apiStandard, imageDraft);
  const imagePreset = isImageModel ? presetFor(form.modelId) : undefined;
  const imageThinking = (imageRoute === "gemini" && imagePreset?.vendor === "Google")
    || (imageRoute === "images-api" && imagePreset?.vendor === "OpenAI")
    ? imagePreset?.imageThinking : undefined;

  /**
   * The current route's fields as they would be saved — what `handleSave`
   * writes into the flat columns, and what a route switch parks. One function
   * so the two can't clear by different rules.
   */
  const routeFieldsNow = (): RouteProfile => routeProfileOf({
    maxOutput: parsedOut > 0 ? parsedOut : undefined,
    temperature,
    reasoningEffort:
      form.reasoningEffort === "default"
      || (formCategory?.shape === "budget" && !isOnOffCategory(formCategory))
        ? undefined
        : form.reasoningEffort,
    thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
    thinkingBudget,
    structuredOutput: isImageModel ? undefined : structuredOutput,
    textVerbosity: verbosityWire && !isImageModel && form.textVerbosity !== "auto"
      ? form.textVerbosity
      : undefined,
    vlHighResolution: vlHiResWire && vlHighResolution ? true : undefined,
    probedAt: probed.at,
    probedContextSize: probed.ctx,
    probedMaxOutput: probed.out,
  });

  /**
   * Move the drawer to another route of the channel: this route's fields are
   * parked, the other one's loaded — or nothing, for a route never configured
   * (plan §7 invariant 3: nothing is copied across; a category is per family).
   */
  const switchRoute = (next: ProtocolFamily) => {
    if (!channel || !route || next === route) return;
    const nextProvider = routeProvider(channel, next);
    if (!nextProvider) return;
    if (!existing) applyCalibration(form.modelId, nextProvider);
    const now = routeFieldsNow();
    const routePreset = !existing && !parked[next] && !comfySeed ? presetFor(form.modelId) : undefined;
    const prof = profileForDrawerRoute(parked, nextProvider, routePreset);
    setParked((profiles) => parkDrawerRoute(profiles, route, next, now));
    setForm((fields) => ({ ...fields, ...routeFormFields(prof) }));
    setProbed({ at: prof.probedAt, ctx: prof.probedContextSize, out: prof.probedMaxOutput });
    setVlHighResolution(prof.vlHighResolution ?? false);
    // An image model left on 自动 follows the route's family, so moving the
    // route can move its pictures (Chat → images-api, native → DashScope) —
    // the same seed the endpoint dropdown gives.
    if (isImageModel) {
      const seed = routeSeed(
        { standard: provider?.apiStandard, ...imageDraft },
        { standard: nextProvider.apiStandard, ...imageDraft },
        form.capsSizes,
      );
      const seedSizes = seed.sizes;
      if (seedSizes !== undefined) setForm((f) => ({ ...f, capsSizes: seedSizes }));
      if (seed.edit) setCapsEdit(true);
    }
    setRoute(next);
    setPendingRoute(null);
  };

  const [retrievalWarning, setRetrievalWarning] = useState<string | null>(null);
  useEffect(() => {
    onConfirmationChange?.(retrievalWarning !== null);
    return () => onConfirmationChange?.(false);
  }, [retrievalWarning, onConfirmationChange]);
  const handleSave = async (confirmed = false) => {
    if (!form.modelId.trim() || vertexNanoBlocked) return;
    setSaving(true);
    setError(null);
    try {
      const result = toModelSave({
        identity: { form, providerId, provider, existing, channel },
        limits: { parsedCtx, parsedOut, temperature, probed, formCategory, thinkingBudget },
        media: { imageDraft },
        search: { retrieval },
        features: { declaredServerTools, pdfInput, vlHiResWire, vlHighResolution, videoInput,
          videoFpsText, translateWire, structuredOutput, verbosityWire },
        routing: { route, channelRoutes, parked, relayUpstream },
      });
      if (!result.shared) { setError(t(result.error)); return; }
      const { shared } = result;
      if (existing) {
        const next = { ...existing, ...shared };
        const warning = retrievalModelWarning(existing, next, semanticPrefs(projectPath), modelGroups);
        if (warning && !confirmed) {
          setRetrievalWarning(t(`semantic.modelChange${warning === "current" ? "Current" : "Other"}`));
          return;
        }
        await updateModel(next);
      } else {
        await addModel({ ...shared, enabled: true });
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  // ── Section summaries (what a folded header says) ──────────────────────────

  // 这一节「有值」＝ 绑了组。全 0 的组（本机 Ollama）也算绑了：作者做过
  // 一个决定，只是那个决定是「不收钱」。
  const priceHas = !!form.feeGroupId;

  const limitsHas = parsedCtx > 0 || parsedOut > 0;
  const ctxLabel = formatTokenLimit;
  const limitsSum = [
    parsedCtx > 0 && ctxLabel(parsedCtx),
    parsedOut > 0 && parsedOut.toLocaleString(),
  ].filter(Boolean).join(" · ");
  // Left empty, what the section follows: the dashed square stays (nothing
  // typed), the numbers say what a request carries anyway.
  const ctxTable = facts?.contextSize.table?.value;
  const outTable = facts?.maxOutput.table?.value;
  const limitsFollow = [
    ctxTable && t("aiConfig.models.limitsSumCtx", { value: ctxLabel(ctxTable) }),
    outTable && t("aiConfig.models.limitsSumOut", { value: outTable.toLocaleString() }),
  ].filter(Boolean).join(" · ");

  const catLabel = form.thinkingCategory === "auto"
    ? t("aiConfig.models.thinkingCatAuto")
    : t(THINKING_CATEGORIES[form.thinkingCategory].labelKey);
  const effortLabel = (e: ReasoningEffort) =>
    t(`aiConfig.models.reasoningEffort${e[0].toUpperCase()}${e.slice(1)}`);
  const thinkHas = form.thinkingCategory !== "auto" || form.reasoningEffort !== "default" || thinkingBudget !== undefined;
  const thinkSum = [
    catLabel,
    showEffortDial && form.reasoningEffort !== "default" && effortLabel(form.reasoningEffort),
    showBudget && thinkingBudget !== undefined && thinkingBudget.toLocaleString(),
  ].filter(Boolean).join(" · ");

  const capsNames = [
    grantedServerTools?.includes("web_search") && t("aiConfig.models.mark_web"),
    grantedServerTools?.includes("web_extractor") && t("aiConfig.models.serverTool_web_extractor"),
    grantedServerTools?.includes("web_search_image") && t("aiConfig.models.serverTool_web_search_image"),
    grantedServerTools?.includes("image_search") && t("aiConfig.models.serverTool_image_search"),
    grantedServerTools?.includes("code_interpreter") && t("aiConfig.models.serverTool_code_interpreter"),
    pdfWire && pdfInput && "PDF",
    vlHiResWire && vlHighResolution && t("aiConfig.models.vlHiResShort"),
    videoWire && videoInput && (videoFps !== undefined
      ? t("aiConfig.models.videoInputShortFps", { fps: videoFps })
      : t("aiConfig.models.videoInputShort")),
    translateWire && form.translateFormat && t(`aiConfig.models.translateFormat_${form.translateFormat}`),
    structuredOutput && t(SO_LABEL_KEY[structuredOutput]),
  ].filter(Boolean) as string[];

  const verbositySet = verbosityWire && form.textVerbosity !== "auto";
  // Like verbosity: a temperature the wire does not take is kept, not summarised as if sent.
  const temperatureSet = temperatureReaches && form.temperature.trim() !== "";
  const sampHas = temperatureSet || form.prefix.trim() !== "" || verbositySet;
  const sampSum = [
    temperatureSet && `T ${form.temperature.trim()}`,
    verbositySet && t(`aiConfig.models.verbosity_${form.textVerbosity}`),
    form.prefix.trim() !== "" && t("aiConfig.models.prefixLabelShort"),
  ].filter(Boolean).join(" · ");

  const imageHas = !!effectiveDialect || !!form.capsRoute || capsEdit || sizes.length > 0
    || (asyncShown && capsAsync) || !!comfyWorkflow;
  const imageSum = [
    t(DIALECT_LABEL_KEY[isComfy ? "" : effectiveDialect ?? ""] ?? DIALECT_LABEL_KEY[""]),
    t(ROUTE_LABEL_KEY[draftRoute(provider?.apiStandard, imageDraft) ?? ""]),
    (isComfy ? !!comfyWorkflow : capsEdit) && t("aiConfig.models.sumEdit"),
  ].filter(Boolean).join(" · ");

  // ── The type is the drawer's shape (设计稿 05c 屏 2d ①②⑤) ─────────────────
  // A section that cannot apply to this type is absent, not folded to
  // 「不适用」: a transcription row is 身份 · 计费 · 转写, an image row
  // 身份 · 计费 · 出图, everything else the four text sections. The index and
  // the band's one-line description are both read off this list, so neither
  // can name a section the body doesn't show.
  const isTextLike = !isImageModel && !isAsrModel && !isRetrievalModel;
  const sectionIndex: { key: SectionKey; has: boolean }[] = [
    { key: "price", has: priceHas },
    ...(isTextLike
      ? [
          { key: "limits" as const, has: limitsHas },
          { key: "think" as const, has: thinkHas },
          { key: "caps" as const, has: capsNames.length > 0 },
          { key: "samp" as const, has: sampHas },
        ]
      : []),
    ...(isAsrModel ? [{ key: "asr" as const, has: true }] : []),
    ...(isImageModel ? [{ key: "image" as const, has: imageHas }] : []),
  ];
  const typeSections = [t("aiConfig.models.idx_identity"), ...sectionIndex.map((x) => t(`aiConfig.models.idx_${x.key}`)), ...(isRetrievalModel ? [t("semantic.protocol")] : [])]
    .join(" · ");
  const typeLine = [
    isTextLike ? typeSections : t("aiConfig.models.typeLineOnly", { sections: typeSections }),
    vlHiResWire && t("aiConfig.models.typeLineHiRes"),
    form.type === "vision" && t("aiConfig.models.typeLineVision"),
  ].filter(Boolean).join(" · ");

  // ── 「将发送」 ─────────────────────────────────────────────────────────────
  // A transcription row never reaches the chat wire; what it sends is the file
  // endpoint's four parameters (lib/asr/client.ts submitBody), or the
  // synchronous endpoint's (lib/asr/sync.ts syncBody) — spelled out here rather
  // than through wireSummary, whose vocabulary is the chat request's. The sync
  // one does post to /chat/completions, but with one audio part and nothing a
  // chat request would carry.
  const asrFormatNow: AsrFormat = form.asrFormat || ASR_FORMATS[0];
  const asrWire: WireItem[] = asrFormatNow === "dashscope-sync"
    ? [
        { key: "POST", value: "/chat/completions" },
        { key: "model", value: form.modelId || "…" },
        { key: "input_audio", value: "(data URL ≤10MB · ≤5min)" },
        { key: "asr_options", value: "language · per run" },
      ]
    : [
        { key: "POST", value: "/services/audio/asr/transcription" },
        { key: "model", value: form.modelId || "…" },
        { key: "file_urls[]", value: "(oss, 48h)" },
        { key: "diarization_enabled", value: "per run" },
      ];
  // What the transcription field warns about: an id the chosen endpoint refuses
  // (both measured), else what that endpoint cannot do.
  const asrMismatch = asrIdMismatch(asrFormatNow, form.modelId);
  const asrWarn = asrMismatch === "not-filetrans"
    ? t("aiConfig.models.asrIdNotFiletrans", { id: form.modelId })
    : asrMismatch === "not-sync"
    ? t("aiConfig.models.asrIdNotSync", { id: form.modelId })
    : asrFormatNow === "dashscope-sync"
    ? t("aiConfig.models.asrSyncHintOn")
    : t("aiConfig.models.asrFormatHintOn");
  const wire: WireItem[] = isRetrievalModel
    ? (() => {
        if (!provider) return [];
        try {
          return [{ key: "POST", value: retrievalUrl({ baseUrl: provider.baseUrl, modelId: form.modelId, apiKey: "", retrieval }) },
            { key: "model", value: form.modelId.trim() }];
        } catch { return []; }
      })()
    : isAsrModel
    ? asrWire
    : provider
    ? wireSummary({
        type: form.type,
        modelId: form.modelId,
        maxOutput: parsedOut > 0 ? parsedOut : undefined,
        temperature,
        reasoningEffort: form.reasoningEffort === "default" ? undefined : form.reasoningEffort,
        thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory,
        thinkingBudget,
        serverTools: grantedServerTools,
        structuredOutput,
        vlHighResolution: vlHiResWire && vlHighResolution ? true : undefined,
        videoInput: videoWire && videoInput ? true : undefined,
        videoFps,
        pdfInput: !isImageModel && !isAsrModel && !isRetrievalModel && pdfInput ? true : undefined,
        prefix: form.prefix,
        caps: isImageModel
          ? {
              edit: capsEdit,
              ...(form.capsRoute ? { route: form.capsRoute as ImageRoute } : {}),
              ...(!isComfy && form.capsDialect ? { dialect: form.capsDialect as ImageDialect } : {}),
              ...(sizes.length ? { sizes } : {}),
              ...form.imageOutput,
            }
          : undefined,
      }, provider.apiStandard, provider.baseUrl, provider.platform, upstreamChoice, catalogId)
    : [];

  const inputCls = (unset: boolean, extra = "") => `${s.input} ${unset ? s.unset : ""} ${extra}`;

  // ── Routes (设计稿 05k 屏 04–06) ───────────────────────────────────────────
  // The scope tag on every per-route field, only when there is more than one
  // route to be confused between.
  const routeScope = multiRoute && route ? t("aiConfig.models.scopeRoute", { route: ROUTE_SHORT[route] }) : undefined;
  const routeWire = (f: ProtocolFamily) => {
    const p = channel ? routeProvider(channel, f) : undefined;
    return p ? providerWire(p) : undefined;
  };

  const controls = { form, setForm, open, toggleSection, whyProps, inputCls, routeScope };

  return (
    <div className={hub.drawer} role="dialog" aria-label={t("aiConfig.models.addTitle")}>
      <div className={hub.drawerHead}>
        <div style={{ minWidth: 0 }}>
          <div className={hub.drawerTitle}>
            {existing ? t("aiConfig.models.editTitle") : t("aiConfig.models.addTitle")}
          </div>
          <div className={hub.drawerSub}>
            {t("aiConfig.hub.belongsTo", { provider: provider?.name ?? providerId })}
          </div>
        </div>
        <span className={hub.footSpacer} />
        <button className={hub.iconBtn} onClick={onClose} title={t("aiConfig.models.cancel")}>
          <X size={16} />
        </button>
      </div>

      <ModelRoutes
        controls={controls}
        navigation={{ setOpen, typeLine, sectionIndex, expandAll, toggleWhyAll, whyAll }}
        model={{ existing, provider, imageDraft, setCapsEdit, mediaEdited, retrieval, setRetrieval }}
        modes={{ isImageModel, isAsrModel, isRetrievalModel }}
        routes={{ channel, route, multiRoute, channelRoutes, parked, setPendingRoute, pendingRoute,
          routeFieldsNow, setParked, switchRoute }}
        summary={{ effortLabel, routeWire, declaredServerTools, upstreamChoice }}
      />

      <div className={s.body}>
        {((isComfy && !distributionAllows("comfyui")) || (form.translateFormat && !distributionAllows("sakura"))) &&
          <p role="status">{t("distribution.savedModelUnavailable")}</p>}
        {error && <div className={`${styles.errorNote} ${s.error}`}>{error}</div>}

        <ModelIdentity
          controls={controls}
          billing={{ feeGroups, feeWords }}
          identity={{ provider, existing, isComfy }}
          fetch={{ handleFetch, fetching, applyModelPreset, fetchedList, applyCalibration }}
          vertex={{ vertexExpress, vertexNanoUnavailable, vertexNanoBlocked, vertexModelNote }}
          search={{ isRetrievalModel, retrieval, setRetrieval }}
        />
        {/* ── Text-model sections: 限额 / 思考 / 能力 / 采样 ──────────────────── */}
        <Fold open={isTextLike}>
          <ModelLimits
            controls={controls}
            summary={{ limitsHas, limitsSum, limitsFollow, thinkHas, thinkSum, effortLabel }}
            model={{ providerId, provider, vertexNanoBlocked, catalogId }}
            limits={{ parsedCtx, parsedOut, facts, valueSource, ctxTable, outTable, contextEdited, modelOwn,
              markRouteEdit, probed, setProbed }}
            thinking={{ categoryChoices, formCategory, showEffortDial, curWire, capModel, showBudget,
              thinkingBudget }}
            routes={{ route, multiRoute, channelRoutes, routeWire, channel, parked }}
            upstream={{ onRelay, relayUpstream, setRelayUpstream, resolvedUpstream, followedUpstream }}
          />
          <ModelCapabilities
            controls={controls}
            labels={{ capsNames }}
            model={{ family, provider, curWire, capModel, upstreamChoice }}
            routes={{ channel, multiRoute, channelRoutes, routeWire, route }}
            features={{ soWire, soAutoLifted, soChoices, translateWire }}
            tools={{ serverTools, toolWire, shownServerTools, offersServerTool, upstreamRefuses,
              platformName, unmeasuredToolHint, setServerTools, notSentHint }}
            inputs={{ pdfInput, vlHighResolution, videoInput, videoFpsText, mediaEdited, setPdfInput,
              setVlHighResolution, setVideoInput, setVideoFpsText }}
            available={{ pdfWire, vlHiResWire, videoWire, videoFpsWire }}
          />
          <ModelSampling
            controls={controls}
            sampling={{ sampHas, sampSum, temperatureReaches, zeroIsUnset, temperature, verbosityWire }}
          />
        </Fold>

        <ModelMedia
          controls={controls}
          audio={{ isAsrModel, asrFormatNow, asrWarn }}
          model={{ isImageModel, provider, vertexNanoUnavailable }}
          summary={{ imageHas, imageSum, imagePreset, limitsSum, limitsFollow, imageThinking, imageRoute,
            effortLabel }}
          image={{ effectiveDialect, setImageOptions, setCapsEdit, imageDraft, imageOptions, capsEdit,
            sizes, asyncShown, capsAsync, setCapsAsync }}
          workflow={{ isComfy, comfyError, handleImportWorkflow, comfyWorkflow, comfySummary }}
        />
      </div>

      {/* 「将发送」 — what this row adds to a request, in the wire's own words.
          Empty is a statement too: only model + messages. */}
      <div className={s.wire}>
        <span className={s.wireLabel}>{t("aiConfig.models.willSend")}</span>
        {wire.length === 0 ? (
          <span className={s.wireEmpty}><span className={s.dashMark} />{t(isRetrievalModel ? "semantic.invalidEndpoint" : "aiConfig.models.willSendEmpty")}</span>
        ) : (
          wire.map((w) => (
            <span key={w.key} className={s.wireItem}>
              {w.scope === "prefix"
                ? `${w.key} ${t("aiConfig.models.wirePrefix")}`
                : `${w.key} ${w.value}`}
              {w.scope === "structured" && <span className={s.wireScope}> · {t("aiConfig.models.wireStructuredScope")}</span>}
              {w.scope === "video" && <span className={s.wireScope}> · {t("aiConfig.models.wireVideoScope")}</span>}
            </span>
          ))
        )}
      </div>

      <div className={hub.drawerFoot}>
        <span className={hub.escHint}>{t("aiConfig.hub.escToClose")}</span>
        <span className={hub.footSpacer} />
        <button className={styles.btnSecondary} onClick={onClose}>{t("aiConfig.models.cancel")}</button>
        <button className={styles.btnPrimary} onClick={() => void handleSave()} disabled={parseTokenLimit(form.contextSize, MAX_CONTEXT_SIZE) === null || parseTokenLimit(form.maxOutput, MAX_OUTPUT_SIZE) === null || !form.modelId.trim() || saving || vertexNanoBlocked || (isRetrievalModel && !validRetrievalPath(retrieval.path))}>
          {saving
            ? (existing ? t("aiConfig.models.editing") : t("aiConfig.models.saving"))
            : (existing ? t("aiConfig.models.edit") : t("aiConfig.models.add"))}
        </button>
      </div>
      {retrievalWarning && <ConfirmDialog
        title={t("semantic.modelChangeTitle")}
        message={retrievalWarning}
        confirmLabel={t("aiConfig.models.edit")}
        onConfirm={() => void handleSave(true)}
        onClose={() => setRetrievalWarning(null)}
      />}
    </div>
  );
}

export { initialFeeGroupId } from "./modelDrawerSave";
