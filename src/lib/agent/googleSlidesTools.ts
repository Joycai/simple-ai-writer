/**
 * Agent tools for reading, creating, and modifying Google Slides presentations.
 *
 * Every mutation blocks on an approval card (`requestApproval`), discloses that
 * outline/text is sent to Google, preserves created presentation IDs across
 * interrupted population runs, and detects browser-side revision conflicts so
 * the author always confirms against the live deck state.
 */

import i18n from "../../i18n";
import {
  getCreationRecord,
  getPresentation,
  getSlideBinding,
  googleSlidesEditUrl,
  isGoogleSlidesAuthorized,
  isGoogleSlidesEnabled,
  isGoogleSlidesError,
  isGoogleSlidesLayout,
  isGoogleSlidesThemeId,
  listSlideBindings,
  sha256Hex,
  type GoogleSlidesThemeId,
  type ParsedPresentation,
  type SlideCardItem,
  type SlideDraftSpec,
  type SlideTableSpec,
} from "../googleSlides";
import { projectRelative, resolveWorkspacePath } from "../paths";
import { getDb } from "../project";
import type {
  GoogleSlidesCreateProposal,
  GoogleSlidesEditProposal,
  ToolContext,
} from "./registry";
import type { ToolResult } from "./tools";

const READ_CHAR_BUDGET = 4000;
const SINGLE_SLIDE_CHAR_CAP = 4000;
const MAX_CONFLICT_RETRIES = 3;

function requireGoogleSlidesReady(projectPath?: string): string | null {
  if (!isGoogleSlidesEnabled()) {
    return "Error: Google Slides lab integration is disabled. Ask the author to enable it in Settings -> Lab.";
  }
  if (!isGoogleSlidesAuthorized()) {
    return "Error: No Google account is connected. Ask the author to connect their Google account in Settings -> Lab.";
  }
  if (!projectPath) {
    return "Error: open a project before using Google Slides tools.";
  }
  return null;
}

function formatSlideSummary(slide: ParsedPresentation["slides"][number]): string {
  const lines: string[] = [`Slide ${slide.slideNumber} (objectId: ${slide.objectId}):`];
  if (!slide.elements.length) {
    lines.push("  _(no text elements on this slide)_");
  } else {
    for (const el of slide.elements) {
      const label = el.placeholderType ? `${el.kind}/${el.placeholderType}` : el.kind;
      const preview = el.text ? JSON.stringify(el.text) : '""';
      lines.push(`  - [${label}] element_id="${el.objectId}" text=${preview}`);
    }
  }
  if (slide.speakerNotes.trim()) {
    lines.push(`  Notes: ${JSON.stringify(slide.speakerNotes.trim())}`);
  }
  const block = lines.join("\n");
  return block.length > SINGLE_SLIDE_CHAR_CAP
    ? `${block.slice(0, SINGLE_SLIDE_CHAR_CAP)}\n  [... slide ${slide.slideNumber} truncated at ${SINGLE_SLIDE_CHAR_CAP} chars ...]`
    : block;
}

function formatPagedPresentation(deck: ParsedPresentation, startSlide = 1): string {
  const total = deck.slides.length;
  const start = Math.max(1, Math.min(Math.floor(startSlide) || 1, Math.max(1, total)));
  const header = [
    `Presentation: ${deck.title}`,
    `presentation_id: ${deck.presentationId}`,
    `revision_id: ${deck.revisionId}`,
    `edit_url: ${deck.editUrl}`,
    `total_slides: ${total}`,
    "",
  ].join("\n");

  if (total === 0) {
    return `${header}_(presentation has no slides)_`;
  }

  const chunks: string[] = [];
  let used = header.length;
  let lastShown = start - 1;
  for (let i = start - 1; i < total; i++) {
    const formatted = formatSlideSummary(deck.slides[i]);
    if (chunks.length > 0 && used + formatted.length + 2 > READ_CHAR_BUDGET) {
      break;
    }
    chunks.push(formatted);
    used += formatted.length + 2;
    lastShown = i + 1;
  }

  const parts = [header + chunks.join("\n\n")];
  if (lastShown < total) {
    parts.push(
      `[... slides ${start}-${lastShown} of ${total} shown; call google_slides_read again with start_slide=${lastShown + 1} to continue ...]`,
    );
  }
  return parts.join("\n\n");
}

