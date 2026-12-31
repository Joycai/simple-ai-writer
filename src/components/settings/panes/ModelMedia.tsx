import type { Provider } from "../../../lib/ai/configDb";
import type { CompiledModelPreset, ImageThinkingLevel } from "../../../lib/ai/modelCatalog/types";
import type { ImageOptions } from "../../../lib/ai/imageOptions";
import { ImageTaskRecovery } from "./ImageTaskRecovery";
import { Combobox } from "../../common/Combobox";
import { inferImageFamily } from "../../../lib/ai/imageFamily";
import { useTranslation } from "react-i18next";
import { type ImageRoute } from "../../../lib/ai/types";
import { isComfyUiEnabled } from "../../../lib/comfy/flag";
import { type ReasoningEffort } from "../../../lib/ai/reasoning";
import { ASR_FORMATS, type AsrFormat } from "../../../lib/ai/configDb";
import { ASR_DEFAULT_MODEL_ID } from "../../../lib/asr/formats";
import { type ImageDialect } from "../../../lib/ai/imageDialects";
import { DashChip, Field, Fold, Note, Section, ToggleField } from "./ModelDrawerBits";
import { Select } from "../../common/Select";
import { ImageOutputFields } from "./ImageOutputFields";
import styles from "../settingsCommon.module.css";
import s from "./ModelDrawer.module.css";
import { draftRoute, routeSeed, type ImageCapsDraft } from "./imageCapsDraft";
import { type ModelSectionControls } from "./modelSectionKeys";

export const DIALECT_LABEL_KEY: Record<string, string> = {
  "": "aiConfig.models.capsDialectGeneric",
  "generic": "aiConfig.models.capsDialectGeneric",
  "nanobanana-3": "aiConfig.models.capsDialectNanobanana3",
  "nanobanana-2": "aiConfig.models.capsDialectNanobanana2",
  "nanobanana": "aiConfig.models.capsDialectNanobanana",
  "gpt-image-2": "aiConfig.models.capsDialectGptImage2",
  "gpt-image-2.5": "imageOutput.gpt25",
  "grok-imagine": "imageOutput.grok",
  "wan2.7": "aiConfig.models.capsDialectWan27",
  "qwen-image": "aiConfig.models.capsDialectQwenImage",
  "seedream-5-pro": "aiConfig.models.capsDialectSeedream5Pro",
  "seedream-5-lite": "aiConfig.models.capsDialectSeedream5Lite",
  "seedream-4": "aiConfig.models.capsDialectSeedream4",
};
export const ROUTE_LABEL_KEY: Record<ImageRoute | "", string> = {
  "": "aiConfig.models.capsRouteAuto",
  "images-api": "aiConfig.models.capsRouteImages",
  "chat": "aiConfig.models.capsRouteChat",
  "gemini": "aiConfig.models.capsRouteGemini",
  "dashscope": "aiConfig.models.capsRouteDashscope",
  "comfyui": "aiConfig.models.capsRouteComfyui",
  "ark": "aiConfig.models.capsRouteArk",
  responses: "aiConfig.models.capsRouteResponses",
  minimax: "aiConfig.models.capsRouteMinimax",
  midjourney: "aiConfig.models.capsRouteMidjourney",
};

interface ModelMediaProps {
  controls: ModelSectionControls;
  audio: {
    isAsrModel: boolean;
    asrFormatNow: AsrFormat;
    asrWarn: string;
  };
  model: {
    isImageModel: boolean;
    provider: Provider | undefined;
    vertexNanoUnavailable: boolean;
  };
  summary: {
    imageHas: boolean;
    imageSum: string;
    imagePreset: CompiledModelPreset | undefined;
    limitsSum: string;
    limitsFollow: string;
    imageThinking: readonly ImageThinkingLevel[] | undefined;
    imageRoute: ImageRoute | undefined;
    effortLabel: (e: ReasoningEffort) => string;
  };
  image: {
    effectiveDialect: ImageDialect | undefined;
    setImageOptions: React.Dispatch<React.SetStateAction<ImageOptions>>;
    setCapsEdit: React.Dispatch<React.SetStateAction<boolean | undefined>>;
    imageDraft: ImageCapsDraft;
    imageOptions: ImageOptions;
    capsEdit: boolean;
    sizes: string[];
    asyncShown: boolean;
    capsAsync: boolean;
    setCapsAsync: React.Dispatch<React.SetStateAction<boolean>>;
  };
  workflow: {
    isComfy: boolean;
    comfyError: string | null;
    handleImportWorkflow: () => Promise<void>;
    comfyWorkflow: string;
    comfySummary: () => string | null;
  };
}

