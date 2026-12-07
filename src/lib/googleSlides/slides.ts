/**
 * Google Slides v1 presentation reading, themed multi-layout creation, and
 * targeted `batchUpdate` with optimistic concurrency (`writeControl.requiredRevisionId`).
 */

import { getDb } from "../project";
import {
  getCreationRecord,
  googleSlidesEditUrl,
  markCreationPopulated,
  upsertCreationRecord,
  type ProjectDbLike,
} from "./bindings";
import { GOOGLE_SLIDES_API_BASE, readGoogleSlidesAccount } from "./config";
import { GoogleSlidesError, isGoogleSlidesError } from "./errors";
import { isGoogleSlidesEnabled } from "./flag";
import { googleApiFetch } from "./oauth";
import {
  resolveSlideTheme,
  type GoogleSlidesLayout,
  type GoogleSlidesThemeId,
  type RgbColor,
  type SlideCardItem,
  type SlideDraftSpec,
  type SlideThemePalette,
} from "./themes";

interface ParsedSlideElement {
  objectId: string;
  kind: "title" | "subtitle" | "body" | "shape" | "table";
  text: string;
  placeholderType?: string;
}

interface ParsedSlide {
  slideNumber: number;
  objectId: string;
  elements: ParsedSlideElement[];
  speakerNotes: string;
}

export interface ParsedPresentation {
  presentationId: string;
  title: string;
  revisionId: string;
  editUrl: string;
  slides: ParsedSlide[];
}

interface SlideElementUpdate {
  slideNumber: number;
  elementId: string;
  originalText: string;
  newText: string;
}

interface RawTextElement {
  textRun?: { content?: string };
}

interface RawPageElement {
  objectId?: string;
  shape?: {
    placeholder?: { type?: string };
    text?: { textElements?: RawTextElement[] };
  };
  table?: {
    tableRows?: {
      tableCells?: { text?: { textElements?: RawTextElement[] } }[];
    }[];
  };
}

interface RawSlide {
  objectId?: string;
  pageElements?: RawPageElement[];
  slideProperties?: {
    notesPage?: {
      notesProperties?: { speakerNotesObjectId?: string };
      pageElements?: RawPageElement[];
    };
  };
}

interface RawPresentation {
  presentationId?: string;
  title?: string;
  revisionId?: string;
  slides?: RawSlide[];
}

const SLIDE_H = 405;

function assertEnabledAndAuthorized() {
  if (!isGoogleSlidesEnabled()) {
    throw new GoogleSlidesError("beta_disabled", "Google Slides lab integration is disabled.");
  }
  const account = readGoogleSlidesAccount();
  if (!account) {
    throw new GoogleSlidesError("not_authorized", "Google account is not connected.");
  }
  return account;
}

function extractTextRuns(elements: RawTextElement[] | undefined): string {
  if (!elements?.length) return "";
  const raw = elements.map((el) => el.textRun?.content ?? "").join("");
  return raw.replace(/\r?\n$/, "");
}

function classifyElementKind(
  placeholderType?: string,
  objectId = "",
): ParsedSlideElement["kind"] {
  switch (placeholderType) {
    case "TITLE":
    case "CENTERED_TITLE":
      return "title";
    case "SUBTITLE":
      return "subtitle";
    case "BODY":
      return "body";
    default:
      if (objectId.startsWith("saw_title_")) return "title";
      if (objectId.startsWith("saw_sub_")) return "subtitle";
      if (objectId.startsWith("saw_body_")) return "body";
      return "shape";
  }
}

export function parsePresentation(raw: RawPresentation): ParsedPresentation {
  const presentationId = raw.presentationId ?? "";
  const slides: ParsedSlide[] = (raw.slides ?? []).map((slide, idx) => {
    const elements: ParsedSlideElement[] = [];
    for (const pe of slide.pageElements ?? []) {
      const objectId = pe.objectId ?? "";
      if (!objectId) continue;
      if (pe.shape) {
        const placeholderType = pe.shape.placeholder?.type;
        const text = extractTextRuns(pe.shape.text?.textElements);
        if (objectId.startsWith("saw_deco_") && !text.trim()) {
          continue;
        }
        elements.push({
          objectId,
          kind: classifyElementKind(placeholderType, objectId),
          text,
          ...(placeholderType ? { placeholderType } : {}),
        });
      } else if (pe.table) {
        const rows = (pe.table.tableRows ?? [])
          .map((row) =>
            (row.tableCells ?? [])
              .map((cell) => extractTextRuns(cell.text?.textElements).replace(/\n+/g, " "))
              .join(" | "),
          )
          .filter(Boolean);
        elements.push({
          objectId,
          kind: "table",
          text: rows.join("\n"),
        });
      }
    }

    let speakerNotes = "";
    const notesPage = slide.slideProperties?.notesPage;
    if (notesPage) {
      const notesId = notesPage.notesProperties?.speakerNotesObjectId;
      const notesShape = (notesPage.pageElements ?? []).find((el) =>
        notesId ? el.objectId === notesId : el.shape?.placeholder?.type === "BODY",
      );
      speakerNotes = extractTextRuns(notesShape?.shape?.text?.textElements);
    }

    return {
      slideNumber: idx + 1,
      objectId: slide.objectId ?? `slide-${idx + 1}`,
      elements,
      speakerNotes,
    };
  });

  return {
    presentationId,
    title: raw.title || "Untitled presentation",
    revisionId: raw.revisionId ?? "",
    editUrl: googleSlidesEditUrl(presentationId),
    slides,
  };
}