export async function googleSlidesReadTool(
  toolCallId: string,
  args: { path?: string; presentation_id?: string; start_slide?: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  const readyErr = requireGoogleSlidesReady(ctx.projectPath);
  if (readyErr) return { toolCallId, content: readyErr };

  const db = await getDb(ctx.projectPath);
  const rawPath = args.path?.trim();
  const rawId = args.presentation_id?.trim();

  if (!rawPath && !rawId) {
    const bindings = await listSlideBindings(db);
    if (!bindings.length) {
      return {
        toolCallId,
        content:
          "No project .pptx files are bound to Google Slides yet. To bind an existing .pptx, ask the author to right-click it in the file tree and select 'Open in Google Slides', or create a new cloud deck with google_slides_create.",
      };
    }
    const lines = bindings.map(
      (b) =>
        `- ${b.relativePath} -> presentation_id="${b.driveFileId}" title="${b.remoteTitle}" account="${b.accountEmail}" edit_url=${b.editUrl}`,
    );
    return {
      toolCallId,
      content: `Bound Google Slides decks in this project (${bindings.length}):\n${lines.join("\n")}`,
    };
  }

  let presentationId = rawId || "";
  if (rawPath) {
    const abs = resolveWorkspacePath(ctx.projectPath, rawPath);
    const rel = abs ? projectRelative(ctx.projectPath, abs) : null;
    if (!rel) {
      return {
        toolCallId,
        content: "Error: Path is outside the project (or points into .ai-writer).",
      };
    }
    const binding = await getSlideBinding(db, rel);
    if (!binding) {
      return {
        toolCallId,
        content: `Error: "${rel}" is not bound to a Google Slides presentation yet. Ask the author to open it via 'Open in Google Slides' in the file tree first, or pass presentation_id if editing a cloud-created deck.`,
      };
    }
    presentationId = binding.driveFileId;
  }

  const deck = await getPresentation(presentationId, ctx.signal);
  return {
    toolCallId,
    content: formatPagedPresentation(deck, args.start_slide),
  };
}

interface RawSlideDraftArg {
  title?: string;
  subtitle?: string;
  body?: string;
  layout?: string;
  items?: { heading?: string; value?: string; body?: string }[];
  table?: { headers?: unknown[]; rows?: unknown[][] };
  notes?: string;
}

function normalizeItems(raw: RawSlideDraftArg["items"]): SlideCardItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: SlideCardItem[] = [];
  for (const it of raw.slice(0, 6)) {
    if (!it || typeof it !== "object") continue;
    const heading = it.heading !== undefined ? String(it.heading).trim() : "";
    const value = it.value !== undefined ? String(it.value).trim() : "";
    const body = it.body !== undefined ? String(it.body).trim() : "";
    if (!heading && !value && !body) continue;
    items.push({
      ...(heading ? { heading } : {}),
      ...(value ? { value } : {}),
      ...(body ? { body } : {}),
    });
  }
  return items.length ? items : undefined;
}

function normalizeTable(raw: RawSlideDraftArg["table"]): SlideTableSpec | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const headers = Array.isArray(raw.headers)
    ? raw.headers.slice(0, 8).map((h) => String(h ?? "").trim())
    : [];
  const rows = Array.isArray(raw.rows)
    ? raw.rows
        .slice(0, 10)
        .filter((r) => Array.isArray(r))
        .map((r) => r.slice(0, 8).map((c) => String(c ?? "").trim()))
        .filter((r) => r.some(Boolean))
    : [];
  if (!headers.some(Boolean) && !rows.length) return undefined;
  return { headers, rows };
}

