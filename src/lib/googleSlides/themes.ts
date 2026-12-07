/**
 * Visual themes and structured layout types for native Google Slides creation.
 * All theme fills use solid RGB colors because Google Slides API v1 fills
 * do not support CSS gradients.
 */

export type GoogleSlidesThemeId =
  | "editorial"
  | "slate"
  | "midnight"
  | "forest"
  | "warm_dark";

export type GoogleSlidesLayout =
  | "title"
  | "section"
  | "bullets"
  | "title_and_body"
  | "two_column"
  | "cards"
  | "metrics"
  | "table"
  | "quote"
  | "title_only";

export interface SlideCardItem {
  heading?: string;
  value?: string;
  body?: string;
}

export interface SlideTableSpec {
  headers: string[];
  rows: string[][];
}

export interface SlideDraftSpec {
  title: string;
  subtitle?: string;
  body?: string;
  layout?: GoogleSlidesLayout;
  items?: SlideCardItem[];
  table?: SlideTableSpec;
  notes?: string;
}

export interface RgbColor {
  red: number;
  green: number;
  blue: number;
}

export interface SlideThemePalette {
  id: GoogleSlidesThemeId;
  bg: RgbColor;
  surface: RgbColor;
  surfaceBorder: RgbColor;
  accent: RgbColor;
  accentText: RgbColor;
  text: RgbColor;
  muted: RgbColor;
  faint: RgbColor;
  sectionBg: RgbColor;
  sectionText: RgbColor;
  sectionMuted: RgbColor;
  titleFont: string;
  bodyFont: string;
}

function hexToRgb(hex: string): RgbColor {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return {
    red: Number(r.toFixed(4)),
    green: Number(g.toFixed(4)),
    blue: Number(b.toFixed(4)),
  };
}

const SLIDE_THEMES: Record<GoogleSlidesThemeId, SlideThemePalette> = {
  editorial: {
    id: "editorial",
    bg: hexToRgb("#FBF8F3"),
    surface: hexToRgb("#F2ECE1"),
    surfaceBorder: hexToRgb("#DFD5C5"),
    accent: hexToRgb("#A44A2B"),
    accentText: hexToRgb("#FFFFFF"),
    text: hexToRgb("#1F1D1A"),
    muted: hexToRgb("#5C564E"),
    faint: hexToRgb("#8A8175"),
    sectionBg: hexToRgb("#2B2521"),
    sectionText: hexToRgb("#FBF8F3"),
    sectionMuted: hexToRgb("#D5C8B8"),
    titleFont: "Noto Serif SC",
    bodyFont: "Noto Sans SC",
  },
  slate: {
    id: "slate",
    bg: hexToRgb("#F7F9FC"),
    surface: hexToRgb("#EDF2F8"),
    surfaceBorder: hexToRgb("#D4DFEE"),
    accent: hexToRgb("#2563EB"),
    accentText: hexToRgb("#FFFFFF"),
    text: hexToRgb("#0F172A"),
    muted: hexToRgb("#475569"),
    faint: hexToRgb("#64748B"),
    sectionBg: hexToRgb("#1E3A8A"),
    sectionText: hexToRgb("#F8FAFC"),
    sectionMuted: hexToRgb("#BFDBFE"),
    titleFont: "Noto Sans SC",
    bodyFont: "Noto Sans SC",
  },
  midnight: {
    id: "midnight",
    bg: hexToRgb("#0F172A"),
    surface: hexToRgb("#1E293B"),
    surfaceBorder: hexToRgb("#334155"),
    accent: hexToRgb("#38BDF8"),
    accentText: hexToRgb("#0F172A"),
    text: hexToRgb("#F8FAFC"),
    muted: hexToRgb("#CBD5E1"),
    faint: hexToRgb("#94A3B8"),
    sectionBg: hexToRgb("#020617"),
    sectionText: hexToRgb("#F8FAFC"),
    sectionMuted: hexToRgb("#7DD3FC"),
    titleFont: "Noto Sans SC",
    bodyFont: "Noto Sans SC",
  },
  forest: {
    id: "forest",
    bg: hexToRgb("#F4F7F4"),
    surface: hexToRgb("#E6EFE7"),
    surfaceBorder: hexToRgb("#C9DEC9"),
    accent: hexToRgb("#2D6A4F"),
    accentText: hexToRgb("#FFFFFF"),
    text: hexToRgb("#1B2A22"),
    muted: hexToRgb("#4A5D52"),
    faint: hexToRgb("#6E8376"),
    sectionBg: hexToRgb("#1B4332"),
    sectionText: hexToRgb("#F4F7F4"),
    sectionMuted: hexToRgb("#B7E4C7"),
    titleFont: "Noto Serif SC",
    bodyFont: "Noto Sans SC",
  },
  warm_dark: {
    id: "warm_dark",
    bg: hexToRgb("#181615"),
    surface: hexToRgb("#252220"),
    surfaceBorder: hexToRgb("#3A3531"),
    accent: hexToRgb("#D97757"),
    accentText: hexToRgb("#FFFFFF"),
    text: hexToRgb("#F5F1EB"),
    muted: hexToRgb("#C4BCB0"),
    faint: hexToRgb("#8C8378"),
    sectionBg: hexToRgb("#2C1E1A"),
    sectionText: hexToRgb("#F5F1EB"),
    sectionMuted: hexToRgb("#F0B8A3"),
    titleFont: "Noto Serif SC",
    bodyFont: "Noto Sans SC",
  },
};

const VALID_LAYOUTS = new Set<string>([
  "title",
  "section",
  "bullets",
  "title_and_body",
  "two_column",
  "cards",
  "metrics",
  "table",
  "quote",
  "title_only",
]);

export function isGoogleSlidesThemeId(value: unknown): value is GoogleSlidesThemeId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SLIDE_THEMES, value);
}

export function isGoogleSlidesLayout(value: unknown): value is GoogleSlidesLayout {
  return typeof value === "string" && VALID_LAYOUTS.has(value);
}

export function resolveSlideTheme(theme?: GoogleSlidesThemeId): SlideThemePalette {
  return SLIDE_THEMES[theme ?? "editorial"] ?? SLIDE_THEMES.editorial;
}