/** Fetch and parse a Google Slides presentation along with its current `revisionId`. */
export async function getPresentation(
  presentationId: string,
  signal?: AbortSignal,
): Promise<ParsedPresentation> {
  assertEnabledAndAuthorized();
  const editUrl = googleSlidesEditUrl(presentationId);
  const url = `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(presentationId)}`;
  const res = await googleApiFetch(
    url,
    { method: "GET", signal },
    { editUrl, presentationId },
  );
  const raw = (await res.json()) as RawPresentation;
  return parsePresentation(raw);
}

// ─── Rich Text & Bullet Parsing ──────────────────────────────────────────────

type BulletPreset = "BULLET_DISC_CIRCLE_SQUARE" | "NUMBERED_DIGIT_ALPHA_ROMAN";

interface TextRangeSpan {
  start: number;
  end: number;
}

interface BulletRun {
  start: number;
  end: number;
  preset: BulletPreset;
}

interface ParsedRichText {
  text: string;
  boldRanges: TextRangeSpan[];
  bulletRuns: BulletRun[];
}

function stripInlineBold(line: string, offset: number): { clean: string; bolds: TextRangeSpan[] } {
  const bolds: TextRangeSpan[] = [];
  let clean = "";
  let cursor = 0;
  const re = /\*\*([^*\n]+?)\*\*/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    if (match.index > cursor) {
      clean += line.slice(cursor, match.index);
    }
    const start = offset + clean.length;
    clean += match[1];
    const end = offset + clean.length;
    if (end > start) {
      bolds.push({ start, end });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < line.length) {
    clean += line.slice(cursor);
  }
  return { clean, bolds };
}

function parseRichText(rawInput: string, enableBullets = true): ParsedRichText {
  const normalized = rawInput.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { text: "", boldRanges: [], bulletRuns: [] };
  }

  const lines = normalized.split("\n");
  const outLines: string[] = [];
  const boldRanges: TextRangeSpan[] = [];
  const bulletRuns: BulletRun[] = [];

  let offset = 0;
  let activeRun: BulletRun | null = null;

  const closeRun = () => {
    if (activeRun && activeRun.end > activeRun.start) {
      bulletRuns.push(activeRun);
    }
    activeRun = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let preset: BulletPreset | null = null;
    let bodyLine = line;

    if (enableBullets) {
      const unordered = /^\s*(?:[-*•])\s+(.+)$/.exec(line);
      const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
      if (unordered) {
        preset = "BULLET_DISC_CIRCLE_SQUARE";
        bodyLine = unordered[1];
      } else if (ordered) {
        preset = "NUMBERED_DIGIT_ALPHA_ROMAN";
        bodyLine = ordered[1];
      }
    }

    const { clean, bolds } = stripInlineBold(bodyLine, offset);
    boldRanges.push(...bolds);
    outLines.push(clean);

    const lineStart = offset;
    const lineEnd = offset + clean.length;
    if (preset && clean.length > 0) {
      if (activeRun && activeRun.preset === preset) {
        activeRun.end = lineEnd;
      } else {
        closeRun();
        activeRun = { start: lineStart, end: lineEnd, preset };
      }
    } else {
      closeRun();
    }

    offset = lineEnd + (i < lines.length - 1 ? 1 : 0);
  }
  closeRun();

  return {
    text: outLines.join("\n"),
    boldRanges,
    bulletRuns,
  };
}

// ─── Slides API v1 Batch Request Helpers ─────────────────────────────────────

function elemProps(slideId: string, x: number, y: number, w: number, h: number) {
  return {
    pageObjectId: slideId,
    size: {
      width: { magnitude: w, unit: "PT" },
      height: { magnitude: h, unit: "PT" },
    },
    transform: {
      scaleX: 1,
      scaleY: 1,
      translateX: x,
      translateY: y,
      unit: "PT",
    },
  };
}

function addBox(
  requests: Record<string, unknown>[],
  opts: {
    slideId: string;
    objectId: string;
    shapeType: "RECTANGLE" | "ROUND_RECTANGLE" | "TEXT_BOX";
    x: number;
    y: number;
    w: number;
    h: number;
    fill?: RgbColor;
    border?: RgbColor;
    borderWidth?: number;
    noOutline?: boolean;
    contentAlignment?: "TOP" | "MIDDLE" | "BOTTOM";
  },
) {
  requests.push({
    createShape: {
      objectId: opts.objectId,
      shapeType: opts.shapeType,
      elementProperties: elemProps(opts.slideId, opts.x, opts.y, opts.w, opts.h),
    },
  });

  const shapeProperties: Record<string, unknown> = {};
  const fields: string[] = [];

  if (opts.fill) {
    shapeProperties.shapeBackgroundFill = {
      solidFill: { color: { rgbColor: opts.fill } },
    };
    fields.push("shapeBackgroundFill.solidFill.color");
  }
  if (opts.noOutline) {
    shapeProperties.outline = { propertyState: "NOT_RENDERED" };
    fields.push("outline.propertyState");
  } else if (opts.border) {
    shapeProperties.outline = {
      outlineFill: { solidFill: { color: { rgbColor: opts.border } } },
      weight: { magnitude: opts.borderWidth ?? 0.75, unit: "PT" },
    };
    fields.push("outline.outlineFill.solidFill.color", "outline.weight");
  }
  if (opts.contentAlignment) {
    shapeProperties.contentAlignment = opts.contentAlignment;
    fields.push("contentAlignment");
  }

  if (fields.length > 0) {
    requests.push({
      updateShapeProperties: {
        objectId: opts.objectId,
        shapeProperties,
        fields: fields.join(","),
      },
    });
  }
}

