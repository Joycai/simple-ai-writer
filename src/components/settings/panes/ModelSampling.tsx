import { useTranslation } from "react-i18next";
import { TEXT_VERBOSITIES } from "../../../lib/ai/types";
import { MAX_TEMPERATURE } from "../../../lib/ai/configDb";
import { DashChip, Field, Fold, Section } from "./ModelDrawerBits";
import s from "./ModelDrawer.module.css";
import { type ModelSectionControls } from "./modelSectionKeys";

interface ModelSamplingProps {
  controls: ModelSectionControls;
  sampling: {
    sampHas: boolean;
    sampSum: string;
    temperatureReaches: boolean;
    zeroIsUnset: boolean;
    temperature: number | undefined;
    verbosityWire: boolean;
  };
}

export function ModelSampling({
  controls: { form, setForm, open, toggleSection, whyProps, inputCls, routeScope },
  sampling: { sampHas, sampSum, temperatureReaches, zeroIsUnset, temperature, verbosityWire },
}: ModelSamplingProps) {
  const { t } = useTranslation();

  return (
    <>
      <Section
        label={t("aiConfig.models.secSampling")}
        open={open.samp}
        onToggle={() => toggleSection("samp")}
        summary={sampHas ? sampSum : t("aiConfig.models.secSamplingUnset")}
        unset={!sampHas}
      >
        {/* Sampling temperature — shown only where the adapter can actually
            send it: the Messages API accepts temperature 1 alone while
            thinking is on, so a thinking Anthropic model would render a
            control that does nothing. Any stored value survives while the
            row is folded, so flipping the category back brings it out
            unchanged. Empty = dashed + 不发; 0 = solid + 确定性, because the
            two used to look the same and mean opposite things — except
            where the endpoint reads 0 as unset (`zeroIsUnset`): no tag,
            and the line under the field says so instead of calling 0
            deterministic. */}
        <Fold open={temperatureReaches}>
          <Field label={t("aiConfig.models.tempLabel")} scope={routeScope}
            hint={t(zeroIsUnset ? "aiConfig.models.briefTempZeroUnset" : "aiConfig.models.briefTemp")}
            {...whyProps("temp", t("aiConfig.models.temperatureHint"))}>
            <div className={s.numRow}>
              <input
                className={inputCls(form.temperature.trim() === "", s.num)}
                type="number" min="0" max={MAX_TEMPERATURE} step="0.1"
                placeholder={t("aiConfig.models.phNotSent")}
                value={form.temperature}
                onChange={(e) => setForm({ ...form, temperature: e.target.value })}
                aria-label={t("aiConfig.models.tempLabel")}
              />
              {temperature === 0 && !zeroIsUnset && <span className={s.tag}>{t("aiConfig.models.tempDeterministic")}</span>}
            </div>
          </Field>
        </Fold>
        <Fold open={verbosityWire}>
          <Field label={t("aiConfig.models.verbosityLabel")} scope={routeScope} hint={t("aiConfig.models.briefVerbosity")}
            {...whyProps("verb", t("aiConfig.models.verbosityHint"))}>
            <div className={s.chips}>
              <DashChip
                label={t("aiConfig.models.verbosityAuto")}
                active={form.textVerbosity === "auto"}
                auto
                onClick={() => setForm({ ...form, textVerbosity: "auto" })}
              />
              {TEXT_VERBOSITIES.map((v) => (
                <DashChip
                  key={v}
                  label={t(`aiConfig.models.verbosity_${v}`)}
                  active={form.textVerbosity === v}
                  onClick={() => setForm({ ...form, textVerbosity: v })}
                />
              ))}
            </div>
          </Field>
        </Fold>
        <Field label={t("aiConfig.models.prefixLabelShort")} hint={t("aiConfig.models.briefPrefix")}>
          <textarea
            className={inputCls(form.prefix.trim() === "", s.textarea)}
            rows={4}
            placeholder={t("aiConfig.models.phNoPrefix")}
            value={form.prefix}
            onChange={(e) => setForm({ ...form, prefix: e.target.value })}
          />
        </Field>
      </Section>
    </>
  );
}
