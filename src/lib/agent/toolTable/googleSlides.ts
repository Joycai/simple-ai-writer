/**
 * Google Slides agent tools: read, create, and revision-checked targeted edit.
 */

import { parseArgs } from "./shared";
import type { RegisteredTool, ToolId } from "../toolTypes";

export const GOOGLE_SLIDES_TOOLS = {
  google_slides_read: {
    access: "read",
    definition: {
      type: "function",
      function: {
        name: "google_slides_read",
        description:
          "Read bound or cloud Google Slides presentations from Google Drive/Slides. Call with no arguments to list project .pptx files bound to Google Slides, or pass `path` or `presentation_id` to read slides, element IDs, text, notes, and `revision_id` (required before google_slides_edit). Requests go to Google using the connected account.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Project path to a bound .pptx file" },
            presentation_id: { type: "string", description: "Google Slides presentation ID" },
            start_slide: { type: "integer", description: "1-based slide index for paging" },
          },
          required: [],
        },
      },
    },
    execute: async (call, ctx) =>
      (await import("../googleSlidesTools")).googleSlidesReadTool(call.id, parseArgs(call.arguments), ctx),
  },

  google_slides_create: {
    access: "write-approval",
    definition: {
      type: "function",
      function: {
        name: "google_slides_create",
        description:
          "Create a styled Google Slides presentation in the author's Google Drive after approval. Sends title and slide content to Google. Renders theme colors, fonts, native bullets (`- ` / `1. `), **bold**, cards, metrics, and tables. Pass `retry_presentation_id` to reuse an unpopulated deck.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Presentation title" },
            theme: {
              type: "string",
              enum: ["editorial", "slate", "midnight", "forest", "warm_dark"],
              description: "Visual theme (default editorial)",
            },
            sources: {
              type: "array",
              items: { type: "string" },
              description: "Project source file paths",
            },
            slides: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  subtitle: { type: "string" },
                  body: { type: "string", description: "Supports - / 1. lists and **bold**" },
                  layout: {
                    type: "string",
                    enum: ["title", "section", "bullets", "title_and_body", "two_column", "cards", "metrics", "table", "quote", "title_only"],
                  },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        heading: { type: "string" },
                        value: { type: "string" },
                        body: { type: "string" },
                      },
                    },
                    description: "For two_column, cards, or metrics",
                  },
                  table: {
                    type: "object",
                    properties: {
                      headers: { type: "array", items: { type: "string" } },
                      rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                    },
                  },
                  notes: { type: "string", description: "Speaker notes" },
                },
                required: ["title"],
              },
              description: "Ordered slides (1-50)",
            },
            retry_presentation_id: { type: "string", description: "Reuse an unpopulated deck ID" },
            reason: { type: "string", description: "One-line justification" },
          },
          required: ["title", "slides", "reason"],
        },
      },
    },
    execute: async (call, ctx) =>
      (await import("../googleSlidesTools")).googleSlidesCreateTool(call.id, parseArgs(call.arguments), ctx),
  },

  google_slides_edit: {
    access: "write-approval",
    definition: {
      type: "function",
      function: {
        name: "google_slides_edit",
        description:
          "Partially update text elements in an existing Google Slides presentation after approval. Sends edits to Google and locks on the read revision so concurrent browser edits trigger re-confirmation. Call google_slides_read first to get `slide_number` and `element_id`.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Project path of a bound .pptx file" },
            presentation_id: { type: "string", description: "Google Slides presentation ID" },
            edits: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  slide_number: { type: "integer" },
                  element_id: { type: "string" },
                  new_text: { type: "string" },
                },
                required: ["slide_number", "element_id", "new_text"],
              },
              description: "Targeted text replacements by slide_number and element_id",
            },
            reason: { type: "string", description: "One-line justification for the approval card" },
          },
          required: ["edits", "reason"],
        },
      },
    },
    execute: async (call, ctx) =>
      (await import("../googleSlidesTools")).googleSlidesEditTool(call.id, parseArgs(call.arguments), ctx),
  },
} satisfies Partial<Record<ToolId, RegisteredTool>>;