function addTextBox(
  requests: Record<string, unknown>[],
  opts: {
    slideId: string;
    objectId: string;
    x: number;
    y: number;
    w: number;
    h: number;
    text: string;
    fontFamily: string;
    fontSize: number;
    color: RgbColor;
    bold?: boolean;
    italic?: boolean;
    alignment?: "START" | "CENTER" | "END";
    lineSpacing?: number;
    spaceBelow?: number;
    contentAlignment?: "TOP" | "MIDDLE" | "BOTTOM";
    richBullets?: boolean;
  },
) {
  const parsed = opts.richBullets
    ? parseRichText(opts.text, true)
    : parseRichText(opts.text, false);
  if (!parsed.text) return;

  addBox(requests, {
    slideId: opts.slideId,
    objectId: opts.objectId,
    shapeType: "TEXT_BOX",
    x: opts.x,
    y: opts.y,
    w: opts.w,
    h: opts.h,
    contentAlignment: opts.contentAlignment,
  });

  requests.push({
    insertText: {
      objectId: opts.objectId,
      insertionIndex: 0,
      text: parsed.text,
    },
  });

  const textStyle: Record<string, unknown> = {
    fontFamily: opts.fontFamily,
    fontSize: { magnitude: opts.fontSize, unit: "PT" },
    foregroundColor: { opaqueColor: { rgbColor: opts.color } },
    bold: Boolean(opts.bold),
  };
  const styleFields = ["fontFamily", "fontSize", "foregroundColor", "bold"];
  if (opts.italic) {
    textStyle.italic = true;
    styleFields.push("italic");
  }

  requests.push({
    updateTextStyle: {
      objectId: opts.objectId,
      textRange: { type: "ALL" },
      style: textStyle,
      fields: styleFields.join(","),
    },
  });

  for (const span of parsed.boldRanges) {
    if (span.end > span.start) {
      requests.push({
        updateTextStyle: {
          objectId: opts.objectId,
          textRange: { type: "FIXED_RANGE", startIndex: span.start, endIndex: span.end },
          style: { bold: true },
          fields: "bold",
        },
      });
    }
  }

  const paraStyle: Record<string, unknown> = {};
  const paraFields: string[] = [];
  if (opts.alignment) {
    paraStyle.alignment = opts.alignment;
    paraFields.push("alignment");
  }
  if (opts.lineSpacing) {
    paraStyle.lineSpacing = opts.lineSpacing;
    paraFields.push("lineSpacing");
  }
  if (opts.spaceBelow && opts.spaceBelow > 0) {
    paraStyle.spaceBelow = { magnitude: opts.spaceBelow, unit: "PT" };
    paraFields.push("spaceBelow");
  }
  if (paraFields.length > 0) {
    requests.push({
      updateParagraphStyle: {
        objectId: opts.objectId,
        textRange: { type: "ALL" },
        style: paraStyle,
        fields: paraFields.join(","),
      },
    });
  }

  for (const run of parsed.bulletRuns) {
    if (run.end > run.start) {
      requests.push({
        createParagraphBullets: {
          objectId: opts.objectId,
          textRange: { type: "FIXED_RANGE", startIndex: run.start, endIndex: run.end },
          bulletPreset: run.preset,
        },
      });
    }
  }
}

function adaptiveBodySize(text: string): number {
  const len = text.trim().length;
  const lineCount = text.split("\n").length;
  if (len > 440 || lineCount > 11) return 12;
  if (len > 240 || lineCount > 7) return 13.5;
  return 15;
}

function resolveSlideLayout(slide: SlideDraftSpec, index: number): GoogleSlidesLayout {
  if (slide.layout) return slide.layout;
  if (slide.table && (slide.table.headers.length > 0 || slide.table.rows.length > 0)) {
    return "table";
  }
  if (slide.items?.some((it) => Boolean(it.value?.trim()))) {
    return "metrics";
  }
  if (slide.items && slide.items.length >= 3) {
    return "cards";
  }
  if (slide.items && slide.items.length === 2) {
    return "two_column";
  }
  if (index === 0 && !slide.body?.trim() && !slide.items?.length) {
    return "title";
  }
  return "bullets";
}

