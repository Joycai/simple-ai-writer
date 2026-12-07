import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../../../stores/appStore";
import { useThemeStore } from "../../../stores/themeStore";
import {
  contrastGrade, contrastRatio, resolvedContentPalette, resolveContentTheme, type ContentMode,
} from "../../../lib/theme/contentColors";
import { displayThemeName, usableCount, type ThemeEntry } from "../../../lib/theme/registry";
import { useScheme, type ColorScheme } from "../../../lib/theme/scheme";
import { Badge } from "../../common/Badge";
import { MarkdownPreview } from "../../common/MarkdownPreview";
import { SegmentedControl } from "../../common/SegmentedControl";
import { ThemeCard } from "./AppearanceThemes";
import { Row, Section } from "./bits";
import bands from "./ThemeCards.module.css";
import ui from "../settingsUi.module.css";
import styles from "./ContentColors.module.css";

const MODE_OPTIONS: { value: ContentMode; labelKey: string }[] = [
  { value: "follow", labelKey: "systemSettings.appearance.contentColors.modeShortFollow" },
  { value: "auto", labelKey: "systemSettings.appearance.contentColors.modeShortAuto" },
  { value: "light", labelKey: "systemSettings.appearance.contentColors.modeShortLight" },
  { value: "dark", labelKey: "systemSettings.appearance.contentColors.modeShortDark" },
];

function ContentSwatch({ entry }: { entry: ThemeEntry }) {
  const { t } = useTranslation();
  const palette = useMemo(() => resolvedContentPalette(entry), [entry]);
  const dots = [
    palette["--md-color-h1"],
    palette["--md-color-h2"],
    palette["--md-color-h3"],
    palette["--md-color-link"],
    palette["--md-color-quote-1"],
  ];

  return (
    <div
      className={styles.swatch}
      style={{ background: palette["--md-color-bg"], borderColor: palette["--md-color-border"] }}
      aria-hidden
    >
      <div className={styles.swatchHead} style={{ color: palette["--md-color-h1"] }}>
        {t("systemSettings.appearance.contentColors.swatchHeading")}
      </div>
      <div className={styles.swatchSub} style={{ color: palette["--md-color-h2"] }}>
        {t("systemSettings.appearance.contentColors.swatchSubheading")}
      </div>
      <div className={styles.swatchBody} style={{ color: palette["--md-color-text"] }}>
        {t("systemSettings.appearance.contentColors.swatchBody")}{" "}
        <span
          className={styles.swatchLink}
          style={{ color: palette["--md-color-link"], borderBottomColor: palette["--md-color-link-decoration"] }}
        >
          {t("systemSettings.appearance.contentColors.swatchLink")}
        </span>
      </div>
      <div
        className={styles.swatchQuote}
        style={{
          background: palette["--md-color-quote-bg"],
          borderLeftColor: palette["--md-color-quote-1"],
          color: palette["--md-color-dim"],
        }}
      >
        {t("systemSettings.appearance.contentColors.swatchQuote")}
      </div>
      <div className={styles.swatchDots}>
        {dots.map((color, idx) => (
          <span key={idx} className={styles.swatchDot} style={{ background: color }} />
        ))}
      </div>
    </div>
  );
}

export function ContentColors() {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const schemeNow = useScheme();
  const mode = useAppStore((s) => s.contentMode);
  const light = useAppStore((s) => s.contentLight);
  const dark = useAppStore((s) => s.contentDark);
  const set = useAppStore((s) => s.setContentColors);
  const entries = useThemeStore((s) => s.content);
  const mdId = useAppStore((s) => s.markdownTheme);
  const legacyColors = useThemeStore((s) => s.markdown.find((e) => e.id === mdId)?.ownColors);

  const activeBands: ColorScheme[] = mode === "auto" ? ["light", "dark"] : mode === "follow" ? [] : [mode];
  const previewScheme: ColorScheme = mode === "auto" || mode === "follow" ? schemeNow : mode;
  const activeEntry = resolveContentTheme(entries, previewScheme === "dark" ? dark : light, previewScheme);
  const activePalette = useMemo(() => resolvedContentPalette(activeEntry), [activeEntry]);
  const textRatio = contrastRatio(activePalette["--md-color-text"], activePalette["--md-color-bg"]);
  const linkRatio = contrastRatio(activePalette["--md-color-link"], activePalette["--md-color-bg"]);
  const grade = textRatio !== null ? contrastGrade(textRatio) : null;

  return (
    <Section
      label={t("systemSettings.appearance.contentColors.sectionLabel")}
      action={<span className={bands.tag}>{t("systemSettings.appearance.contentThemeCount", { count: usableCount(entries) })}</span>}
    >
      <Row
        title={t("systemSettings.appearance.contentColors.modeLabel")}
        desc={t("systemSettings.appearance.contentColors.modeDesc")}
      >
        <SegmentedControl
          size="sm"
          ariaLabel={t("systemSettings.appearance.contentColors.modeLabel")}
          value={mode}
          options={MODE_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.labelKey) }))}
          onChange={(v) => set(v)}
        />
      </Row>
      {activeBands.length > 0 && (
        <div className={ui.rowStacked}>
          {activeBands.map((scheme) => {
            const selectedId = scheme === "light" ? light : dark;
            const resolved = resolveContentTheme(entries, selectedId, scheme);
            const cards = entries.filter((e) => e.scheme === scheme || (e.missing && e.id === selectedId));
            return (
              <div key={scheme} className={bands.band}>
                <div className={bands.bandHead}>
                  <span>{t(scheme === "light" ? "systemSettings.appearance.bandLight" : "systemSettings.appearance.bandDark")}</span>
                  <span className={bands.bandRule} />
                  <span className={bands.bandCurrent}>{displayThemeName(resolved, zh)}</span>
                </div>
                <div className={bands.grid}>
                  {cards.map((entry) => (
                    <ThemeCard
                      key={`${entry.source}:${entry.path ?? entry.id}`}
                      entry={entry}
                      active={resolved.id === entry.id}
                      isZh={zh}
                      onPick={() => set(mode, scheme === "light" ? entry.id : light, scheme === "dark" ? entry.id : dark)}
                      sample={<ContentSwatch entry={entry} />}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {legacyColors && (
        <p className={styles.note}>{t("systemSettings.appearance.contentColors.legacyColorsNote")}</p>
      )}
      {mode === "follow" && entries.some((e) => e.problems.length) && (
        <p className={styles.note}>{t("systemSettings.appearance.contentColors.problemsNote")}</p>
      )}
      <div className={styles.previewWrap}>
        <div className={styles.previewHead}>
          <span className={styles.previewTitle}>
            {t("systemSettings.appearance.contentColors.previewTitle")} ·{" "}
            {mode === "follow"
              ? t("systemSettings.appearance.contentColors.followShort")
              : displayThemeName(activeEntry, zh)}
          </span>
          {mode !== "follow" && textRatio !== null && grade !== null && (
            <Badge
              tone={grade === "AAA" || grade === "AA" ? "success" : "warning"}
              title={linkRatio !== null
                ? t("systemSettings.appearance.contentColors.linkContrastTitle", { ratio: linkRatio.toFixed(1) })
                : undefined}
            >
              {t("systemSettings.appearance.contentColors.contrastLabel", {
                ratio: textRatio.toFixed(1),
                grade: grade === "low" ? t("systemSettings.appearance.contentColors.gradeLow") : grade,
              })}
            </Badge>
          )}
        </div>
        <div className={styles.preview}>
          <MarkdownPreview source={t("systemSettings.appearance.contentColors.sampleMarkdown")} />
        </div>
      </div>
    </Section>
  );
}
