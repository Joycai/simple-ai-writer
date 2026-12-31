import type { RgbColor, SlideDraftSpec, GoogleSlidesLayout, SlideThemePalette, SlideCardItem } from "./themes";
import { parseRichText } from "./slideRichText";

export const SLIDE_H = 405;

// ─── Slides API v1 Batch Request Helpers ─────────────────────────────────────

export function elemProps(slideId: string, x: number, y: number, w: number, h: number) {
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

export function addBox(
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

export function addTextBox(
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

export function adaptiveBodySize(text: string): number {
  const len = text.trim().length;
  const lineCount = text.split("\n").length;
  if (len > 440 || lineCount > 11) return 12;
  if (len > 240 || lineCount > 7) return 13.5;
  return 15;
}

export function resolveSlideLayout(slide: SlideDraftSpec, index: number): GoogleSlidesLayout {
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

export function renderContentHeader(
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

export function splitItemsForTwoColumns(slide: SlideDraftSpec): SlideCardItem[] {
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

export function renderCardGrid(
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
