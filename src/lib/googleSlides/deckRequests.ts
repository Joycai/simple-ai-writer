import { type SlideDraftSpec, type GoogleSlidesThemeId, resolveSlideTheme } from "./themes";
import {
  resolveSlideLayout, addBox, SLIDE_H, addTextBox, renderContentHeader, splitItemsForTwoColumns,
  renderCardGrid, elemProps, adaptiveBodySize,
} from "./slideLayout";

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