function renderContentHeader(
  requests: Record<string, unknown>[],
  opts: {
    slideId: string;
    index: number;
    total: number;
    suffix: string;
    slide: SlideDraftSpec;
    theme: SlideThemePalette;
  },
) {
  const { slideId, index, total, suffix, slide, theme } = opts;
  const hasSub = Boolean(slide.subtitle?.trim());

  // Subtle top bar accent on left edge of header
  addBox(requests, {
    slideId,
    objectId: `saw_deco_${index}_hb_${suffix}`,
    shapeType: "RECTANGLE",
    x: 48,
    y: 26,
    w: 28,
    h: 3,
    fill: theme.accent,
    noOutline: true,
  });

  if (slide.title.trim()) {
    addTextBox(requests, {
      slideId,
      objectId: `saw_title_${index}_${suffix}`,
      x: 48,
      y: 34,
      w: 624,
      h: hasSub ? 34 : 42,
      text: slide.title,
      fontFamily: theme.titleFont,
      fontSize: hasSub ? 22 : 24,
      color: theme.text,
      bold: true,
      lineSpacing: 115,
    });
  }

  if (hasSub && slide.subtitle) {
    addTextBox(requests, {
      slideId,
      objectId: `saw_sub_${index}_${suffix}`,
      x: 48,
      y: 68,
      w: 624,
      h: 22,
      text: slide.subtitle,
      fontFamily: theme.bodyFont,
      fontSize: 12,
      color: theme.muted,
      lineSpacing: 115,
    });
  }

  // Thin horizontal hairline below header
  addBox(requests, {
    slideId,
    objectId: `saw_deco_${index}_hl_${suffix}`,
    shapeType: "RECTANGLE",
    x: 48,
    y: hasSub ? 94 : 82,
    w: 624,
    h: 1,
    fill: theme.surfaceBorder,
    noOutline: true,
  });

  // Page number in bottom-right corner
  addTextBox(requests, {
    slideId,
    objectId: `saw_deco_${index}_pg_${suffix}`,
    x: 620,
    y: 376,
    w: 52,
    h: 18,
    text: `${String(index + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`,
    fontFamily: theme.bodyFont,
    fontSize: 9.5,
    color: theme.faint,
    alignment: "END",
  });

  return hasSub ? 106 : 94;
}

function splitItemsForTwoColumns(slide: SlideDraftSpec): SlideCardItem[] {
  if (slide.items && slide.items.length >= 2) {
    return slide.items;
  }
  const body = slide.body?.trim() ?? "";
  if (body) {
    const parts = body.split(/\n{2,}/).filter((p) => p.trim());
    if (parts.length >= 2) {
      return [
        { body: parts[0].trim() },
        { body: parts.slice(1).join("\n\n").trim() },
      ];
    }
    return [{ body }, { body: "" }];
  }
  return slide.items ?? [];
}

function renderCardGrid(
  requests: Record<string, unknown>[],
  opts: {
    slideId: string;
    index: number;
    suffix: string;
    topY: number;
    items: SlideCardItem[];
    theme: SlideThemePalette;
    isMetrics: boolean;
    footerNote?: string;
  },
) {
  const { slideId, index, suffix, topY, items, theme, isMetrics, footerNote } = opts;
  const visible = items.slice(0, 6);
  if (!visible.length) return;

  const hasFooter = Boolean(footerNote?.trim());
  const availH = (hasFooter ? 326 : 366) - topY;
  const useTwoByTwo = !isMetrics && visible.length === 4;
  const useThreeByTwo = visible.length >= 5;
  const cols = useThreeByTwo ? 3 : useTwoByTwo ? 2 : visible.length;
  const rows = useThreeByTwo || useTwoByTwo ? 2 : 1;
  const gapX = 16;
  const gapY = 14;
  const totalW = 624;
  const cardW = (totalW - gapX * (cols - 1)) / cols;
  const cardH = (availH - gapY * (rows - 1)) / rows;

  visible.forEach((item, idx) => {
    const r = rows === 2 ? Math.floor(idx / cols) : 0;
    const c = rows === 2 ? idx % cols : idx;
    const cx = 48 + c * (cardW + gapX);
    const cy = topY + r * (cardH + gapY);

    addBox(requests, {
      slideId,
      objectId: `saw_deco_${index}_c_${idx}_${suffix}`,
      shapeType: "ROUND_RECTANGLE",
      x: cx,
      y: cy,
      w: cardW,
      h: cardH,
      fill: theme.surface,
      border: theme.surfaceBorder,
      borderWidth: 0.75,
    });

    // Top accent strip on card
    addBox(requests, {
      slideId,
      objectId: `saw_deco_${index}_ca_${idx}_${suffix}`,
      shapeType: "RECTANGLE",
      x: cx + 14,
      y: cy + 10,
      w: 24,
      h: 3,
      fill: theme.accent,
      noOutline: true,
    });

    let innerY = cy + (rows === 2 ? 18 : 22);
    if (isMetrics && item.value?.trim()) {
      const valFont = cols >= 4 ? 22 : rows === 2 ? 22 : 30;
      const valH = rows === 2 ? 32 : 44;
      addTextBox(requests, {
        slideId,
        objectId: `saw_sub_${index}_v_${idx}_${suffix}`,
        x: cx + 14,
        y: innerY,
        w: cardW - 28,
        h: valH,
        text: item.value,
        fontFamily: theme.titleFont,
        fontSize: valFont,
        color: theme.accent,
        bold: true,
        lineSpacing: 110,
      });
      innerY += valH + 4;
    }

    if (item.heading?.trim()) {
      const headH = rows === 2 ? 22 : 28;
      addTextBox(requests, {
        slideId,
        objectId: `saw_sub_${index}_${idx}_${suffix}`,
        x: cx + 14,
        y: innerY,
        w: cardW - 28,
        h: headH,
        text: item.heading,
        fontFamily: theme.bodyFont,
        fontSize: isMetrics ? 12.5 : rows === 2 ? 13 : 14,
        color: theme.text,
        bold: true,
        lineSpacing: 120,
      });
      innerY += headH;
    }

    if (item.body?.trim()) {
      const remH = Math.max(20, cy + cardH - innerY - 10);
      const fontSize = cols >= 3 || rows === 2 ? 11.5 : 12.5;
      addTextBox(requests, {
        slideId,
        objectId: `saw_body_${index}_${idx}_${suffix}`,
        x: cx + 14,
        y: innerY + 2,
        w: cardW - 28,
        h: remH,
        text: item.body,
        fontFamily: theme.bodyFont,
        fontSize,
        color: isMetrics ? theme.muted : theme.text,
        lineSpacing: 132,
        spaceBelow: 4,
        richBullets: !isMetrics,
      });
    }
  });

  if (hasFooter && footerNote) {
    addTextBox(requests, {
      slideId,
      objectId: `saw_body_${index}_ft_${suffix}`,
      x: 48,
      y: 336,
      w: 624,
      h: 34,
      text: footerNote,
      fontFamily: theme.bodyFont,
      fontSize: 12,
      color: theme.muted,
      lineSpacing: 130,
      richBullets: true,
    });
  }
}

