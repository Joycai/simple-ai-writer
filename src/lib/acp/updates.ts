/**
 * Pure mapper from ACP `session/update` notifications onto a ChatTurn's
 * visible text and execution log.
 */

import { appendAgentEventTo, type AgentEvent, type ToolStepStatus } from "../agent/events";
import { TOOL_ARGS_DETAIL_CHARS, TOOL_RESULT_DETAIL_CHARS } from "../agent/logFormat";
import type { AcpContentBlock, AcpSessionUpdatePayload, AcpToolCallContent } from "./protocol";

interface TurnProjection {
  text: string;
  log: AgentEvent[];
}

function truncate(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}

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

function mapToolStatus(status: string | undefined): ToolStepStatus {
  if (status === "completed") return "done";
  if (status === "failed") return "error";
  return "running";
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

function findExistingStep(log: readonly AgentEvent[], toolCallId: string) {
  for (const ev of log) {
    if (ev.kind === "tool-step" && ev.step.toolCallId === toolCallId) {
      return ev.step;
    }
  }
  return undefined;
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

function toExtractedImage(block: { type?: unknown; data?: unknown; mimeType?: unknown } | undefined): AcpExtractedImage | null {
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

export function applyAcpSessionUpdate(
  turn: TurnProjection,
  update: AcpSessionUpdatePayload,
  now = Date.now(),
): TurnProjection {
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const chunk = extractTextFromContent(update.content);
      if (!chunk) return turn;
      return { ...turn, text: turn.text + chunk };
    }
    case "tool_call": {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!toolCallId) return turn;
      const name =
        (typeof update.title === "string" && update.title.trim()) ||
        (typeof update.kind === "string" && update.kind.trim()) ||
        "tool";
      const args = truncate(formatArgsSummary(update), TOOL_ARGS_DETAIL_CHARS);
      const event: AgentEvent = {
        kind: "tool-step",
        step: {
          round: 1,
          toolCallId,
          name,
          argumentSummary: args.text,
          argsTruncated: args.truncated,
          status: mapToolStatus(update.status),
        },
        at: now,
      };
      return { ...turn, log: appendAgentEventTo(turn.log, event) };
    }
    case "tool_call_update": {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!toolCallId) return turn;
      const prev = findExistingStep(turn.log, toolCallId);
      const name =
        prev?.name ||
        (typeof update.title === "string" && update.title.trim()) ||
        (typeof update.kind === "string" && update.kind.trim()) ||
        "tool";
      const status =
        typeof update.status === "string" ? mapToolStatus(update.status) : (prev?.status ?? "running");
      const rawArgs = formatArgsSummary(update);
      const args = rawArgs
        ? truncate(rawArgs, TOOL_ARGS_DETAIL_CHARS)
        : { text: prev?.argumentSummary ?? "", truncated: prev?.argsTruncated ?? false };
      const rawResult = extractTextFromContent(update.content);
      const result = rawResult ? truncate(rawResult, TOOL_RESULT_DETAIL_CHARS) : null;
      const event: AgentEvent = {
        kind: "tool-step",
        step: {
          round: prev?.round ?? 1,
          toolCallId,
          name,
          argumentSummary: args.text,
          argsTruncated: args.truncated,
          status,
          ...(result
            ? { resultSummary: result.text, resultTruncated: result.truncated }
            : prev?.resultSummary !== undefined
              ? { resultSummary: prev.resultSummary, resultTruncated: prev.resultTruncated }
              : {}),
        },
        at: now,
      };
      return { ...turn, log: appendAgentEventTo(turn.log, event) };
    }
    default:
      return turn;
  }
}
