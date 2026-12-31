import type { Provider } from "../../../lib/ai/configDb";
import type { Wire } from "../../../lib/ai/platforms";
import type { ThinkingCategory } from "../../../lib/ai/reasoning";
import type { ResolvedUpstream } from "../../../lib/ai/relayUpstream";
import { TokenLimitControl } from "./TokenLimitControl";
import { formatTokenLimit } from "./tokenLimit";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { type ProtocolFamily } from "../../../lib/ai/types";
import {
  effortForCategory,
  effortForDisplay,
  effortMenuForDisplay,
  isOnOffCategory,
  onEffort,
  thinkingIsOn,
  THINKING_CATEGORIES,
  type ReasoningEffort,
  type ThinkingCategoryId,
} from "../../../lib/ai/reasoning";
import { effortMenuOnWire, type Source } from "../../../lib/ai/capabilities";
import { capabilityModelOf, type RelayUpstreamChoice } from "../../../lib/ai/relayUpstream";
import { type RouteProfile } from "../../../lib/ai/routes";
import { isMeasured, valueFacts } from "../../../lib/ai/modelSummary";
import { categoryNote, contextNote, maxOutputNote } from "./valueNotes";
import { MAX_CONTEXT_SIZE, MAX_OUTPUT_SIZE } from "../../../lib/ai/configDb";
import { ModelProbePanel } from "../ModelProbePanel";
import { ChipDivider, DashChip, Field, Fold, Note, Section } from "./ModelDrawerBits";
import s from "./ModelDrawer.module.css";
import { ValueFactMatrix } from "./ValueFactMatrix";
import { UpstreamSection } from "./UpstreamFields";
import { type ModelSectionControls } from "./modelSectionKeys";

const shortDate = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

interface ModelLimitsProps {
  controls: ModelSectionControls;
  summary: {
    limitsHas: boolean;
    limitsSum: string;
    limitsFollow: string;
    thinkHas: boolean;
    thinkSum: string;
    effortLabel: (e: ReasoningEffort) => string;
  };
  model: {
    providerId: string;
    provider: Provider | undefined;
    vertexNanoBlocked: boolean;
    catalogId: string;
  };
  limits: {
    parsedCtx: number;
    parsedOut: number;
    facts: ReturnType<typeof valueFacts> | undefined;
    valueSource: (src: Source) => string;
    ctxTable: number | undefined;
    outTable: number | undefined;
    contextEdited: React.RefObject<boolean>;
    modelOwn: (v: { value: number; source: Source; } | undefined) => number | undefined;
    markRouteEdit: (field: "maxOutput" | "thinkingCategory") => void;
    probed: { at?: number; ctx?: number; out?: number; };
    setProbed: React.Dispatch<React.SetStateAction<{ at?: number; ctx?: number; out?: number; }>>;
  };
  thinking: {
    categoryChoices: ThinkingCategoryId[] | null;
    formCategory: ThinkingCategory | undefined;
    showEffortDial: boolean;
    curWire: Wire | undefined;
    capModel: ReturnType<typeof capabilityModelOf>;
    showBudget: boolean;
    thinkingBudget: number | undefined;
  };
  routes: {
    route: ProtocolFamily | undefined;
    multiRoute: boolean;
    channelRoutes: ProtocolFamily[];
    routeWire: (f: ProtocolFamily) => Wire | undefined;
    channel: Provider | undefined;
    parked: Partial<Record<ProtocolFamily, RouteProfile>>;
  };
  upstream: {
    onRelay: boolean;
    relayUpstream: RelayUpstreamChoice | undefined;
    setRelayUpstream: React.Dispatch<React.SetStateAction<RelayUpstreamChoice | undefined>>;
    resolvedUpstream: ResolvedUpstream;
    followedUpstream: ResolvedUpstream;
  };
}