export function ModelMedia({
  controls: { form, setForm, open, toggleSection, whyProps, inputCls },
  audio: { isAsrModel, asrFormatNow, asrWarn },
  model: { isImageModel, provider, vertexNanoUnavailable },
  summary: { imageHas, imageSum, imagePreset, limitsSum, limitsFollow, imageThinking, imageRoute,
    effortLabel },
  image: { effectiveDialect, setImageOptions, setCapsEdit, imageDraft, imageOptions, capsEdit,
    sizes, asyncShown, capsAsync, setCapsAsync },
  workflow: { isComfy, comfyError, handleImportWorkflow, comfyWorkflow, comfySummary },
}: ModelMediaProps) {
  const { t } = useTranslation();

  return (
    <>
      {/* ── 转写 — replaces the four text sections for an Audio ASR model ── */}
      {/* Transcription endpoint (设计稿 02f 屏 1b; its own section since 05c
          屏 2d ②). The row became a transcription model by its type chip,
          which also pre-filled the id and name; this only picks which
          endpoint it speaks. */}
      <Fold open={isAsrModel}>
        <Section
          label={t("aiConfig.models.secAsr")}
          open={open.asr}
          onToggle={() => toggleSection("asr")}
          summary={t(`aiConfig.models.asrFormat_${asrFormatNow}`)}
          unset={false}
        >
          <Field label={t("aiConfig.models.asrLabel")} hint={t("aiConfig.models.briefAsr")} warn={asrWarn}>
            <div className={s.chips}>
              {ASR_FORMATS.map((f) => (
                <DashChip
                  key={f}
                  label={t(`aiConfig.models.asrFormat_${f}`)}
                  active={asrFormatNow === f}
                  onClick={() => {
                    // The format decides the path, so it also decides the
                    // sensible id: an id / name still at the other endpoint's
                    // default (or empty) follows the switch; one the author
                    // typed stays, and the warning above says if it no
                    // longer fits.
                    const nameOf = (x: AsrFormat) =>
                      t(x === "dashscope-sync" ? "aiConfig.models.asrDefaultNameSync" : "aiConfig.models.asrDefaultName");
                    const idIsDefault = !form.modelId || form.modelId === ASR_DEFAULT_MODEL_ID[asrFormatNow];
                    const nameIsDefault = !form.name || form.name === nameOf(asrFormatNow);
                    setForm({
                      ...form,
                      asrFormat: f,
                      modelId: idIsDefault ? ASR_DEFAULT_MODEL_ID[f] : form.modelId,
                      name: nameIsDefault ? nameOf(f) : form.name,
                    });
                  }}
                />
              ))}
            </div>
          </Field>
        </Section>
      </Fold>

      {/* ── 出图 — replaces the four text sections for an image model ────── */}
      <Fold open={isImageModel}>
        <Section
          label={t("aiConfig.models.secImage")}
          open={open.image}
          onToggle={() => toggleSection("image")}
          summary={imageHas ? imageSum : t("aiConfig.models.secImageUnset")}
          unset={!imageHas}
        >
          {imagePreset?.contextSize && <Note text={limitsSum || limitsFollow} tone="faint" />}
          {imageThinking && (
            <Field label={t(imageRoute === "images-api" ? "aiConfig.models.imageComplexity" : "aiConfig.models.effortLabel")}
              hint={imageThinking.length ? "" : t("aiConfig.models.imageThinkingAutomatic")}>
              {imageThinking.length > 0 && <div className={s.chips}>
                <DashChip label={t("aiConfig.models.reasoningEffortDefault")} auto
                  active={form.reasoningEffort === "default"}
                  onClick={() => setForm({ ...form, reasoningEffort: "default" })} />
                {imageThinking.map((level) => (
                  <DashChip key={level} label={effortLabel(level)}
                    active={form.reasoningEffort === level}
                    onClick={() => setForm({ ...form, reasoningEffort: level })} />
                ))}
              </div>}
            </Field>
          )}
          {/* Cloud parameter dialects mean nothing to a local workflow — the
              free-form sizes list is comfyui's whole vocabulary. */}
          <Fold open={!isComfy}>
            <Field label={t("aiConfig.models.capsDialectLabel")} hint={t("aiConfig.models.capsFamilyEffective", { family: effectiveDialect ? t(DIALECT_LABEL_KEY[effectiveDialect]) : t("aiConfig.models.capsDialectGeneric") })}
              {...whyProps("dialect", t("aiConfig.models.capsDialectHint"))}>
              <Select className={s.fieldSelect} value={form.capsDialect}
                options={[
                  { value: "", label: t("aiConfig.models.capsFamilyAuto") },
                  { value: "generic", label: t("aiConfig.models.capsDialectGeneric") },
                  { value: "nanobanana-3", label: t("aiConfig.models.capsDialectNanobanana3"), disabled: vertexNanoUnavailable },
                  { value: "nanobanana-2", label: t("aiConfig.models.capsDialectNanobanana2") },
                  { value: "nanobanana", label: t("aiConfig.models.capsDialectNanobanana") },
                  { value: "gpt-image-2", label: t("aiConfig.models.capsDialectGptImage2") },
                  { value: "gpt-image-2.5", label: t("imageOutput.gpt25") },
                  { value: "grok-imagine", label: t("imageOutput.grok") },
                  { value: "wan2.7", label: t("aiConfig.models.capsDialectWan27") },
                  { value: "qwen-image", label: t("aiConfig.models.capsDialectQwenImage") },
                  { value: "seedream-5-pro", label: t("aiConfig.models.capsDialectSeedream5Pro") },
                  { value: "seedream-5-lite", label: t("aiConfig.models.capsDialectSeedream5Lite") },
                  { value: "seedream-4", label: t("aiConfig.models.capsDialectSeedream4") },
                ]}
                ariaLabel={t("aiConfig.models.capsDialectLabel")}
                onChange={(v) => {
                  setForm((f) => ({
                    ...f,
                    capsDialect: v as ImageDialect | "",
                    imageOutput: { overrides: undefined, defaults: undefined },
                  }));
                  // Every declared dialect belongs to models that take input
                  // images (Nano Banana natively, GPT-Image via /images/edits,
                  // Wan up to 9 refs) — seed the capability so the common
                  // case needs no thought.
                  setImageOptions(o => ({ responsesModel: o.responsesModel }));
                  const chosen = v || inferImageFamily(form.modelId);
                  if (chosen) setCapsEdit(chosen !== "generic");
                }} />
            </Field>
          </Fold>
          <Field label={t("aiConfig.models.capsRouteLabel")} hint={t("aiConfig.models.capsRouteEffective", { route: t(ROUTE_LABEL_KEY[draftRoute(provider?.apiStandard, imageDraft) ?? ""]) })}
            {...whyProps("route", t("aiConfig.models.capsRouteHint"))}>
            <Select className={s.fieldSelect} value={form.capsRoute}
              options={[
                { value: "", label: t("aiConfig.models.capsRouteAuto") },
                { value: "images-api", label: t("aiConfig.models.capsRouteImages") },
                { value: "chat", label: t("aiConfig.models.capsRouteChat") },
                { value: "gemini", label: t("aiConfig.models.capsRouteGemini") },
                { value: "dashscope", label: t("aiConfig.models.capsRouteDashscope") },
                { value: "ark", label: t("aiConfig.models.capsRouteArk") },
                { value: "responses", label: t("aiConfig.models.capsRouteResponses") },
                { value: "minimax", label: t("aiConfig.models.capsRouteMinimax") },
                { value: "midjourney", label: t("aiConfig.models.capsRouteMidjourney") },
                // Behind the Beta flag — but a model already declared onto
                // this route keeps its option, so flipping the flag off never
                // turns an imported workflow into unviewable dead data.
                ...(isComfyUiEnabled() || form.capsRoute === "comfyui"
                  ? [{ value: "comfyui", label: t("aiConfig.models.capsRouteComfyui") }]
                  : []),
              ]}
              ariaLabel={t("aiConfig.models.capsRouteLabel")}
              onChange={(capsRoute) => {
                // Seed the conventions of the route the pictures now go to —
                // the effective one, so 自动 on the native route counts as
                // DashScope and picking it explicitly there changes nothing.
                const seed = routeSeed(
                  { standard: provider?.apiStandard, ...imageDraft },
                  { standard: provider?.apiStandard, ...imageDraft, route: capsRoute as ImageRoute | "" },
                  form.capsSizes,
                );
                const seedSizes = seed.sizes;
                setForm((f) => ({ ...f, capsRoute, ...(seedSizes !== undefined ? { capsSizes: seedSizes } : {}) }));
                if (seed.edit) setCapsEdit(true);
              }} />
          </Field>
          <Fold open={form.capsRoute === "responses"}>
            <Field label={t("aiConfig.models.imageDriver")} hint="">
              <Combobox className={s.fieldSelect} suggestions={[]} value={imageOptions.responsesModel ?? ""}
                onChange={responsesModel => setImageOptions(o => ({ ...o, responsesModel }))} />
            </Field>
          </Fold>
          <Fold open={!!imageOptions.stream || form.capsRoute === "responses" || ["gpt-image-2", "gpt-image-2.5", "seedream-5-lite", "seedream-4"].includes(effectiveDialect ?? "")}>
            <ToggleField hint="" title={t("aiConfig.models.imageStream")} on={imageOptions.stream ?? false}
              onChange={stream => setImageOptions(o => ({ ...o, stream }))} />
          </Fold>
          <Fold open={effectiveDialect?.startsWith("seedream-") ?? false}>
            <Field label={t("aiConfig.models.imageTaskMode")} hint="">
              <Select className={s.fieldSelect} value={imageOptions.seedreamMode ?? "single"}
                options={[{ value: "single", label: t("aiConfig.models.imageSingle") },
                  ...(effectiveDialect === "seedream-5-pro" ? [{ value: "layers", label: t("aiConfig.models.imageLayers") }]
                    : [{ value: "group", label: t("aiConfig.models.imageGroup") }])]}
                onChange={seedreamMode => setImageOptions(o => ({ ...o, seedreamMode: seedreamMode as "single" | "group" | "layers" }))} />
            </Field>
            <Fold open={effectiveDialect === "seedream-5-lite" || !!imageOptions.webSearch}>
              <ToggleField hint="" title={t("aiConfig.models.imageSearch")} on={imageOptions.webSearch ?? false}
                onChange={webSearch => setImageOptions(o => ({ ...o, webSearch }))} />
            </Fold>
          </Fold>
          {provider && <ImageTaskRecovery endpoint={provider.baseUrl} modelId={form.modelId} />}
          {/* PR1 of the comfyui route cannot take input images — the
              declaration is forced false on save, so the switch would lie. */}
          <Fold open={!isComfy}>
            <ToggleField
              title={t("aiConfig.models.capsEditLabel")}
              hint={t("aiConfig.models.briefEdit")}
              on={capsEdit}
              onChange={setCapsEdit}
              {...whyProps("edit", t("aiConfig.models.capsEditHint"))}
            />
          </Fold>
          {/* A declared dialect knows its sizes — the free-form list only
              exists for the generic case, so it folds rather than compete.
              comfyui is always generic: a stored dialect is ignored there. */}
          <Fold open={!effectiveDialect || effectiveDialect === "generic" || isComfy}>
            <Field label={t("aiConfig.models.capsSizesLabel")} hint={t("aiConfig.models.briefSizes")}>
              <input className={inputCls(sizes.length === 0, s.mono)} placeholder={t("aiConfig.models.phNoSize")}
                value={form.capsSizes}
                onChange={(e) => setForm({ ...form, capsSizes: e.target.value })} />
            </Field>
          </Fold>
          <ImageOutputFields dialect={isComfy ? undefined : effectiveDialect}
            value={form.imageOutput} onChange={(imageOutput) => setForm((f) => ({ ...f, imageOutput: { overrides: imageOutput.overrides, defaults: imageOutput.defaults } }))} />
          <Fold open={asyncShown}>
            <ToggleField
              title={t("aiConfig.models.capsAsyncLabel")}
              hint={t("aiConfig.models.briefAsync")}
              on={capsAsync}
              onChange={setCapsAsync}
              {...whyProps("async", t("aiConfig.models.capsAsyncHint"))}
            />
          </Fold>
          <Fold open={isComfy}>
            <Field label={t("aiConfig.models.comfyWorkflowLabel")} hint={t("aiConfig.models.briefComfy")}
              {...whyProps("comfy", t("aiConfig.models.comfyWorkflowHint"))}
              {...(comfyError ? { warn: comfyError } : {})}>
              <div className={s.comfyRow}>
                <button className={styles.fetchBtn} onClick={handleImportWorkflow}>
                  {comfyWorkflow
                    ? t("aiConfig.models.comfyReimportBtn")
                    : t("aiConfig.models.comfyImportBtn")}
                </button>
                <span className={s.comfySum}>
                  {comfyWorkflow ? comfySummary() : t("aiConfig.models.comfyNotImported")}
                </span>
              </div>
            </Field>
          </Fold>
        </Section>
      </Fold>
    </>
  );
}
