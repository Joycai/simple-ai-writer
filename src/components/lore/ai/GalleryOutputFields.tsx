import { ChevronRight, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  imageOutputSpec, type ImageParamSelection, type ImageSizingMode,
  type validateImageSelection,
} from "../../../lib/ai/imageDialects";
import { Combobox } from "../../common/Combobox";
import { Select } from "../../common/Select";
import galleryStyles from "../../ai/ImageGenModal.module.css";
import styles from "./LoreAvatarModal.module.css";

interface Props {
  caps?: Parameters<typeof imageOutputSpec>[0];
  output: ImageParamSelection;
  outputError?: ReturnType<typeof validateImageSelection>;
  style: string;
  negative: string;
  disabled: boolean;
  onOutput: (choice: Partial<ImageParamSelection>) => void;
  onStyle: (value: string) => void;
  onNegative: (value: string) => void;
  calibration?: {
    active: boolean;
    rounds: number;
    disabled: boolean;
    onRounds: (rounds: number) => void;
    run: () => void;
  };
}

export function GalleryOutputFields({
  caps, output, outputError, style, negative, disabled, onOutput, onStyle, onNegative, calibration,
}: Props) {
  const { t } = useTranslation();
  const spec = imageOutputSpec(caps);
  const ratio = output.sizingMode !== "exact";
  const defaultLabel = t("imageOutput.default");
  const tier = (value: string) => value
    ? t(`lore.imageGen.quality_${value}`, { defaultValue: value })
    : t("lore.imageGen.tierDefault");
  const dimensions = ratio ? output.aspect : output.size;

  return (
    <details className={styles.sources} open={outputError ? true : undefined}>
      <summary>
        <ChevronRight size={15} aria-hidden="true" />
        <span>{t("lore.imageGen.outputSettings")}</span>
        <span className={styles.sourceCount}>{[dimensions, output.quality && tier(output.quality)].filter(Boolean).join(" · ") || defaultLabel}</span>
      </summary>
      <div className={`${styles.sourceContent} ${styles.outputFields}`}>
        <div className={styles.outputGrid}>
          {spec.modes.length > 1 && (
            <OutputSelect label={t("imageOutput.modes")} disabled={disabled} value={output.sizingMode ?? spec.modes[0]}
              options={spec.modes.map(value => ({ value, label: t(`imageOutput.${value}`) }))}
              onChange={value => onOutput({
                sizingMode: value as ImageSizingMode,
                ...(value === "exact" && !output.size && !caps?.defaults?.size ? { size: "1024x1024" } : {}),
              })} />
          )}
          {ratio && spec.aspects.length > 0 && (
            <OutputSelect label={t("lore.imageGen.aspectLabel")} disabled={disabled} value={output.aspect ?? ""}
              options={[{ value: "", label: defaultLabel }, ...spec.aspects.map(value => ({ value, label: value }))]}
              onChange={aspect => onOutput({ aspect })} />
          )}
          {ratio && spec.resolutions.some(Boolean) && (
            <OutputSelect label={t("lore.imageGen.resolutionLabel")} disabled={disabled} value={output.resolution ?? ""}
              options={[...new Set(["", ...spec.resolutions])].map(value => ({ value, label: value || defaultLabel }))}
              onChange={resolution => onOutput({ resolution })} />
          )}
          {spec.qualities.length > 0 && (
            <OutputSelect label={t("lore.imageGen.qualityLabel")} disabled={disabled} value={output.quality ?? ""}
              options={["", ...spec.qualities].map(value => ({ value, label: tier(value) }))}
              onChange={quality => onOutput({ quality })} />
          )}
        </div>
        {!ratio && (
          <div className={styles.field}>
            <span className={styles.label}>{t("imageOutput.exact")}</span>
            <Combobox className={galleryStyles.input} suggestions={["1024x1024", "1536x1024", "1024x1536"]}
              ariaLabel={t("imageOutput.exact")} placeholder={t("lore.imageGen.sizePlaceholder")}
              value={output.size ?? ""} onChange={size => onOutput({ size })} disabled={disabled} />
          </div>
        )}
        {outputError && <p role="alert">{t(`imageOutput.errors.${outputError}`)}</p>}
        <label className={styles.field}>
          <span className={styles.label}>{t("lore.imageGen.styleLabel")}</span>
          <input className={galleryStyles.input} value={style} disabled={disabled} onChange={event => onStyle(event.target.value)} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t("lore.imageGen.negativeLabel")}</span>
          <input className={galleryStyles.input} value={negative} disabled={disabled} onChange={event => onNegative(event.target.value)} />
        </label>
        {calibration && (
          <div className={styles.field}>
            <span className={styles.label}>{t("lore.imageGen.calibrateLabel")}</span>
            <p>{t("lore.imageGen.calibrateHint")}</p>
            <div className={styles.editRow}>
              <Select className={galleryStyles.selectInput} value={String(calibration.rounds)} disabled={calibration.disabled}
                options={[2, 3, 4, 5].map(count => ({ value: String(count), label: t("lore.imageGen.calibrateRounds", { count }) }))}
                ariaLabel={t("lore.imageGen.calibrateLabel")} onChange={value => calibration.onRounds(Number(value))} />
              <button type="button" className={styles.later} onClick={calibration.run} disabled={!calibration.active && calibration.disabled}>
                {calibration.active && <LoaderCircle size={14} className={styles.spinner} />}
                {t(calibration.active ? "lore.imageGen.calibrateStop" : "lore.imageGen.calibrateBtn")}
              </button>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}

function OutputSelect({ label, value, options, disabled, onChange }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className={styles.field}>
      <span className={styles.label}>{label}</span>
      <Select className={galleryStyles.selectInput} value={value} options={options} ariaLabel={label}
        disabled={disabled} onChange={onChange} />
    </div>
  );
}