export function ModelLimits({
  controls: { form, setForm, open, toggleSection, whyProps, inputCls, routeScope },
  summary: { limitsHas, limitsSum, limitsFollow, thinkHas, thinkSum, effortLabel },
  model: { providerId, provider, vertexNanoBlocked, catalogId },
  limits: { parsedCtx, parsedOut, facts, valueSource, ctxTable, outTable, contextEdited, modelOwn,
    markRouteEdit, probed, setProbed },
  thinking: { categoryChoices, formCategory, showEffortDial, curWire, capModel, showBudget,
    thinkingBudget },
  routes: { route, multiRoute, channelRoutes, routeWire, channel, parked },
  upstream: { onRelay, relayUpstream, setRelayUpstream, resolvedUpstream, followedUpstream },
}: ModelLimitsProps) {
  const { t } = useTranslation();
  // ── Measured badges (实测 vs 手填) ─────────────────────────────────────────
  const measuredNote = (value: number, probedValue: number | undefined) => {
    if (probedValue === undefined || !probed.at) return {};
    return isMeasured(value, probedValue)
      ? { note: t("aiConfig.models.measuredAt", { date: new Date(probed.at).toLocaleString() }), noteTone: "ok" as const }
      : {
          note: t("aiConfig.models.manualOverrides", { date: shortDate(probed.at), value: probedValue.toLocaleString() }),
          noteTone: "faint" as const,
        };
  };

  // Where a value comes from (valueNotes.ts). A measured badge on a filled
  // field says more — the probe's number is the author's, with a date.
  const sourceNote = (value: number, probedValue: number | undefined, note: string | undefined) => {
    const measured = value > 0 ? measuredNote(value, probedValue) : {};
    if ("note" in measured) return measured;
    // Cleared after a probe: the measurement is kept, and said, not dropped.
    const unused = value === 0 && probedValue !== undefined && probed.at
      ? t("aiConfig.models.noteProbedUnused", { value: probedValue.toLocaleString(), date: shortDate(probed.at) })
      : undefined;
    const text = [note, unused].filter(Boolean).join("；");
    return text ? { note: text, noteTone: "faint" as const } : {};
  };

  return (
    <>
      <Section
        label={t("aiConfig.models.secLimits")}
        open={open.limits}
        onToggle={() => toggleSection("limits")}
        summary={limitsHas ? limitsSum
          : limitsFollow ? t("aiConfig.models.secLimitsFollow", { items: limitsFollow }) : t("aiConfig.models.secLimitsUnset")}
        unset={!limitsHas}
      >
        <Field label={t("aiConfig.models.ctxLabel")} sub={t("aiConfig.models.unitTokens")}
          hint={t("aiConfig.models.briefCtx")} {...whyProps("ctx", t("aiConfig.models.contextSizeHint"))}
          {...sourceNote(parsedCtx, probed.ctx, facts && contextNote(t, facts.contextSize, valueSource))}>
          <TokenLimitControl value={form.contextSize} max={MAX_CONTEXT_SIZE} fallback={ctxTable}
            label={t("aiConfig.models.ctxLabel")}
            onChange={(contextSize) => { contextEdited.current = true; setForm({ ...form, contextSize }); }} />
        </Field>
        <Field label={t("aiConfig.models.maxOutLabel")} scope={routeScope} sub={t("aiConfig.models.unitTokens")}
          hint={t("aiConfig.models.briefMaxOut")} {...whyProps("maxOut", t("aiConfig.models.maxOutputHint"))}
          {...sourceNote(parsedOut, probed.out, facts && maxOutputNote(t, facts.maxOutput, valueSource))}>
          <TokenLimitControl value={form.maxOutput} max={MAX_OUTPUT_SIZE} fallback={outTable}
            label={t("aiConfig.models.maxOutLabel")}
            onChange={(maxOutput) => { markRouteEdit("maxOutput"); setForm({ ...form, maxOutput }); }} />
        </Field>
        <Field label={t("aiConfig.models.probeLabel")} scope={routeScope} hint={t("aiConfig.models.briefProbe")}>
          {!vertexNanoBlocked && <ModelProbePanel
            providerId={providerId}
            route={route}
            modelId={form.modelId}
            // What is known about this model — typed, the platform's row,
            // the catalog — sizes the probe's search and its cost estimate.
            // Not the app-wide default: it says nothing about this model.
            contextSize={String(modelOwn(facts?.contextSize.inForce) ?? "")}
            maxOutput={String(modelOwn(facts?.maxOutput.inForce) ?? "")}
            priceIn={form.priceIn}
            priceOut={form.priceOut}
            onApply={(v) => {
              // Only overwrite a field the probe actually resolved — a run that
              // learned nothing about output length must leave that value alone.
              setForm((f) => ({
                ...f,
                contextSize: v.contextSize !== undefined ? formatTokenLimit(v.contextSize) : f.contextSize,
                maxOutput: v.maxOutput !== undefined ? formatTokenLimit(v.maxOutput) : f.maxOutput,
              }));
              setProbed({ at: v.probedAt, ctx: v.contextSize, out: v.maxOutput });
            }}
          />}
          {/* A row probed before the values were kept alongside: the date
              is all that is known, so it is said here rather than on a field. */}
          {probed.at && probed.ctx === undefined && probed.out === undefined && (
            <Note text={t("aiConfig.probe.probedAt", { date: new Date(probed.at).toLocaleString() })} tone="ok" />
          )}
        </Field>
        {/* Each route's category, window and cap with its source — the
            current route's are the fields above; the others' come from
            their parked fields (设计稿 P6 界面 屏 3a). */}
        {route && multiRoute && (
          <ValueFactMatrix label={t("aiConfig.models.valueMatrixLabel")} routes={channelRoutes} current={route}
            wireFor={routeWire} modelId={form.modelId.trim()} contextSize={parsedCtx || undefined} upstreamPrefixes={channel?.upstreamPrefixes}
            valuesFor={(f) => (f === route
              ? { thinkingCategory: form.thinkingCategory === "auto" ? undefined : form.thinkingCategory, maxOutput: parsedOut || undefined }
              : { thinkingCategory: parked[f]?.thinkingCategory, maxOutput: parked[f]?.maxOutput })} />
        )}
      </Section>

      <Section
        label={t("aiConfig.models.secThinking")}
        scope={routeScope}
        open={open.think}
        onToggle={() => toggleSection("think")}
        summary={thinkHas ? thinkSum
          : t("aiConfig.models.secThinkingUnset", { cat: facts ? t(facts.thinkingCategory.table.value.labelKey) : "" })}
        unset={!thinkHas}
      >
        {/* Which thinking-parameter category this model uses — a per-vendor
            preset carrying its own legal effort menu. The parameter changed
            between generations and between compat vendors, and on a relay
            the model id is free text, so it can't be derived — the author
            declares it. 自动 · 关闭 are pinned first, then the family's
            presets wrap freely (设计稿 05c · 问题 7). */}
        {provider && categoryChoices && formCategory && (
          <Field label={t("aiConfig.models.catLabel")} hint={t("aiConfig.models.briefCat")}
            {...whyProps("cat", form.thinkingCategory === "auto"
              ? t("aiConfig.models.thinkingCatAutoHint")
              : t(THINKING_CATEGORIES[form.thinkingCategory].hintKey))}
            {...sourceNote(0, undefined, facts && categoryNote(t, facts.thinkingCategory, valueSource))}>
            <div className={s.chips}>
              {(["auto", "off", ...categoryChoices] as (ThinkingCategoryId | "auto")[]).map((c, i) => (
                <Fragment key={c}>
                  {i === 2 && <ChipDivider />}
                  <DashChip
                    label={c === "auto" ? t("aiConfig.models.thinkingCatAuto") : t(THINKING_CATEGORIES[c].labelKey)}
                    active={form.thinkingCategory === c}
                    auto={c === "auto"}
                    onClick={() => {
                      markRouteEdit("thinkingCategory");
                      setForm((f) => ({
                        ...f,
                        thinkingCategory: c,
                        // A stale `medium` can't survive onto e.g. a GLM model (low/high/max only).
                        reasoningEffort: effortForCategory(c === "auto" ? facts?.thinkingCategory.table.value : THINKING_CATEGORIES[c], f.reasoningEffort),
                      }));
                    }}
                  />
                </Fragment>
              ))}
            </div>
          </Field>
        )}

        {/* The depth dial, rendered from the selected category's own menu:
            level chips (its `menu`), or on/off for a switch-style category,
            each with 跟随默认 pinned first as the dashed "send nothing".
            Budget-only categories (Claude extended) carry their depth in the
            token field below, so they show no dial here. */}
        <Fold open={showEffortDial}>
          {formCategory && (
            <Field label={t("aiConfig.models.effortLabel")} hint={t("aiConfig.models.briefEffort")}
              {...whyProps("effort", t("aiConfig.models.reasoningEffortHint"))}>
              <div className={s.chips}>
                <DashChip
                  label={t("aiConfig.models.reasoningEffortDefault")}
                  active={form.reasoningEffort === "default"}
                  auto
                  onClick={() => setForm({ ...form, reasoningEffort: "default" })}
                />
                {isOnOffCategory(formCategory) ? (
                  <>
                    <DashChip
                      label={t("aiConfig.models.reasoningEffortOn")}
                      active={thinkingIsOn(formCategory, form.reasoningEffort)}
                      onClick={() => setForm({
                        ...form,
                        reasoningEffort: onEffort(formCategory) ?? ("default" as ReasoningEffort),
                      })}
                    />
                    <DashChip
                      label={t("aiConfig.models.reasoningEffortOff")}
                      active={form.reasoningEffort === "off"}
                      onClick={() => setForm({ ...form, reasoningEffort: "off" })}
                    />
                  </>
                ) : (
                  effortMenuForDisplay(formCategory, effortMenuOnWire(formCategory.menu, curWire, capModel, catalogId)).map((e) => (
                    <DashChip
                      key={e}
                      label={effortLabel(e)}
                      active={effortForDisplay(formCategory, form.reasoningEffort) === e}
                      onClick={() => setForm({ ...form, reasoningEffort: e })}
                    />
                  ))
                )}
              </div>
            </Field>
          )}
        </Fold>

        {/* Token budget, only for a budget-shape category (Claude extended,
            Qwen). Placeholder shows the default the adapter uses when blank. */}
        <Fold open={showBudget}>
          {formCategory?.budget && (
            <Field label={t("aiConfig.models.budgetLabel")} sub={t("aiConfig.models.unitTokens")}
              hint={t("aiConfig.models.briefBudget")} {...whyProps("budget", t("aiConfig.models.thinkingBudgetHint"))}>
              <div className={s.numRow}>
                <input
                  className={inputCls(thinkingBudget === undefined, s.num)}
                  type="number"
                  min={formCategory.budget.min}
                  max={formCategory.budget.max}
                  step="256"
                  placeholder={t("aiConfig.models.phBudgetDefault")}
                  value={form.thinkingBudget}
                  onChange={(e) => setForm({ ...form, thinkingBudget: e.target.value })}
                />
              </div>
            </Field>
          )}
        </Fold>
      </Section>

      {onRelay && (
        <UpstreamSection
          open={open.upstream}
          onToggle={() => toggleSection("upstream")}
          choice={relayUpstream}
          onChoice={setRelayUpstream}
          resolved={resolvedUpstream}
          followed={followedUpstream}
          modelId={form.modelId}
        />
      )}

    </>
  );
}