export function buildCreateDeckRequests(
  slides: readonly SlideDraftSpec[],
  starterSlideId: string | undefined,
  suffix: string,
  themeId?: GoogleSlidesThemeId,
): Record<string, unknown>[] {
  const theme = resolveSlideTheme(themeId);
  const requests: Record<string, unknown>[] = [];
  const total = slides.length;

  slides.forEach((slide, i) => {
    const slideId = `saw_s_${i}_${suffix}`;
    const layout = resolveSlideLayout(slide, i);
    const isSection = layout === "section";

    requests.push({
      createSlide: {
        objectId: slideId,
        insertionIndex: i,
        slideLayoutReference: { predefinedLayout: "BLANK" },
      },
    });

    requests.push({
      updatePageProperties: {
        objectId: slideId,
        pageProperties: {
          pageBackgroundFill: {
            solidFill: {
              color: { rgbColor: isSection ? theme.sectionBg : theme.bg },
            },
          },
        },
        fields: "pageBackgroundFill.solidFill.color",
      },
    });

    if (layout === "title") {
      // Left full-height accent band
      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_bar_${suffix}`,
        shapeType: "RECTANGLE",
        x: 0,
        y: 0,
        w: 16,
        h: SLIDE_H,
        fill: theme.accent,
        noOutline: true,
      });
      // Soft right architectural panel
      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_panel_${suffix}`,
        shapeType: "RECTANGLE",
        x: 48,
        y: 78,
        w: 624,
        h: 250,
        fill: theme.surface,
        border: theme.surfaceBorder,
        borderWidth: 0.75,
      });

      if (slide.title.trim()) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_title_${i}_${suffix}`,
          x: 80,
          y: 112,
          w: 560,
          h: 108,
          text: slide.title,
          fontFamily: theme.titleFont,
          fontSize: 34,
          color: theme.text,
          bold: true,
          lineSpacing: 120,
          contentAlignment: "BOTTOM",
        });
      }

      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_rule_${suffix}`,
        shapeType: "RECTANGLE",
        x: 80,
        y: 230,
        w: 68,
        h: 3.5,
        fill: theme.accent,
        noOutline: true,
      });

      const subtitleText = slide.subtitle?.trim() || slide.body?.trim() || "";
      if (subtitleText) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_sub_${i}_${suffix}`,
          x: 80,
          y: 246,
          w: 560,
          h: 64,
          text: subtitleText,
          fontFamily: theme.bodyFont,
          fontSize: 15,
          color: theme.muted,
          lineSpacing: 135,
        });
      }
      return;
    }

    if (layout === "section") {
      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_sbar_${suffix}`,
        shapeType: "RECTANGLE",
        x: 64,
        y: 126,
        w: 56,
        h: 4,
        fill: theme.accent,
        noOutline: true,
      });

      if (slide.subtitle?.trim()) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_sub_${i}_${suffix}`,
          x: 64,
          y: 140,
          w: 590,
          h: 26,
          text: slide.subtitle,
          fontFamily: theme.bodyFont,
          fontSize: 13,
          color: theme.sectionMuted,
          bold: true,
        });
      }

      if (slide.title.trim()) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_title_${i}_${suffix}`,
          x: 64,
          y: slide.subtitle?.trim() ? 170 : 146,
          w: 590,
          h: 94,
          text: slide.title,
          fontFamily: theme.titleFont,
          fontSize: 32,
          color: theme.sectionText,
          bold: true,
          lineSpacing: 120,
        });
      }

      if (slide.body?.trim()) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_body_${i}_${suffix}`,
          x: 64,
          y: 268,
          w: 590,
          h: 72,
          text: slide.body,
          fontFamily: theme.bodyFont,
          fontSize: 14.5,
          color: theme.sectionMuted,
          lineSpacing: 140,
          richBullets: true,
        });
      }
      return;
    }

    if (layout === "quote") {
      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_qbox_${suffix}`,
        shapeType: "ROUND_RECTANGLE",
        x: 64,
        y: 66,
        w: 592,
        h: 274,
        fill: theme.surface,
        border: theme.surfaceBorder,
        borderWidth: 0.75,
      });
      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_qbar_${suffix}`,
        shapeType: "RECTANGLE",
        x: 64,
        y: 66,
        w: 6,
        h: 274,
        fill: theme.accent,
        noOutline: true,
      });
      const hasQuoteKicker = Boolean(slide.body?.trim() && slide.title.trim() && slide.subtitle?.trim());
      if (hasQuoteKicker) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_title_${i}_${suffix}`,
          x: 100,
          y: 80,
          w: 520,
          h: 24,
          text: slide.title.trim(),
          fontFamily: theme.bodyFont,
          fontSize: 12,
          color: theme.muted,
          bold: true,
          alignment: "CENTER",
        });
      }
      const quoteText = slide.body?.trim() || slide.title.trim();
      if (quoteText) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_body_${i}_${suffix}`,
          x: 100,
          y: hasQuoteKicker ? 110 : 102,
          w: 520,
          h: hasQuoteKicker ? 152 : 162,
          text: quoteText,
          fontFamily: theme.titleFont,
          fontSize: quoteText.length > 140 ? 19 : 23,
          color: theme.text,
          italic: true,
          alignment: "CENTER",
          lineSpacing: 142,
          contentAlignment: "MIDDLE",
        });
      }
      const attribution = slide.body?.trim()
        ? slide.subtitle?.trim() || slide.title.trim()
        : slide.subtitle?.trim() || "";
      if (attribution) {
        addTextBox(requests, {
          slideId,
          objectId: `saw_sub_${i}_${suffix}`,
          x: 100,
          y: 276,
          w: 520,
          h: 34,
          text: `— ${attribution}`,
          fontFamily: theme.bodyFont,
          fontSize: 13.5,
          color: theme.accent,
          bold: true,
          alignment: "CENTER",
        });
      }
      addTextBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_pg_${suffix}`,
        x: 620,
        y: 376,
        w: 52,
        h: 18,
        text: `${String(i + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`,
        fontFamily: theme.bodyFont,
        fontSize: 9.5,
        color: theme.faint,
        alignment: "END",
      });
      return;
    }

    const topY = renderContentHeader(requests, {
      slideId,
      index: i,
      total,
      suffix,
      slide,
      theme,
    });

    if (layout === "title_only") {
      return;
    }

    if (layout === "two_column") {
      const cols = splitItemsForTwoColumns(slide);
      if (cols.length >= 2) {
        renderCardGrid(requests, {
          slideId,
          index: i,
          suffix,
          topY,
          items: cols,
          theme,
          isMetrics: false,
        });
        return;
      }
    }

    if ((layout === "cards" || layout === "metrics") && slide.items?.length) {
      renderCardGrid(requests, {
        slideId,
        index: i,
        suffix,
        topY,
        items: slide.items,
        theme,
        isMetrics: layout === "metrics",
        footerNote: slide.body,
      });
      return;
    }

    if (layout === "table" && slide.table && (slide.table.headers.length || slide.table.rows.length)) {
      const headers = slide.table.headers;
      const allRows: { cells: string[]; isHeader: boolean }[] = [];
      if (headers.length > 0) {
        allRows.push({ cells: headers, isHeader: true });
      }
      for (const r of slide.table.rows.slice(0, 10)) {
        allRows.push({ cells: r, isHeader: false });
      }
      const colCount = Math.max(1, ...allRows.map((r) => r.cells.length));
      const rowCount = Math.max(1, allRows.length);
      const tableId = `saw_tbl_${i}_${suffix}`;
      const tableH = Math.min(266, Math.max(96, rowCount * 34));

      requests.push({
        createTable: {
          objectId: tableId,
          elementProperties: elemProps(slideId, 48, topY + 4, 624, tableH),
          rows: rowCount,
          columns: colCount,
        },
      });

      requests.push({
        updateTableBorderProperties: {
          objectId: tableId,
          tableRange: {
            location: { rowIndex: 0, columnIndex: 0 },
            rowSpan: rowCount,
            columnSpan: colCount,
          },
          borderPosition: "ALL",
          tableBorderProperties: {
            tableBorderFill: { solidFill: { color: { rgbColor: theme.surfaceBorder } } },
            weight: { magnitude: 0.75, unit: "PT" },
            dashStyle: "SOLID",
          },
          fields: "tableBorderFill.solidFill.color,weight,dashStyle",
        },
      });

      allRows.forEach((row, rIdx) => {
        const fill = row.isHeader ? theme.accent : rIdx % 2 === 1 ? theme.bg : theme.surface;
        requests.push({
          updateTableCellProperties: {
            objectId: tableId,
            tableRange: {
              location: { rowIndex: rIdx, columnIndex: 0 },
              rowSpan: 1,
              columnSpan: colCount,
            },
            tableCellProperties: {
              tableCellBackgroundFill: { solidFill: { color: { rgbColor: fill } } },
              contentAlignment: "MIDDLE",
            },
            fields: "tableCellBackgroundFill.solidFill.color,contentAlignment",
          },
        });

        for (let cIdx = 0; cIdx < colCount; cIdx++) {
          const text = (row.cells[cIdx] ?? "").trim();
          if (!text) continue;
          requests.push({
            insertText: {
              objectId: tableId,
              cellLocation: { rowIndex: rIdx, columnIndex: cIdx },
              insertionIndex: 0,
              text,
            },
          });
          requests.push({
            updateTextStyle: {
              objectId: tableId,
              cellLocation: { rowIndex: rIdx, columnIndex: cIdx },
              textRange: { type: "ALL" },
              style: {
                fontFamily: theme.bodyFont,
                fontSize: { magnitude: row.isHeader ? 12 : 11.5, unit: "PT" },
                bold: row.isHeader,
                foregroundColor: {
                  opaqueColor: { rgbColor: row.isHeader ? theme.accentText : theme.text },
                },
              },
              fields: "fontFamily,fontSize,bold,foregroundColor",
            },
          });
        }
      });
      return;
    }

    // Default / bullets / title_and_body (or fallback if items/table missing)
    const bodyText =
      slide.body?.trim() ||
      (slide.items?.length
        ? slide.items
            .map((it) => {
              const lead = [it.value, it.heading].filter(Boolean).join(" · ");
              return lead && it.body ? `- **${lead}**：${it.body}` : `- ${lead || it.body || ""}`;
            })
            .join("\n")
        : "");

    if (bodyText) {
      addBox(requests, {
        slideId,
        objectId: `saw_deco_${i}_card_${suffix}`,
        shapeType: "ROUND_RECTANGLE",
        x: 48,
        y: topY,
        w: 624,
        h: 368 - topY,
        fill: theme.surface,
        border: theme.surfaceBorder,
        borderWidth: 0.75,
      });

      addTextBox(requests, {
        slideId,
        objectId: `saw_body_${i}_${suffix}`,
        x: 68,
        y: topY + 14,
        w: 584,
        h: 368 - topY - 28,
        text: bodyText,
        fontFamily: theme.bodyFont,
        fontSize: adaptiveBodySize(bodyText),
        color: theme.text,
        lineSpacing: 138,
        spaceBelow: 8,
        richBullets: true,
      });
    }
  });

  if (starterSlideId) {
    requests.push({
      deleteObject: { objectId: starterSlideId },
    });
  }
  return requests;
}

