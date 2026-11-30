import { imagePayload, MAX_REQUEST_IMAGE_CHARS } from "../ai/imagePart";
import { estimateMessagesTokens } from "../ai/tokenEstimate";
import type { ContentPart, StreamMessage } from "../ai/types";

const independentCaptions = new WeakSet<ContentPart>();

/** Keep a real description useful when its picture cannot fit. */
export function allowStandaloneTurnCaption(part: ContentPart): void {
  independentCaptions.add(part);
}

/** Project reference material onto this request without changing the saved user turn. */
export function withTurnContextParts(
  messages: StreamMessage[],
  parts: readonly ContentPart[] | undefined,
  turn: StreamMessage | undefined = messages[messages.length - 1],
): StreamMessage[] {
  if (!parts?.length || turn?.role !== "user" || !messages.includes(turn)) return messages;
  const content = typeof turn.content === "string" && parts.every((part) => part.type === "text")
    ? [turn.content, ...parts.map((part) => part.text)].join("\n\n")
    : [...(typeof turn.content === "string" ? [{ type: "text" as const, text: turn.content }] : turn.content), ...parts];
  return messages.map((message) => message === turn
    ? { ...turn, content }
    : message);
}

/** Fit reference pairs and keep meaningful descriptions when the image falls out. */
export function projectTurnContextParts(
  messages: StreamMessage[],
  parts: readonly ContentPart[],
  turn: StreamMessage | undefined,
  wire: (messages: StreamMessage[]) => StreamMessage[],
  ceiling: number,
): { messages: StreamMessage[]; parts: readonly ContentPart[] } {
  if (!parts.length || turn?.role !== "user" || !messages.includes(turn)) return { messages, parts: [] };
  const fits = (history: StreamMessage[]) => {
    const projected = wire(history);
    return estimateMessagesTokens(projected) <= ceiling && imagePayload(projected).chars <= MAX_REQUEST_IMAGE_CHARS;
  };
  const full = withTurnContextParts(messages, parts, turn);
  if (fits(full)) return { messages: full, parts };
  const fitting: ContentPart[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const image = part.type === "text" && parts[i + 1]?.type === "image_url" ? parts[++i] : undefined;
    if (part.type !== "text") continue;
    const group = image ? [part, image] : [part];
    if (fits(withTurnContextParts(messages, [...fitting, ...group], turn))) {
      fitting.push(...group);
    } else if (image && independentCaptions.has(part) && fits(withTurnContextParts(messages, [...fitting, part], turn))) {
      fitting.push(part);
    }
  }
  return { messages: withTurnContextParts(messages, fitting, turn), parts: fitting };
}
