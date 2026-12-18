import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Download, Monitor, Moon, Palette, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAppStore, type FontScheme, type ThemeMode } from "../../stores/appStore";
import { useThemeStore } from "../../stores/themeStore";
import { displayThemeName, type ThemeEntry } from "../../lib/theme/registry";
import { FONT_PACK_IDS } from "../../lib/theme/fontPacks";
import { resolveContentTheme, resolvedContentPalette } from "../../lib/theme/contentColors";
import { useScheme, type ColorScheme } from "../../lib/theme/scheme";
import { themeMenuPosition } from "./themeMenuPosition";
import { hasOpenModal } from "../common/ModalShell";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import styles from "./ThemeMenu.module.css";

type Axis = "ui" | "font" | "content" | "markdown";

const HEI_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Source Han Sans SC", "Noto Sans CJK SC", sans-serif';
const SYSTEM_FONTS: { id: FontScheme; labelKey: string; previewFont: string }[] = [
  { id: "manuscript", labelKey: "systemSettings.appearance.fontManuscript", previewFont: '"Spectral", Georgia, "Songti SC", "Noto Serif CJK SC", serif' },
  { id: "song", labelKey: "systemSettings.appearance.fontSong", previewFont: 'Georgia, Cambria, "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", STSong, SimSun, serif' },
  { id: "hei", labelKey: "systemSettings.appearance.fontHei", previewFont: HEI_STACK },
  { id: "kai", labelKey: "systemSettings.appearance.fontKai", previewFont: '"Iowan Old Style", Georgia, "Kaiti SC", STKaiti, KaiTi, "Noto Serif CJK SC", serif' },
];
const PACK_LABELS: Record<(typeof FONT_PACK_IDS)[number], string> = {
  harmonyos: "systemSettings.appearance.fontHarmonyos",
  misans: "systemSettings.appearance.fontMisans",
};

const MODES: { id: ThemeMode; labelKey: string; Icon: typeof Sun }[] = [
  { id: "light", labelKey: "settings.light", Icon: Sun },
  { id: "dark", labelKey: "settings.dark", Icon: Moon },
  { id: "system", labelKey: "settings.system", Icon: Monitor },
];

const AXES: { id: Axis; labelKey: string }[] = [
  { id: "ui", labelKey: "themeMenu.axisTheme" },
  { id: "font", labelKey: "themeMenu.axisFont" },
  { id: "content", labelKey: "themeMenu.axisPaper" },
  { id: "markdown", labelKey: "themeMenu.axisType" },
];

const PAPER_MODES = [
  { id: "follow", labelKey: "systemSettings.appearance.contentColors.modeShortFollow" },
  { id: "auto", labelKey: "systemSettings.appearance.contentColors.modeShortAuto" },
  { id: "light", labelKey: "systemSettings.appearance.contentColors.modeShortLight" },
  { id: "dark", labelKey: "systemSettings.appearance.contentColors.modeShortDark" },
] as const;

