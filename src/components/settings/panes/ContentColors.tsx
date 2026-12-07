import { useTranslation } from "react-i18next";
import { useAppStore } from "../../../stores/appStore";
import { useThemeStore } from "../../../stores/themeStore";
import { displayThemeName } from "../../../lib/theme/registry";
import type { ContentMode } from "../../../lib/theme/contentColors";
import { MarkdownPreview } from "../../common/MarkdownPreview";
import { Select } from "../../common/Select";
import { Section, Row } from "./bits";
import styles from "./ContentColors.module.css";

const MODE_OPTIONS: { value: ContentMode; labelKey: string }[] = [
  { value: "follow", labelKey: "systemSettings.appearance.contentColors.modeFollow" },
  { value: "auto", labelKey: "systemSettings.appearance.contentColors.modeAuto" },
  { value: "light", labelKey: "systemSettings.appearance.contentColors.modeLight" },
  { value: "dark", labelKey: "systemSettings.appearance.contentColors.modeDark" },
];

export function ContentColors() {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const mode = useAppStore((s) => s.contentMode);
  const light = useAppStore((s) => s.contentLight);
  const dark = useAppStore((s) => s.contentDark);
  const set = useAppStore((s) => s.setContentColors);
  const entries = useThemeStore((s) => s.content);
  const mdId = useAppStore((s) => s.markdownTheme);
  const legacyColors = useThemeStore((s) => s.markdown.find((e) => e.id === mdId)?.ownColors);

  return (
    <Section label={t("systemSettings.appearance.contentColors.sectionLabel")}>
      <Row
        title={t("systemSettings.appearance.contentColors.modeLabel")}
        desc={t("systemSettings.appearance.contentColors.modeDesc")}
      >
        <Select
          className={styles.select}
          ariaLabel={t("systemSettings.appearance.contentColors.modeLabel")}
          value={mode}
          options={MODE_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.labelKey) }))}
          onChange={(v) => set(v as ContentMode)}
        />
      </Row>
      {mode !== "follow" && (["light", "dark"] as const).filter((s) => mode === "auto" || mode === s).map((scheme) => {
        const selectedId = scheme === "light" ? light : dark;
        const paletteOptions = entries
          .filter((e) => e.scheme === scheme || e.id === selectedId)
          .map((e) => {
            const unusable = !e.usable || e.scheme !== scheme;
            return {
              value: e.id,
              disabled: unusable,
              label: `${displayThemeName(e, zh)}${unusable ? t("systemSettings.appearance.contentColors.unavailableSuffix") : ""}`,
            };
          });
        return (
          <Row
            key={scheme}
            title={t(scheme === "light"
              ? "systemSettings.appearance.contentColors.paletteLight"
              : "systemSettings.appearance.contentColors.paletteDark")}
          >
            <Select
              className={styles.select}
              ariaLabel={t(scheme === "light"
                ? "systemSettings.appearance.contentColors.paletteLightAria"
                : "systemSettings.appearance.contentColors.paletteDarkAria")}
              value={selectedId}
              options={paletteOptions}
              onChange={(v) => set(mode, scheme === "light" ? v : light, scheme === "dark" ? v : dark)}
            />
          </Row>
        );
      })}
      {legacyColors && (
        <p className={styles.note}>{t("systemSettings.appearance.contentColors.legacyColorsNote")}</p>
      )}
      {entries.some((e) => e.problems.length) && (
        <p className={styles.note}>{t("systemSettings.appearance.contentColors.problemsNote")}</p>
      )}
      <div className={styles.preview}>
        <MarkdownPreview source={t("systemSettings.appearance.contentColors.sampleMarkdown")} />
      </div>
    </Section>
  );
}