export async function googleSlidesCreateTool(
  toolCallId: string,
  args: {
    title?: string;
    theme?: string;
    slides?: RawSlideDraftArg[];
    sources?: string[];
    retry_presentation_id?: string;
    reason?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!ctx.requestApproval) {
    return {
      toolCallId,
      content: "Error: this surface cannot review a Google Slides creation approval card.",
    };
  }
  const readyErr = requireGoogleSlidesReady(ctx.projectPath);
  if (readyErr) return { toolCallId, content: readyErr };

  const title = args.title?.trim();
  if (!title) {
    return { toolCallId, content: "Error: 'title' is required." };
  }
  if (!Array.isArray(args.slides) || args.slides.length === 0) {
    return { toolCallId, content: "Error: 'slides' must contain at least 1 slide." };
  }
  if (args.slides.length > 50) {
    return { toolCallId, content: "Error: 'slides' cannot exceed 50 slides in one request." };
  }

  const theme: GoogleSlidesThemeId = isGoogleSlidesThemeId(args.theme) ? args.theme : "editorial";

  const normalizedSlides: SlideDraftSpec[] = args.slides.map((s) => {
    const layout = isGoogleSlidesLayout(s.layout) ? s.layout : undefined;
    const subtitle = s.subtitle !== undefined ? String(s.subtitle).trim() : "";
    const body = s.body !== undefined ? String(s.body).trim() : "";
    const items = normalizeItems(s.items);
    const table = normalizeTable(s.table);
    const notes = s.notes !== undefined ? String(s.notes).trim() : "";
    return {
      title: String(s.title ?? "").trim(),
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      ...(layout ? { layout } : {}),
      ...(items ? { items } : {}),
      ...(table ? { table } : {}),
      ...(notes ? { notes } : {}),
    };
  });

  if (normalizedSlides.every((s) => !s.title && !s.body && !s.items?.length && !s.table)) {
    return { toolCallId, content: "Error: at least one slide must have content." };
  }

  const normalizedSources: string[] = [];
  for (const src of args.sources ?? []) {
    const trimmed = String(src ?? "").trim();
    if (!trimmed) continue;
    const abs = resolveWorkspacePath(ctx.projectPath, trimmed);
    const rel = abs ? projectRelative(ctx.projectPath, abs) : null;
    if (!rel) {
      return {
        toolCallId,
        content: `Error: source path "${trimmed}" is outside the project.`,
      };
    }
    normalizedSources.push(rel);
  }

  const payloadKey = JSON.stringify({
    title,
    theme,
    slides: normalizedSlides,
    sources: normalizedSources,
  });
  const digest = await sha256Hex(new TextEncoder().encode(payloadKey));
  const requestKey = `gs-${digest.slice(0, 24)}`;

  const db = await getDb(ctx.projectPath);
  let reusePresentationId = args.retry_presentation_id?.trim() || undefined;
  let reuseEditUrl = reusePresentationId ? googleSlidesEditUrl(reusePresentationId) : undefined;
  if (!reusePresentationId) {
    const prior = await getCreationRecord(db, requestKey);
    if (prior && !prior.populated) {
      reusePresentationId = prior.presentationId;
      reuseEditUrl = prior.editUrl;
    }
  }

  const proposal: GoogleSlidesCreateProposal = {
    kind: "googleSlidesCreate",
    id: `gs-create-${crypto.randomUUID()}`,
    path: normalizedSources[0]
      ? `${ctx.projectPath}/${normalizedSources[0]}`
      : ctx.projectPath,
    title,
    theme,
    ...(normalizedSources.length ? { sources: normalizedSources } : {}),
    slides: normalizedSlides,
    requestKey,
    ...(reusePresentationId ? { reusePresentationId, reuseEditUrl } : {}),
    reason: args.reason,
  };

  const decision = await ctx.requestApproval(proposal, ctx.onProgress);
  if (!decision.approved) {
    if (decision.reason?.startsWith("apply failed:")) {
      const saved = await getCreationRecord(db, requestKey).catch(() => null);
      if (saved) {
        return {
          toolCallId,
          content:
            `Error: ${decision.reason}. Presentation ID "${saved.presentationId}" (${saved.editUrl}) was preserved so retrying google_slides_create with the same outline or retry_presentation_id="${saved.presentationId}" will reuse it without creating a duplicate.`,
        };
      }
      return { toolCallId, content: `Error: ${decision.reason}` };
    }
    return {
      toolCallId,
      content: `The author REJECTED creating this Google Slides presentation${
        decision.reason ? ` — reason: ${decision.reason}` : "."
      } Nothing was created in Google Drive.`,
    };
  }

  return {
    toolCallId,
    content: decision.backupPath ?? `Created Google Slides presentation "${title}".`,
  };
}

function resolveEditsAgainstDeck(
  deck: ParsedPresentation,
  requested: { slide_number?: number; element_id?: string; new_text?: string }[],
):
  | {
      ok: true;
      edits: GoogleSlidesEditProposal["edits"];
    }
  | { ok: false; error: string } {
  const edits: GoogleSlidesEditProposal["edits"] = [];
  const seenElements = new Set<string>();
  for (const item of requested) {
    const slideNum = Number(item.slide_number);
    const elementId = String(item.element_id ?? "").trim();
    if (!Number.isInteger(slideNum) || slideNum < 1 || slideNum > deck.slides.length) {
      return {
        ok: false,
        error: `Error: slide_number ${item.slide_number} is out of range (1..${deck.slides.length}). Call google_slides_read to inspect slides.`,
      };
    }
    if (!elementId) {
      return { ok: false, error: "Error: each edit requires an 'element_id' from google_slides_read." };
    }
    if (seenElements.has(elementId)) {
      return {
        ok: false,
        error: `Error: duplicate edit target for element_id "${elementId}" on slide ${slideNum}. Combine updates to the same element into a single edit.`,
      };
    }
    seenElements.add(elementId);
    const slide = deck.slides[slideNum - 1];
    const element = slide.elements.find((e) => e.objectId === elementId);
    if (!element) {
      const available = slide.elements
        .map((e) => `${e.objectId} (${e.kind}: ${JSON.stringify(e.text)})`)
        .join(", ");
      return {
        ok: false,
        error: `Error: element_id "${elementId}" was not found on slide ${slideNum}. Available elements: ${available || "none"}.`,
      };
    }
    if (element.kind === "table") {
      return {
        ok: false,
        error: `Error: element "${elementId}" on slide ${slideNum} is a table. Only shape/text placeholders can be updated directly via google_slides_edit.`,
      };
    }
    edits.push({
      slideNumber: slideNum,
      elementId: element.objectId,
      elementKind: element.kind,
      originalText: element.text,
      newText: String(item.new_text ?? ""),
    });
  }
  return { ok: true, edits };
}