/** Single-card 4-axis appearance & typography quick switcher popover. */
export function ThemeMenu() {
  const { t, i18n } = useTranslation();
  const mode = useAppStore((s) => s.theme);
  const light = useAppStore((s) => s.themeLight);
  const dark = useAppStore((s) => s.themeDark);
  const fontScheme = useAppStore((s) => s.fontScheme);
  const fontPacks = useAppStore((s) => s.fontPacks);
  const markdown = useAppStore((s) => s.markdownTheme);
  const scheme = useScheme();
  const contentMode = useAppStore((s) => s.contentMode);
  const contentLight = useAppStore((s) => s.contentLight);
  const contentDark = useAppStore((s) => s.contentDark);
  const ui = useThemeStore((s) => s.ui);
  const md = useThemeStore((s) => s.markdown);
  const contentEntries = useThemeStore((s) => s.content);
  const loading = useThemeStore((s) => s.loading);

  const [open, setOpen] = useState(false);
  const [axis, setAxis] = useState<Axis>("ui");
  const [error, setError] = useState(false);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const isZh = i18n.language.startsWith("zh");
  const nameOf = (entry: ThemeEntry) => displayThemeName(entry, isZh);

  const contentScheme: ColorScheme = contentMode === "light" || contentMode === "dark" ? contentMode : scheme;
  const activeContentId = contentScheme === "dark" ? contentDark : contentLight;
  const activeContentEntry = useMemo(
    () => resolveContentTheme(contentEntries, activeContentId, contentScheme),
    [contentEntries, activeContentId, contentScheme],
  );
  const previewPalette = useMemo(
    () => (contentMode === "follow" ? null : resolvedContentPalette(activeContentEntry)),
    [contentMode, activeContentEntry],
  );

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open) return;
    setError(false);
    useAppStore.getState().refreshFontPacks();
    void useThemeStore.getState().load().catch(() => setError(true));
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const box = panel.current;
      if (!anchor || !box) return;
      const pos = themeMenuPosition({
        viewport: { width: window.innerWidth, height: window.innerHeight },
        anchor,
        root: { width: box.offsetWidth, height: box.offsetHeight },
        child: { width: 0, height: 0 },
        rowOffset: 0,
      });
      setPosition({ left: pos.left, top: pos.top });
    };
    place();
    const observer = new ResizeObserver(place);
    if (panel.current) observer.observe(panel.current);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [open, axis, mode]);

  useLayoutEffect(() => {
    if (!open) return;
    const first = panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    first?.focus();
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (hasOpenModal() || useAppStore.getState().showCommandPalette) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const onPanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  const activeUiName = useMemo(() => {
    const id = scheme === "dark" ? dark : light;
    const found = ui.find((entry) => entry.id === id);
    return found ? nameOf(found) : id;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isZh captures language
  }, [ui, scheme, dark, light, isZh]);

  const renderUiGrid = (polarity: ColorScheme) => {
    const selectedId = polarity === "dark" ? dark : light;
    const entries = ui.filter((entry) => entry.scheme === polarity);
    return (
      <div key={polarity} className={styles.band}>
        {mode === "system" && <p className={styles.bandNote}>{t(`settings.${polarity}`)}</p>}
        <div className={styles.grid}>
          {entries.map((entry) => {
            const active = entry.id === selectedId;
            const fullName = nameOf(entry);
            const parts = fullName.split(" · ");
            const shortName = parts.length > 1 ? parts[parts.length - 1] : fullName;
            return (
              <button
                key={`${entry.source}:${entry.id}:${entry.path ?? ""}`}
                type="button"
                className={styles.gridBtn}
                aria-pressed={active}
                disabled={!entry.usable}
                title={!entry.usable ? t("themeMenu.unavailable") : fullName}
                onClick={() => {
                  if (entry.scheme) useAppStore.getState().setThemeFor(entry.scheme, entry.id);
                }}
              >
                <span className={styles.shellSample} data-theme={entry.id} data-scheme={entry.scheme} aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span className={styles.gridLabel}>
                  <span>{shortName}</span>
                  {active && <Check size={12} aria-hidden="true" />}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const previewStyle: CSSProperties | undefined = previewPalette
    ? {
        background: previewPalette["--md-color-bg"],
        borderColor: previewPalette["--md-color-border"],
        color: previewPalette["--md-color-text"],
      }
    : undefined;
  const previewTitleStyle: CSSProperties | undefined = previewPalette
    ? { color: previewPalette["--md-color-h1"] }
    : undefined;

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={styles.trigger}
        aria-label={t("settings.theme")}
        title={`${t("settings.theme")} · ${activeUiName}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Palette size={15} strokeWidth={1.7} />
      </button>

      {open &&
        createPortal(
          <div className={styles.overlay} data-context-menu onMouseDown={close}>
            <div
              ref={panel}
              tabIndex={-1}
              role="dialog"
              aria-label={t("themeMenu.panelTitle")}
              className={styles.panel}
              style={{ left: position.left, top: position.top }}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={onPanelKeyDown}
            >
              <div className={styles.head}>
                <strong>{t("themeMenu.panelTitle")}</strong>
                <button
                  type="button"
                  className={styles.allBtn}
                  onClick={() => {
                    close();
                    useAppStore.getState().openSettings("appearance");
                  }}
                >
                  <span>{t("themeMenu.allSettings")}</span>
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              </div>

              <div className={styles.modeRow} role="group" aria-label={t("systemSettings.appearance.modeLabel")}>
                {MODES.map(({ id, labelKey, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    className={styles.modeBtn}
                    aria-pressed={mode === id}
                    onClick={() => useAppStore.getState().setTheme(id)}
                  >
                    <Icon size={13} aria-hidden="true" />
                    <span>{t(labelKey)}</span>
                  </button>
                ))}
              </div>

              <div className={styles.axes} role="tablist" aria-label={t("themeMenu.panelTitle")}>
                {AXES.map(({ id, labelKey }) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    className={styles.axisBtn}
                    aria-selected={axis === id}
                    onClick={() => setAxis(id)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>

              <div className={styles.content}>
                {(loading || error) && (
                  <p className={styles.note} role="status">
                    {t(error ? "themeMenu.loadFailed" : "themeMenu.loading")}
                  </p>
                )}

                {axis === "ui" && (
                  mode === "system" ? (
                    <>
                      {renderUiGrid("light")}
                      {renderUiGrid("dark")}
                    </>
                  ) : (
                    renderUiGrid(mode)
                  )
                )}

                {axis === "font" && (
                  <div className={styles.rows}>
                    {SYSTEM_FONTS.map((font) => (
                      <button
                        key={font.id}
                        type="button"
                        className={styles.rowBtn}
                        aria-pressed={fontScheme === font.id}
                        onClick={() => useAppStore.getState().setFontScheme(font.id)}
                      >
                        <span className={styles.fontSample} style={{ fontFamily: font.previewFont }} aria-hidden="true">
                          文 Aa
                        </span>
                        <span className={styles.rowLabel}>{t(font.labelKey)}</span>
                        {fontScheme === font.id && <Check size={14} className={styles.rowTail} aria-hidden="true" />}
                      </button>
                    ))}
                    <div className={styles.divider} />
                    {FONT_PACK_IDS.map((id) => {
                      const pack = fontPacks[id];
                      const pct = pack.total > 0 ? Math.round((pack.done / pack.total) * 100) : 0;
                      const packLabel = id === "harmonyos" ? `"HarmonyOS Sans SC", ${HEI_STACK}` : `"MiSans", ${HEI_STACK}`;
                      return (
                        <button
                          key={id}
                          type="button"
                          className={styles.rowBtn}
                          aria-pressed={fontScheme === id}
                          disabled={pack.status === "downloading"}
                          onClick={() => {
                            const app = useAppStore.getState();
                            app.setFontScheme(id);
                            if (app.fontPacks[id].status === "error") void app.downloadFontPack(id);
                          }}
                        >
                          <span className={styles.fontSample} style={{ fontFamily: packLabel }} aria-hidden="true">
                            文 Aa
                          </span>
                          <span className={styles.rowLabel}>{t(PACK_LABELS[id])}</span>
                          {pack.status === "absent" ? (
                            <small className={styles.rowMeta}>
                              <Download size={12} aria-hidden="true" />
                              <span>{t("themeMenu.fontPackGet")}</span>
                            </small>
                          ) : pack.status === "downloading" ? (
                            <small className={styles.rowMeta}>
                              {t("themeMenu.fontPackDownloading", { pct })}
                            </small>
                          ) : pack.status === "error" ? (
                            <small className={styles.rowMeta}>{t("themeMenu.fontPackError")}</small>
                          ) : fontScheme === id ? (
                            <Check size={14} className={styles.rowTail} aria-hidden="true" />
                          ) : (
                            <small className={styles.rowMeta}>{t("themeMenu.fontPackInstalled")}</small>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {axis === "content" && (
                  <>
                    <div className={styles.paperModeRow} role="group" aria-label={t("systemSettings.appearance.contentColors.modeLabel")}>
                      {PAPER_MODES.map(({ id, labelKey }) => (
                        <button
                          key={id}
                          type="button"
                          className={styles.modeBtn}
                          aria-pressed={contentMode === id}
                          onClick={() => useAppStore.getState().setContentColors(id)}
                        >
                          {t(labelKey)}
                        </button>
                      ))}
                    </div>
                    <div className={styles.grid}>
                      {contentEntries
                        .filter((entry) => entry.scheme === contentScheme)
                        .map((entry) => {
                          const pal = resolvedContentPalette(entry);
                          const active = contentMode !== "follow" && activeContentEntry.id === entry.id;
                          return (
                            <button
                              key={`${entry.source}:${entry.path ?? entry.id}`}
                              type="button"
                              className={styles.gridBtn}
                              aria-pressed={active}
                              disabled={!entry.usable}
                              title={!entry.usable ? t("themeMenu.unavailable") : nameOf(entry)}
                              onClick={() => {
                                const nextMode = contentMode === "follow" ? "auto" : contentMode;
                                useAppStore
                                  .getState()
                                  .setContentColors(
                                    nextMode,
                                    contentScheme === "light" ? entry.id : contentLight,
                                    contentScheme === "dark" ? entry.id : contentDark,
                                  );
                              }}
                            >
                              <span
                                className={styles.paperSample}
                                style={{
                                  background: pal["--md-color-bg"],
                                  borderColor: pal["--md-color-border"],
                                  color: pal["--md-color-h1"],
                                }}
                                aria-hidden="true"
                              >
                                {t("themeMenu.paperSample")}
                              </span>
                              <span className={styles.gridLabel}>
                                <span>{nameOf(entry)}</span>
                                {active && <Check size={12} aria-hidden="true" />}
                              </span>
                            </button>
                          );
                        })}
                    </div>
                  </>
                )}

                {axis === "markdown" && (
                  <div className={styles.rows}>
                    {md.map((entry) => (
                      <button
                        key={`${entry.source}:${entry.path ?? entry.id}`}
                        type="button"
                        className={styles.rowBtn}
                        aria-pressed={markdown === entry.id}
                        disabled={!entry.usable}
                        title={!entry.usable ? t("themeMenu.unavailable") : nameOf(entry)}
                        onClick={() => useAppStore.getState().setMarkdownTheme(entry.id)}
                      >
                        <span className={styles.rowLabel}>{nameOf(entry)}</span>
                        <small className={styles.rowMeta}>
                          {t(entry.source === "builtin" ? "themeMenu.sourceBuiltin" : "themeMenu.sourceCustom")}
                        </small>
                        {markdown === entry.id && <Check size={14} aria-hidden="true" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className={`${styles.previewBox} md-body`} style={previewStyle} data-md-theme={markdown}>
                <h3 className={styles.previewTitle} style={previewTitleStyle}>
                  {t("themeMenu.previewTitle")}
                </h3>
                <p className={styles.previewBody}>{t("themeMenu.previewBody")}</p>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