function isBlankStarterPresentation(deck: ParsedPresentation): boolean {
  if (deck.slides.length > 1) return false;
  return deck.slides.every((s) => s.elements.every((el) => !el.text.trim()));
}

interface CreatePresentationResult {
  presentationId: string;
  editUrl: string;
  title: string;
  slides: number;
  revisionId: string;
  reusedPresentation: boolean;
}

async function writeSpeakerNotes(params: {
  presentationId: string;
  editUrl: string;
  slides: readonly SlideDraftSpec[];
  suffix: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const slideNotes = params.slides
    .map((s, idx) => ({
      slideObjectId: `saw_s_${idx}_${params.suffix}`,
      notes: s.notes?.trim() ?? "",
    }))
    .filter((entry) => entry.notes.length > 0);
  if (!slideNotes.length) return undefined;

  const url = `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(params.presentationId)}?fields=slides(objectId,slideProperties/notesPage/notesProperties/speakerNotesObjectId)`;
  const res = await googleApiFetch(
    url,
    { method: "GET", signal: params.signal },
    { editUrl: params.editUrl, presentationId: params.presentationId },
  );
  const raw = (await res.json()) as RawPresentation;
  const notesMap = new Map<string, string>();
  for (const s of raw.slides ?? []) {
    const sid = s.objectId;
    const notesObjId = s.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId;
    if (sid && notesObjId) {
      notesMap.set(sid, notesObjId);
    }
  }

  const requests: Record<string, unknown>[] = [];
  for (const entry of slideNotes) {
    const notesObjId = notesMap.get(entry.slideObjectId);
    if (!notesObjId) continue;
    requests.push({
      insertText: {
        objectId: notesObjId,
        insertionIndex: 0,
        text: entry.notes,
      },
    });
  }
  if (!requests.length) return undefined;

  const notesRes = await googleApiFetch(
    `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(params.presentationId)}:batchUpdate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requests }),
      signal: params.signal,
    },
    { editUrl: params.editUrl, presentationId: params.presentationId },
  );
  const notesData = (await notesRes.json()) as {
    writeControl?: { requiredRevisionId?: string };
  };
  return notesData.writeControl?.requiredRevisionId;
}

/**
 * Create a new Google Slides presentation and populate its styled slides.
 *
 * Persists the created `presentationId` immediately after `presentations.create`
 * succeeds so a failed/interrupted slide-population step retains the ID and a
 * retry reuses the same cloud deck instead of spawning duplicates.
 */
export async function createPresentationWithSlides(params: {
  projectPath: string;
  title: string;
  theme?: GoogleSlidesThemeId;
  slides: readonly SlideDraftSpec[];
  requestKey: string;
  existingPresentationId?: string;
  db?: ProjectDbLike;
  signal?: AbortSignal;
}): Promise<CreatePresentationResult> {
  const account = assertEnabledAndAuthorized();
  if (!params.slides.length) {
    throw new Error("At least one slide is required to create a presentation.");
  }
  const db = params.db ?? (await getDb(params.projectPath));

  let presentationId = params.existingPresentationId?.trim() || "";
  let editUrl = presentationId ? googleSlidesEditUrl(presentationId) : "";
  let starterSlideId: string | undefined;
  let reusedPresentation = false;

  if (!presentationId) {
    const prev = await getCreationRecord(db, params.requestKey);
    if (prev && !prev.populated && prev.accountId === account.accountId) {
      presentationId = prev.presentationId;
      editUrl = prev.editUrl;
    }
  }

  if (presentationId) {
    try {
      const existing = await getPresentation(presentationId, params.signal);
      if (isBlankStarterPresentation(existing)) {
        starterSlideId = existing.slides[0]?.objectId;
        editUrl = existing.editUrl;
        reusedPresentation = true;
      } else {
        await markCreationPopulated(db, params.requestKey);
        return {
          presentationId: existing.presentationId,
          editUrl: existing.editUrl,
          title: existing.title,
          slides: existing.slides.length,
          revisionId: existing.revisionId,
          reusedPresentation: true,
        };
      }
    } catch (err) {
      if (isGoogleSlidesError(err, "remote_not_found") && !params.existingPresentationId) {
        presentationId = "";
      } else {
        throw err;
      }
    }
  }

  if (!presentationId) {
    const createRes = await googleApiFetch(`${GOOGLE_SLIDES_API_BASE}/presentations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: params.title }),
      signal: params.signal,
    });
    const created = (await createRes.json()) as RawPresentation;
    if (!created.presentationId) {
      throw new GoogleSlidesError("api_error", "Google Slides did not return a presentation ID.");
    }
    presentationId = created.presentationId;
    editUrl = googleSlidesEditUrl(presentationId);
    starterSlideId = created.slides?.[0]?.objectId;

    const now = Date.now();
    await upsertCreationRecord(db, {
      requestKey: params.requestKey,
      presentationId,
      editUrl,
      accountId: account.accountId,
      title: params.title,
      populated: false,
      createdAt: now,
      updatedAt: now,
    });

    if (!starterSlideId) {
      const fetched = await getPresentation(presentationId, params.signal);
      starterSlideId = fetched.slides[0]?.objectId;
    }
  }

  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const requests = buildCreateDeckRequests(params.slides, starterSlideId, suffix, params.theme);

  try {
    const batchRes = await googleApiFetch(
      `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(presentationId)}:batchUpdate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requests }),
        signal: params.signal,
      },
      { editUrl, presentationId },
    );
    const batchData = (await batchRes.json()) as {
      presentationId?: string;
      writeControl?: { requiredRevisionId?: string };
    };
    const finalPresentationId = batchData.presentationId || presentationId;
    await markCreationPopulated(db, params.requestKey);
    let notesRevisionId: string | undefined;
    try {
      notesRevisionId = await writeSpeakerNotes({
        presentationId: finalPresentationId,
        editUrl,
        slides: params.slides,
        suffix,
        signal: params.signal,
      });
    } catch {
      // Slide population succeeded and is marked populated; keep deck usable even if optional speaker notes fail.
    }
    return {
      presentationId: finalPresentationId,
      editUrl,
      title: params.title,
      slides: params.slides.length,
      revisionId: notesRevisionId || batchData.writeControl?.requiredRevisionId || "",
      reusedPresentation,
    };
  } catch (err) {
    if (err instanceof GoogleSlidesError) {
      throw new GoogleSlidesError(
        err.code,
        `${err.message} (Created presentation ID: ${presentationId})`,
        {
          status: err.status,
          editUrl,
          presentationId,
          cause: err,
        },
      );
    }
    throw new GoogleSlidesError(
      "api_error",
      `Failed to populate slides after creating presentation ${presentationId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { editUrl, presentationId, cause: err },
    );
  }
}

