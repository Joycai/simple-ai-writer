/**
 * Pure mapper from ACP `session/update` notifications onto normalized
 * `ExternalTurnDelta` events.
 */

import type { ExternalTurnDelta } from "../../types";
import { extractAcpControls } from "./configOptions";
import type { AcpContentBlock, AcpSessionUpdatePayload, AcpToolCallContent } from "./protocol";

function extractTextFromContent(content: AcpSessionUpdatePayload["content"]): string {
  if (!content) return "";
  if (Array.isArray(content)) {
    return (content as AcpToolCallContent[])
      .map((item) => {
        if (typeof item.text === "string") return item.text;
        if (item.content && typeof item.content.text === "string") return item.content.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const block = content as AcpContentBlock;
  return block.type === "text" && typeof block.text === "string" ? block.text : "";
}

function formatArgsSummary(update: AcpSessionUpdatePayload): string {
  const parts: string[] = [];
  if (typeof update.kind === "string" && update.kind.trim()) {
    parts.push(update.kind.trim());
  }
  if (Array.isArray(update.locations) && update.locations.length > 0) {
    const paths = update.locations
      .map((loc) => (typeof loc?.path === "string" ? loc.path : ""))
      .filter(Boolean);
    if (paths.length > 0) parts.push(paths.join(", "));
  }
  return parts.join(" · ");
}

interface AcpExtractedImage {
  data: string;
  mimeType: string;
}

function normalizeImageMime(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return "image/png";
  const mime = raw.trim().split(";")[0].trim().toLowerCase();
  if (!mime) return "image/png";
  return mime.startsWith("image/") ? mime : null;
}

function toExtractedImage(
  block: { type?: unknown; data?: unknown; mimeType?: unknown } | undefined,
): AcpExtractedImage | null {
  if (!block || block.type !== "image") return null;
  if (typeof block.data !== "string" || !block.data.trim()) return null;
  const mimeType = normalizeImageMime(block.mimeType);
  if (!mimeType) return null;
  return { data: block.data.trim(), mimeType };
}

/** Extract inline base64 image blocks from an ACP `session/update` payload. */
export function extractAcpImages(update: AcpSessionUpdatePayload): AcpExtractedImage[] {
  const { content } = update;
  if (!content) return [];
  if (update.sessionUpdate === "agent_message_chunk") {
    if (Array.isArray(content)) return [];
    const img = toExtractedImage(content as AcpContentBlock);
    return img ? [img] : [];
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    if (!Array.isArray(content)) return [];
    const out: AcpExtractedImage[] = [];
    for (const item of content as AcpToolCallContent[]) {
      const direct = toExtractedImage(item);
      if (direct) {
        out.push(direct);
        continue;
      }
      const wrapped = toExtractedImage(item.content);
      if (wrapped) out.push(wrapped);
    }
    return out;
  }
  return [];
}

/**
 * Return candidate image file paths from a completed non-read `tool_call_update`
 * when no inline image blocks were provided in the same update.
 */
export function extractAcpImageLocations(
  update: AcpSessionUpdatePayload,
  toolKind?: string,
): string[] {
  if (update.sessionUpdate !== "tool_call_update") return [];
  if (update.status !== "completed") return [];
  const kind = (typeof update.kind === "string" && update.kind.trim()) || toolKind || "";
  if (kind === "read") return [];
  if (extractAcpImages(update).length > 0) return [];
  if (!Array.isArray(update.locations)) return [];
  return update.locations
    .map((loc) => (typeof loc?.path === "string" ? loc.path.trim() : ""))
    .filter(Boolean);
}

/** Convert an ACP `session/update` notification into zero or more normalized deltas. */
export function acpUpdateToDeltas(
  update: AcpSessionUpdatePayload,
  toolCallKinds: Map<string, string>,
): ExternalTurnDelta[] {
  const deltas: ExternalTurnDelta[] = [];

  if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
    deltas.push({ kind: "controls", controls: extractAcpControls(update.configOptions) });
    return deltas;
  }

  if (
    update.sessionUpdate === "usage_update" &&
    typeof update.used === "number" &&
    typeof update.size === "number" &&
    update.size > 0
  ) {
    deltas.push({ kind: "usage", used: update.used, size: update.size });
    return deltas;
  }

  if (typeof update.toolCallId === "string" && typeof update.kind === "string" && update.kind.trim()) {
    toolCallKinds.set(update.toolCallId, update.kind.trim());
  }

  const inlineImages = extractAcpImages(update);
  for (const img of inlineImages) {
    deltas.push({ kind: "inline-image", data: img.data, mimeType: img.mimeType });
  }
  if (inlineImages.length === 0) {
    const toolKind =
      typeof update.toolCallId === "string" ? toolCallKinds.get(update.toolCallId) : undefined;
    for (const path of extractAcpImageLocations(update, toolKind)) {
      deltas.push({ kind: "file-image", path });
    }
  }

  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const chunk = extractTextFromContent(update.content);
      if (chunk) deltas.push({ kind: "text", text: chunk });
      break;
    }
    case "agent_thought_chunk": {
      const chunk = extractTextFromContent(update.content);
      if (chunk) deltas.push({ kind: "thought", text: chunk });
      break;
    }
    case "tool_call": {
      const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!callId) break;
      deltas.push({
        kind: "tool-start",
        callId,
        title:
          (typeof update.title === "string" && update.title.trim()) ||
          (typeof update.kind === "string" && update.kind.trim()) ||
          "tool",
        toolKind: typeof update.kind === "string" ? update.kind.trim() : undefined,
        argsSummary: formatArgsSummary(update),
        status: update.status,
      });
      break;
    }
    case "tool_call_update": {
      const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!callId) break;
      const resultSummary = extractTextFromContent(update.content);
      deltas.push({
        kind: "tool-update",
        callId,
        title: typeof update.title === "string" ? update.title.trim() : undefined,
        toolKind: typeof update.kind === "string" ? update.kind.trim() : undefined,
        argsSummary: formatArgsSummary(update) || undefined,
        status: typeof update.status === "string" ? update.status : undefined,
        resultSummary: resultSummary || undefined,
      });
      break;
    }
    default:
      break;
  }

  return deltas;
}