export async function googleSlidesEditTool(
  toolCallId: string,
  args: {
    path?: string;
    presentation_id?: string;
    edits?: { slide_number?: number; element_id?: string; new_text?: string }[];
    reason?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!ctx.requestApproval) {
    return {
      toolCallId,
      content: "Error: this surface cannot review a Google Slides edit approval card.",
    };
  }
  const readyErr = requireGoogleSlidesReady(ctx.projectPath);
  if (readyErr) return { toolCallId, content: readyErr };

  if (!Array.isArray(args.edits) || args.edits.length === 0) {
    return { toolCallId, content: "Error: 'edits' must contain at least one update." };
  }

  const db = await getDb(ctx.projectPath);
  let presentationId = args.presentation_id?.trim() || "";
  let boundRelativePath: string | undefined;

  if (args.path?.trim()) {
    const abs = resolveWorkspacePath(ctx.projectPath, args.path.trim());
    const rel = abs ? projectRelative(ctx.projectPath, abs) : null;
    if (!rel) {
      return { toolCallId, content: "Error: Path is outside the project." };
    }
    const binding = await getSlideBinding(db, rel);
    if (!binding) {
      return {
        toolCallId,
        content: `Error: "${rel}" is not bound to a Google Slides presentation yet.`,
      };
    }
    presentationId = binding.driveFileId;
    boundRelativePath = binding.relativePath;
  }

  if (!presentationId) {
    return {
      toolCallId,
      content: "Error: provide either 'path' (for a bound .pptx) or 'presentation_id'.",
    };
  }

  let deck = await getPresentation(presentationId, ctx.signal);
  let resolved = resolveEditsAgainstDeck(deck, args.edits);
  if (!resolved.ok) {
    return { toolCallId, content: resolved.error };
  }

  let conflictNotice: string | undefined;
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const proposal: GoogleSlidesEditProposal = {
      kind: "googleSlidesEdit",
      id: `gs-edit-${crypto.randomUUID()}`,
      path: boundRelativePath ? `${ctx.projectPath}/${boundRelativePath}` : deck.editUrl,
      presentationId: deck.presentationId,
      presentationTitle: deck.title,
      editUrl: deck.editUrl,
      ...(boundRelativePath ? { boundRelativePath } : {}),
      revisionId: deck.revisionId,
      edits: resolved.edits,
      ...(conflictNotice ? { conflictNotice } : {}),
      reason: args.reason,
    };

    const decision = await ctx.requestApproval(proposal, ctx.onProgress);
    if (decision.approved) {
      return {
        toolCallId,
        content:
          decision.backupPath
          ?? `Updated Google Slides "${deck.title}" (${deck.editUrl}).`,
      };
    }

    if (
      decision.reason?.startsWith("apply failed:")
      && decision.reason.includes("GOOGLE_SLIDES_REVISION_CONFLICT")
    ) {
      if (attempt >= MAX_CONFLICT_RETRIES) {
        return {
          toolCallId,
          content:
            "Error: the presentation continued changing in Google Slides across multiple re-confirmation attempts. Ask the author when they have finished editing in the browser, then read and propose again.",
        };
      }
      try {
        deck = await getPresentation(presentationId, ctx.signal);
      } catch (err) {
        if (isGoogleSlidesError(err)) {
          return { toolCallId, content: `Error: ${err.message}` };
        }
        throw err;
      }
      resolved = resolveEditsAgainstDeck(deck, args.edits);
      if (!resolved.ok) {
        return {
          toolCallId,
          content: `The presentation changed in Google Slides before approval could apply, and a target element is no longer available:\n${resolved.error}`,
        };
      }
      conflictNotice = i18n.t("ai.approval.googleSlidesConflictNotice", {
        revision: deck.revisionId,
      });
      continue;
    }

    if (decision.reason?.startsWith("apply failed:")) {
      return { toolCallId, content: `Error: ${decision.reason}` };
    }

    return {
      toolCallId,
      content: `The author REJECTED updating Google Slides "${deck.title}"${
        decision.reason ? ` — reason: ${decision.reason}` : "."
      } No changes were made in Google Slides.`,
    };
  }

  return { toolCallId, content: "Error: exhausted revision conflict retries." };
}