interface UpdateSlideElementsResult {
  presentationId: string;
  editUrl: string;
  revisionId: string;
  updatedCount: number;
}

/**
 * Apply targeted text updates to a Google Slides presentation using
 * `writeControl.requiredRevisionId` so concurrent browser edits are detected.
 */
export async function updateSlideElements(params: {
  presentationId: string;
  requiredRevisionId: string;
  updates: readonly SlideElementUpdate[];
  signal?: AbortSignal;
}): Promise<UpdateSlideElementsResult> {
  assertEnabledAndAuthorized();
  if (!params.updates.length) {
    throw new Error("At least one slide element update is required.");
  }

  const editUrl = googleSlidesEditUrl(params.presentationId);
  const requests: Record<string, unknown>[] = [];
  for (const u of params.updates) {
    if (u.originalText.length > 0) {
      requests.push({
        deleteText: {
          objectId: u.elementId,
          textRange: { type: "ALL" },
        },
      });
    }
    if (u.newText.length > 0) {
      requests.push({
        insertText: {
          objectId: u.elementId,
          insertionIndex: 0,
          text: u.newText,
        },
      });
    }
  }

  const res = await googleApiFetch(
    `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(params.presentationId)}:batchUpdate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests,
        writeControl: { requiredRevisionId: params.requiredRevisionId },
      }),
      signal: params.signal,
    },
    { editUrl, presentationId: params.presentationId },
  );
  const data = (await res.json()) as {
    presentationId?: string;
    writeControl?: { requiredRevisionId?: string };
  };
  return {
    presentationId: data.presentationId || params.presentationId,
    editUrl,
    revisionId: data.writeControl?.requiredRevisionId ?? "",
    updatedCount: params.updates.length,
  };
}
